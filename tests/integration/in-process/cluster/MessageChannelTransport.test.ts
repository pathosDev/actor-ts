import { describe, expect, test } from 'bun:test';
import { NoopLogger } from '../../../../src/Logger.js';
import { NodeAddress } from '../../../../src/cluster/NodeAddress.js';
import {
  MessageChannelTransport,
  type BrokeredMessage,
  type PortLike,
} from '../../../../src/cluster/transports/MessageChannelTransport.js';
import type { WireMessage } from '../../../../src/cluster/Protocol.js';
import { WorkerBroker } from '../../../../src/worker/WorkerBroker.js';
import { awaitCondition, sleep } from '../../../util/AwaitCondition.js';
import { hostileEnvelopes, hostileWirePayloads } from '../../../util/HostileFrames.js';

/**
 * `MessagePort` delivery is a task, not a microtask, and under load the
 * scheduler is free to run it whenever — so a 10 ms budget is a bet, not
 * a bound.  The collector array is the delivery itself (#418).
 */
function awaitDelivered(collected: ReadonlyArray<unknown>, count: number, what: string): Promise<void> {
  return awaitCondition(() => collected.length === count, {
    timeoutMs: 4_000,
    label: `${what}: ${count} message(s) crossed the port`,
  });
}

/** Pair two in-process ports that pretend to be a MessageChannel. */
function makePair(): [PortLike, PortLike] {
  const ch = new MessageChannel();
  return [ch.port1 as unknown as PortLike, ch.port2 as unknown as PortLike];
}

describe('MessageChannelTransport', () => {
  test('posts framed BrokeredMessages containing from/to/payload', async () => {
    const nodeA = new NodeAddress('sys', 'worker', 1, 'test-run');
    const nodeB = new NodeAddress('sys', 'worker', 2, 'test-run');
    const [brokerPort, workerPort] = makePair();

    const transport = new MessageChannelTransport(nodeA, workerPort);
    await transport.start();

    const received: BrokeredMessage[] = [];
    brokerPort.onmessage = (e) => {
      received.push(e.data as BrokeredMessage);
    };
    brokerPort.start?.();

    const wire: WireMessage = { kind: 'heartbeat', from: nodeA.toJSON(), seq: 1, ts: 0 };
    transport.send(nodeB, wire);
    await awaitDelivered(received, 1, 'outbound framing');

    expect(received.length).toBe(1);
    const env = received[0]!;
    expect(env.from).toEqual(nodeA.toJSON());
    expect(env.to).toEqual(nodeB.toJSON());
    expect(env.payload).toEqual(wire);

    await transport.shutdown();
  });

  test('inbound BrokeredMessages are delivered to the handler', async () => {
    const self = new NodeAddress('sys', 'worker', 1, 'test-run');
    const peer = new NodeAddress('sys', 'worker', 2, 'test-run');
    const [brokerPort, workerPort] = makePair();

    const transport = new MessageChannelTransport(self, workerPort);
    const seen: Array<{ from: string; payload: WireMessage }> = [];
    transport.setHandler((from, payload) => seen.push({ from: from.toString(), payload }));
    await transport.start();

    const env: BrokeredMessage = {
      from: peer.toJSON(),
      to: self.toJSON(),
      payload: { kind: 'heartbeat', from: peer.toJSON(), seq: 42, ts: 0 },
    };
    brokerPort.postMessage(env);
    await awaitDelivered(seen, 1, 'inbound handler');

    expect(seen.length).toBe(1);
    expect(seen[0]!.from).toBe(peer.toString());
    expect(seen[0]!.payload.kind).toBe('heartbeat');

    await transport.shutdown();
  });

  test('send is a no-op after shutdown', async () => {
    const [brokerPort, workerPort] = makePair();
    const self = new NodeAddress('sys', 'h', 1, 'test-run');
    const transport = new MessageChannelTransport(self, workerPort);
    await transport.start();

    const captured: unknown[] = [];
    brokerPort.onmessage = (e) => captured.push(e.data);
    brokerPort.start?.();

    await transport.shutdown();

    transport.send(new NodeAddress('sys', 'h', 2, 'test-run'), { kind: 'heartbeat', from: self.toJSON(), seq: 1, ts: 0 });
    // Fixed wait on purpose: the claim is that nothing crosses the port.
    await sleep(10);
    expect(captured.length).toBe(0);
  });

  test('peers() reflects addresses seen via inbound messages', async () => {
    const self = new NodeAddress('sys', 'h', 1, 'test-run');
    const peer1 = new NodeAddress('sys', 'h', 2, 'test-run');
    const peer2 = new NodeAddress('sys', 'h', 3, 'test-run');
    const [brokerPort, workerPort] = makePair();
    const transport = new MessageChannelTransport(self, workerPort);
    const handled: unknown[] = [];
    transport.setHandler(() => {
      handled.push(null);
    });
    await transport.start();

    brokerPort.postMessage({
      from: peer1.toJSON(),
      to: self.toJSON(),
      payload: { kind: 'heartbeat', from: peer1.toJSON(), seq: 1, ts: 0 },
    });
    brokerPort.postMessage({
      from: peer2.toJSON(),
      to: self.toJSON(),
      payload: { kind: 'heartbeat', from: peer2.toJSON(), seq: 2, ts: 0 },
    });
    await awaitDelivered(handled, 2, 'peer discovery');

    const peers = transport
      .peers()
      .map((p) => p.toString())
      .sort();
    expect(peers).toEqual([peer1.toString(), peer2.toString()].sort());

    await transport.shutdown();
  });

  test('peers() reports the address that arrived, not a re-parse of its string form (#1515)', async () => {
    // `peers()` used to rebuild each entry with `NodeAddress.parse`, which made
    // a `toString`/`parse` round trip part of what this transport promises —
    // and that round trip drops whatever the string form does not carry.
    // `incarnation` is the reachable case: it is an accepted optional wire
    // field, `toString` deliberately excludes it (it names a *slot*, not a
    // process), so a peer that identified its process was reported as one that
    // had not.  The recorded object is what the readiness check and every
    // diagnostic actually want.
    const self = new NodeAddress('sys', 'h', 1, 'test-run');
    const peer = new NodeAddress('sys', 'h', 2, 'incarnation-7');
    const [brokerPort, workerPort] = makePair();
    const transport = new MessageChannelTransport(self, workerPort);
    const handled: unknown[] = [];
    transport.setHandler(() => {
      handled.push(null);
    });
    await transport.start();

    brokerPort.postMessage({
      from: peer.toJSON(),
      to: self.toJSON(),
      payload: { kind: 'heartbeat', from: peer.toJSON(), seq: 1, ts: 0 },
    });
    await awaitDelivered(handled, 1, 'peer fidelity');

    const listed = transport.peers();
    expect(listed.length).toBe(1);
    expect(listed[0]!.toString()).toBe(peer.toString());
    expect(listed[0]!.incarnation).toBe('incarnation-7');

    await transport.shutdown();
  });

  /**
   * The corpus over a **real** `MessageChannel` — #945's third acceptance
   * criterion in its literal wording, which nothing asserted until now.
   *
   * `TransportFrameGuardContract` runs every hostile row against this
   * transport, but through `FakePort`, whose `inject()` calls `onmessage`
   * inline.  That proves "the throw does not leave `onFrame`"; it does not
   * prove "the throw does not leave a real `MessagePort` callback", which is
   * the claim the criterion makes and the one that matters, because that
   * callback has no caller to unwind into — an escape is an uncaught
   * top-level error that takes the thread, the main-thread system and every
   * sibling worker with it.
   *
   * What makes this an assertion and not a hope: bun attributes an uncaught
   * error from that callback to the running test.  Verified by deleting the
   * `try` around the handler in `MessageChannelTransport.onFrame` and watching
   * this test fail with `handler exploded` rather than pass (#1508).
   *
   * Every row is structured-clone-safe by construction — the payload corpus is
   * JSON-representable so the `TcpTransport` arm can encode it, and the
   * envelope corpus is plain objects plus `undefined`, which clones fine.
   *
   * Three senders, so `peers()` says something: `attacker` only ever posts
   * refused frames, `thrower` posts a legal one the handler explodes on, and
   * `honest` posts the frame that proves the port still works.
   */
  test('the whole hostile corpus crosses a real MessageChannel without escaping (#945)', async () => {
    const self = new NodeAddress('sys', 'h', 1, 'test-run');
    const attacker = new NodeAddress('sys', 'h', 2, 'test-run');
    const thrower = new NodeAddress('sys', 'h', 3, 'test-run');
    const honest = new NodeAddress('sys', 'h', 4, 'test-run');
    const [brokerPort, workerPort] = makePair();

    // A `NoopLogger` only because this test deliberately produces a drop of
    // every reason: the folded `WARN`s are what `TransportFrameGuardContract`
    // asserts, and here they would be ~25 lines of console noise.  The default
    // sink is a `ConsoleLogger` precisely so a transport is never silent.
    const transport = new MessageChannelTransport(self, workerPort, new NoopLogger());
    const received: WireMessage[] = [];
    let thrown = 0;
    transport.setHandler((from, message) => {
      if (from.equals(thrower)) {
        thrown += 1;
        throw new Error('handler exploded');
      }
      received.push(message);
    });
    await transport.start();

    for (const [, envelope] of hostileEnvelopes) brokerPort.postMessage(envelope);
    for (const [, payload] of hostileWirePayloads) {
      brokerPort.postMessage({ from: attacker.toJSON(), to: self.toJSON(), payload });
    }
    brokerPort.postMessage({
      from: thrower.toJSON(),
      to: self.toJSON(),
      payload: { kind: 'heartbeat', from: thrower.toJSON(), seq: 1, ts: 0 },
    });
    // Last, and frames are ordered on one channel — so its arrival is also the
    // proof that everything above it had already been dealt with.
    brokerPort.postMessage({
      from: honest.toJSON(),
      to: self.toJSON(),
      payload: { kind: 'heartbeat', from: honest.toJSON(), seq: 1, ts: 0 },
    });

    await awaitDelivered(received, 1, 'the frame after the corpus');

    expect(thrown).toBe(1);
    expect(received.length).toBe(1);
    expect(received[0]!.kind).toBe('heartbeat');
    // The refused senders earned no slot; the two that posted something the
    // wire schema accepts did — including the one whose handler then threw.
    expect(
      transport
        .peers()
        .map((peer) => peer.toString())
        .sort(),
    ).toEqual([thrower.toString(), honest.toString()].sort());

    await transport.shutdown();
  });
});

describe('WorkerBroker', () => {
  test('routes a message from one transport to another', async () => {
    const broker = new WorkerBroker();

    const addrA = new NodeAddress('sys', 'w', 1, 'test-run');
    const addrB = new NodeAddress('sys', 'w', 2, 'test-run');

    const [bpA, wpA] = makePair();
    const [bpB, wpB] = makePair();
    broker.register(addrA, bpA);
    broker.register(addrB, bpB);

    const tA = new MessageChannelTransport(addrA, wpA);
    const tB = new MessageChannelTransport(addrB, wpB);

    const seenB: WireMessage[] = [];
    tB.setHandler((_from, m) => seenB.push(m));
    tA.setHandler(() => {});
    await tA.start();
    await tB.start();

    tA.send(addrB, { kind: 'heartbeat', from: addrA.toJSON(), seq: 7, ts: 0 });
    await awaitDelivered(seenB, 1, 'broker routing');

    expect(seenB.length).toBe(1);
    expect(seenB[0]!.kind).toBe('heartbeat');

    await tA.shutdown();
    await tB.shutdown();
    broker.close();
  });

  test('drops messages addressed to unregistered nodes', async () => {
    const broker = new WorkerBroker();
    const addrA = new NodeAddress('sys', 'w', 1, 'test-run');
    const [bpA, wpA] = makePair();
    broker.register(addrA, bpA);
    const tA = new MessageChannelTransport(addrA, wpA);
    await tA.start();
    expect(() =>
      tA.send(new NodeAddress('sys', 'w', 99, 'test-run'), {
        kind: 'heartbeat',
        from: addrA.toJSON(),
        seq: 1,
        ts: 0,
      }),
    ).not.toThrow();
    await tA.shutdown();
    broker.close();
  });

  test('duplicate address registration is rejected', async () => {
    const broker = new WorkerBroker();
    const [p1] = makePair();
    const [p2] = makePair();
    const addr = new NodeAddress('sys', 'w', 1, 'test-run');
    broker.register(addr, p1);
    expect(() => broker.register(addr, p2)).toThrow(/already registered/);
    broker.close();
  });

  test('unregister removes the entry so it becomes unreachable', async () => {
    const broker = new WorkerBroker();
    const addrA = new NodeAddress('sys', 'w', 1, 'test-run');
    const addrB = new NodeAddress('sys', 'w', 2, 'test-run');
    const [bpA, wpA] = makePair();
    const [bpB, wpB] = makePair();
    broker.register(addrA, bpA);
    broker.register(addrB, bpB);

    const tA = new MessageChannelTransport(addrA, wpA);
    const tB = new MessageChannelTransport(addrB, wpB);
    const seen: WireMessage[] = [];
    tB.setHandler((_f, m) => seen.push(m));
    await tA.start();
    await tB.start();

    broker.unregister(addrB);
    tA.send(addrB, { kind: 'heartbeat', from: addrA.toJSON(), seq: 1, ts: 0 });
    // An absence, like the sibling case above: the claim is that an
    // unregistered peer receives nothing, and `seen.length === 0` is already
    // true at t=0.
    await sleep(10);
    expect(seen.length).toBe(0);

    await tA.shutdown();
    broker.close();
  });

  test('registered() lists current members', async () => {
    const broker = new WorkerBroker();
    const addrs = [
      new NodeAddress('sys', 'w', 1, 'test-run'),
      new NodeAddress('sys', 'w', 2, 'test-run'),
      new NodeAddress('sys', 'w', 3, 'test-run'),
    ];
    for (const nodeA of addrs) {
      const [p] = makePair();
      broker.register(nodeA, p);
    }
    const reg = broker
      .registered()
      .map((x) => x.toString())
      .sort();
    expect(reg).toEqual(addrs.map((x) => x.toString()).sort());
    broker.close();
  });
});
