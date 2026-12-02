/**
 * #1306: the frame cap used to be checked on the receiving side only.  A
 * sender that produced one frame over `max-frame-bytes` wrote it anyway, the
 * peer's decoder refused the length prefix and dropped the whole connection —
 * heartbeats, gossip and every `tell` batched with it — and `send` being
 * fire-and-forget, the producer never learned and sent the same frame again.
 *
 * `writeFrame` is the one point every outbound frame passes, and the number
 * already lives there, so the oversized frame is now dropped where it is
 * produced, with an `error` line an operator can tell apart from the
 * receiver's refusal, and the association carries on.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createServer } from 'node:net';
import { NodeAddress } from '../../../src/cluster/NodeAddress.js';
import { encodeFrame, type WireMessage } from '../../../src/cluster/Protocol.js';
import { TcpTransport } from '../../../src/cluster/Transport.js';
import { awaitCondition } from '../../util/AwaitCondition.js';
import { RecordingLogger } from '../../util/RecordingLogger.js';

const HOST = '127.0.0.1';
const MAX_FRAME_BYTES = 16 * 1024;
/** The 4-byte big-endian length prefix in front of every payload. */
const FRAME_HEADER_BYTES = 4;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, HOST, () => {
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

const transports: TcpTransport[] = [];

afterEach(async () => {
  for (const transport of transports.splice(0)) await transport.shutdown();
});

function envelope(seq: number, fillerLength = 16): WireMessage {
  return {
    kind: 'envelope',
    to: '/user/sink',
    from: null,
    payload: { seq, filler: 'x'.repeat(fillerLength) },
  } as unknown as WireMessage;
}

async function connectedPair() {
  const senderAddress = new NodeAddress('cap', HOST, await freePort(), 'run-a');
  const receiverAddress = new NodeAddress('cap', HOST, await freePort(), 'run-b');
  const senderLog = new RecordingLogger();
  const receiverLog = new RecordingLogger();
  const sender = new TcpTransport(senderAddress, senderLog, { maxFrameBytes: MAX_FRAME_BYTES });
  const receiver = new TcpTransport(receiverAddress, receiverLog, { maxFrameBytes: MAX_FRAME_BYTES });
  transports.push(sender, receiver);
  const received: number[] = [];
  receiver.setHandler((_from, message) => {
    const seq = (message as { payload?: { seq?: number } }).payload?.seq;
    if (typeof seq === 'number') received.push(seq);
  });
  await sender.start();
  await receiver.start();
  sender.send(receiverAddress, envelope(0));
  await awaitCondition(() => received.includes(0), {
    timeoutMs: 5_000,
    intervalMs: 10,
    label: 'the first frame arrived',
  });
  return { sender, receiver, senderAddress, receiverAddress, senderLog, receiverLog, received };
}

describe('TcpTransport refuses to write a frame over its own cap (#1306)', () => {
  test('the oversized frame is dropped at the sender, and the association survives it', async () => {
    const { sender, receiver, senderAddress, receiverAddress, senderLog, receiverLog, received } = await connectedPair();

    sender.send(receiverAddress, envelope(1, MAX_FRAME_BYTES * 2));
    sender.send(receiverAddress, envelope(2));
    await awaitCondition(() => received.includes(2), {
      timeoutMs: 5_000,
      intervalMs: 10,
      label: 'the frame after the oversized one arrived',
    });

    expect(received).toEqual([0, 2]);
    // The receiver never saw the length prefix, so it had nothing to refuse
    // and no connection to drop.
    expect(receiverLog.records.filter((record) => record.message.startsWith('frame-decoder error'))).toEqual([]);
    expect(receiver.peers().some((peer) => peer.equals(senderAddress))).toBe(true);

    const refusals = senderLog.records.filter((record) => record.level === 'error');
    expect(refusals).toHaveLength(1);
    const line = refusals[0]!.message;
    // Kind, peer, both numbers — and worded as this node's own frame, so it
    // reads as a different incident from a peer sending one.
    expect(line).toContain("not sending an 'envelope' frame to");
    expect(line).toContain(String(receiverAddress.port));
    expect(line).toContain(`max-frame-bytes ${MAX_FRAME_BYTES}`);
    expect(line).toMatch(/its \d+-byte payload/);
  }, 15_000);

  test('a frame of exactly max-frame-bytes is still written — the bound is inclusive, as on the receiver', async () => {
    const { sender, receiverAddress, senderLog, received } = await connectedPair();
    // One filler character is one payload byte, so the empty-filler frame
    // gives the exact length to fill up to.
    const emptyPayload = encodeFrame(envelope(3, 0)).byteLength - FRAME_HEADER_BYTES;
    const atCap = envelope(3, MAX_FRAME_BYTES - emptyPayload);
    expect(encodeFrame(atCap).byteLength - FRAME_HEADER_BYTES).toBe(MAX_FRAME_BYTES);

    sender.send(receiverAddress, atCap);
    await awaitCondition(() => received.includes(3), {
      timeoutMs: 5_000,
      intervalMs: 10,
      label: 'the frame at the cap arrived',
    });
    expect(senderLog.records.filter((record) => record.level === 'error')).toEqual([]);
  }, 15_000);
});
