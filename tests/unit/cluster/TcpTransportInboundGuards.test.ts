/**
 * #588 — what an unauthenticated inbound socket may hold.
 *
 * The decoder runs before the `hello` gate, so everything here is reachable by
 * anyone who can open a TCP connection to the cluster port.  Three bounds close
 * the three shapes of "connected but silent":
 *
 * - a **stall deadline** on a half-received frame, so a socket that sends three
 *   bytes of a length prefix and then nothing gives its buffer back.
 * - a **handshake deadline** on the accepted socket itself, so a socket that
 *   sends *nothing at all* — which never reaches the stall deadline, because
 *   there is no half-received frame to track — gives its slot back too.
 * - an **inbound connection cap**, so the per-connection cost cannot simply be
 *   multiplied by opening sockets in a loop.
 *
 * The tests drive `TcpTransport`'s private socket callbacks with mock sockets,
 * the same way the hijack and crossing-dial tests in
 * `tests/multi-node/cluster-security.test.ts` do — the guards live in those
 * callbacks, and a real listener would only add a port to collide on.
 */
import { describe, expect, spyOn, test } from 'bun:test';
import { LogLevel, NoopLogger } from '../../../src/Logger.js';
import type { Logger } from '../../../src/Logger.js';
import { OptionsError } from '../../../src/util/OptionsValidator.js';
import { HANDSHAKE_TIMEOUT_MS, INCOMPLETE_FRAME_IDLE_MS, MAX_INBOUND_CONNECTIONS } from '../../../src/cluster/Constants.js';
import { NodeAddress } from '../../../src/cluster/NodeAddress.js';
import { DEFAULT_MAX_FRAME_BYTES, encodeFrame } from '../../../src/cluster/Protocol.js';
import type { WireMessage } from '../../../src/cluster/Protocol.js';
import { TcpTransport } from '../../../src/cluster/Transport.js';
import { CLUSTER_WIRE_VERSION, MIN_CLUSTER_WIRE_VERSION } from '../../../src/cluster/WireVersion.js';

type MockSocket = {
  ended: boolean;
  writes: Uint8Array[];
  write(data: Uint8Array): void;
  end(): void;
};

function mockSocket(): MockSocket {
  return {
    ended: false,
    writes: [],
    write(data: Uint8Array): void {
      this.writes.push(data);
    },
    end(): void {
      this.ended = true;
    },
  };
}

/**
 * A socket that can be aborted as well as half-closed, as every runtime
 * adapter's can.  The plain {@link mockSocket} has no `destroy()`, which is
 * what keeps the `end()` fallback covered.
 */
interface AbortableSocket extends MockSocket {
  destroyed: boolean;
  destroy(): void;
}

function abortableSocket(): AbortableSocket {
  return {
    ...mockSocket(),
    destroyed: false,
    destroy(): void {
      this.destroyed = true;
    },
  };
}

/** The slice of a `Connection` these tests assert on. */
type TrackedConnection = {
  incompleteFrameTimer: unknown;
  handshakeTimer: ReturnType<typeof setTimeout> | null;
};

/**
 * Collects what the transport logged, so a guard whose only distinguishable
 * effect is the number in its WARN can still be asserted on (#846).
 */
class CapturingLogger implements Logger {
  readonly level = LogLevel.Warn;
  readonly warnings: string[] = [];
  debug(_message: string, ..._args: unknown[]): void {}
  info(_message: string, ..._args: unknown[]): void {}
  warn(message: string, ..._args: unknown[]): void {
    this.warnings.push(message);
  }
  error(_message: string, ..._args: unknown[]): void {}
  withSource(_source: string): Logger {
    return this;
  }
  withFields(_fields: Record<string, unknown>): Logger {
    return this;
  }
}

/** The private socket callbacks and bookkeeping these tests reach through. */
interface TransportInternals {
  /** The runtime backend, replaced where a test needs a dial that never connects. */
  backend: unknown;
  attachInbound(socket: unknown): void;
  onData(socket: unknown, chunk: Uint8Array): void;
  onClose(socket: unknown): void;
  onIncompleteFrameTimeout(connection: object): void;
  onHandshakeTimeout(connection: object): void;
  readonly inboundConnections: number;
  readonly bySocket: WeakMap<object, TrackedConnection>;
  readonly byPeer: Map<string, { readonly pending: readonly WireMessage[] }>;
}

function internals(transport: TcpTransport): TransportInternals {
  return transport as unknown as TransportInternals;
}

/**
 * Fire a connection's handshake deadline the way the runtime would, and cancel
 * the real timer behind it so the callback cannot run a second time after the
 * test that provoked it has finished.
 */
function fireHandshakeDeadline(transport: TcpTransport, connection: TrackedConnection): void {
  expect(connection.handshakeTimer).not.toBeNull();
  clearTimeout(connection.handshakeTimer as ReturnType<typeof setTimeout>);
  internals(transport).onHandshakeTimeout(connection);
}

function newTransport(port: number): TcpTransport {
  return new TcpTransport(new NodeAddress('inbound-guards', '127.0.0.1', port, 'test-run'), new NoopLogger());
}

/**
 * The delays `run` armed timers with, in order.  Read off a spy on the global
 * because a timer handle does not say what it was armed with; copied out before
 * the spy is restored, which clears what it recorded.
 */
function armedDelays(run: () => void): unknown[] {
  const spy = spyOn(globalThis, 'setTimeout');
  try {
    run();
    return spy.mock.calls.map((call) => call[1]);
  } finally {
    spy.mockRestore();
  }
}

/** The first `bytes` of a well-formed hello frame — a deliberate partial. */
function partialHello(bytes: number): Uint8Array {
  const frame = encodeFrame({
    kind: 'hello',
    wireVersion: CLUSTER_WIRE_VERSION,
    minWireVersion: MIN_CLUSTER_WIRE_VERSION,
    self: new NodeAddress('inbound-guards', '10.0.0.7', 2_552, 'test-run').toJSON(),
  });
  return frame.subarray(0, bytes);
}

describe('an inbound socket cannot hold a half-received frame forever', () => {
  test('exploit: a socket that stops mid-frame is dropped once the stall deadline passes', () => {
    const transport = newTransport(19_101);
    const socket = mockSocket();
    internals(transport).attachInbound(socket);

    // Three bytes: not even the 4-byte length prefix is complete, so the
    // decoder can say nothing about the frame except that it is unfinished.
    internals(transport).onData(socket, partialHello(3));
    const connection = internals(transport).bySocket.get(socket)!;
    expect(connection.incompleteFrameTimer).not.toBeNull();

    // What the timer fires, invoked directly — the alternative is 30 s of wall
    // clock in a unit test, or reaching into the runtime's timer internals.
    internals(transport).onIncompleteFrameTimeout(connection);
    expect(socket.ended).toBe(true);
  });

  test('a chunk that ends on a frame boundary arms nothing at all', () => {
    // The cost side of the guard: ordinary traffic is complete frames, and it
    // must not pay a clearTimeout/setTimeout pair per chunk.
    const transport = newTransport(19_102);
    const socket = mockSocket();
    internals(transport).attachInbound(socket);

    internals(transport).onData(
      socket,
      encodeFrame({
        kind: 'hello',
        wireVersion: CLUSTER_WIRE_VERSION,
        minWireVersion: MIN_CLUSTER_WIRE_VERSION,
        self: new NodeAddress('inbound-guards', '10.0.0.8', 2_552, 'test-run').toJSON(),
      }),
    );

    expect(internals(transport).bySocket.get(socket)?.incompleteFrameTimer).toBeNull();
    expect(socket.ended).toBe(false);
  });

  test('a peer that keeps making progress is never punished for being slow', () => {
    // The deadline is a stall bound, not a budget for the frame: it is re-armed
    // on every chunk, so a large frame arriving in dribs over a congested link
    // survives arbitrarily long as long as bytes keep coming.
    const transport = newTransport(19_103);
    const socket = mockSocket();
    internals(transport).attachInbound(socket);

    const frame = encodeFrame({
      kind: 'hello',
      wireVersion: CLUSTER_WIRE_VERSION,
      minWireVersion: MIN_CLUSTER_WIRE_VERSION,
      self: new NodeAddress('inbound-guards', '10.0.0.9', 2_552, 'test-run').toJSON(),
    });
    for (let i = 0; i < frame.byteLength - 1; i += 1) {
      internals(transport).onData(socket, frame.subarray(i, i + 1));
      // Every one of those chunks left the frame incomplete, and every one of
      // them re-armed rather than let the previous deadline stand.
      expect(internals(transport).bySocket.get(socket)?.incompleteFrameTimer).not.toBeNull();
    }
    internals(transport).onData(socket, frame.subarray(frame.byteLength - 1));

    expect(socket.ended).toBe(false);
    expect(internals(transport).bySocket.get(socket)?.incompleteFrameTimer).toBeNull();
  });

  test('the deadline is generous enough to be a stall signal, not a rate limit', () => {
    expect(INCOMPLETE_FRAME_IDLE_MS).toBeGreaterThanOrEqual(10_000);
  });
});

describe('inbound connections are capped', () => {
  test('exploit: opening sockets in a loop stops being free at the cap', () => {
    const transport = newTransport(19_201);
    const accepted: MockSocket[] = [];
    for (let i = 0; i < MAX_INBOUND_CONNECTIONS; i += 1) {
      const socket = mockSocket();
      internals(transport).attachInbound(socket);
      accepted.push(socket);
    }
    expect(internals(transport).inboundConnections).toBe(MAX_INBOUND_CONNECTIONS);
    expect(accepted.every((socket) => !socket.ended)).toBe(true);

    const refused = mockSocket();
    internals(transport).attachInbound(refused);
    expect(refused.ended).toBe(true);
    // Refusing the newest rather than evicting an established peer: an eviction
    // policy would let the attacker push real members off the node.
    expect(internals(transport).inboundConnections).toBe(MAX_INBOUND_CONNECTIONS);
    expect(accepted.every((socket) => !socket.ended)).toBe(true);
  });

  test('a closed socket gives its slot back', () => {
    const transport = newTransport(19_202);
    const socket = mockSocket();
    internals(transport).attachInbound(socket);
    expect(internals(transport).inboundConnections).toBe(1);

    internals(transport).onClose(socket);
    expect(internals(transport).inboundConnections).toBe(0);
  });

  test('a slot is released exactly once, however the connection dies', () => {
    // `dropConnection` and `onClose` can both fire for one socket — the guard
    // rejects a frame and closes it, then the runtime reports the close.  A
    // double release would let the counter drift below zero and quietly
    // un-cap the transport.
    const transport = newTransport(19_203);
    const socket = mockSocket();
    internals(transport).attachInbound(socket);

    // An oversized length-prefix claim: the decoder throws and the transport
    // drops the connection from inside `onData`.
    const oversized = new Uint8Array(4);
    new DataView(oversized.buffer).setUint32(0, 0xffffffff, false);
    internals(transport).onData(socket, oversized);
    expect(socket.ended).toBe(true);
    expect(internals(transport).inboundConnections).toBe(0);

    internals(transport).onClose(socket);
    expect(internals(transport).inboundConnections).toBe(0);
  });

  test('a socket whose data beat its open callback is counted once, not twice', () => {
    // Bun can deliver `data` before `open` completes its microtask, so both
    // routes attach the same socket.  Counting it twice would halve the cap;
    // re-attaching would also swap in a fresh decoder mid-frame.
    const transport = newTransport(19_204);
    const socket = mockSocket();

    internals(transport).onData(socket, partialHello(3));
    internals(transport).attachInbound(socket);

    expect(internals(transport).inboundConnections).toBe(1);
    // The partial frame survived the second attach — the decoder was not
    // replaced, so the rest of the frame still completes.
    const frame = encodeFrame({
      kind: 'hello',
      wireVersion: CLUSTER_WIRE_VERSION,
      minWireVersion: MIN_CLUSTER_WIRE_VERSION,
      self: new NodeAddress('inbound-guards', '10.0.0.7', 2_552, 'test-run').toJSON(),
    });
    internals(transport).onData(socket, frame.subarray(3));
    expect(socket.writes).toHaveLength(1); // the hello-ack
  });

  test('the cap is far above any topology this framework targets', () => {
    // A fully-meshed cluster needs one inbound connection per peer, so a tight
    // cap would be a partition rather than a defence.
    expect(MAX_INBOUND_CONNECTIONS).toBeGreaterThanOrEqual(1_000);
  });
});

/**
 * #1484 — the receiving side's half of an oversized frame.
 *
 * A frame past this node's cap costs the peer the whole association — its
 * heartbeats, its gossip and every `tell` on it — and the sender is told
 * nothing.  This WARN is the only trace of why the link went, so it stays
 * unconditional: no level gate and no switch that has to be turned on first.
 * Both cases therefore run a transport that was handed no options at all.
 */
describe('a frame the decoder refuses is always reported (#1484)', () => {
  /** A length prefix claiming 4 GiB — past any cap the decoder can be given. */
  function oversizedPrefix(): Uint8Array {
    const frame = new Uint8Array(4);
    new DataView(frame.buffer).setUint32(0, 0xffffffff, false);
    return frame;
  }

  test('a stranger past the cap is a WARN, before any handshake', () => {
    const log = new CapturingLogger();
    const transport = new TcpTransport(new NodeAddress('inbound-guards', '127.0.0.1', 19_501, 'test-run'), log);
    const socket = mockSocket();
    internals(transport).attachInbound(socket);

    internals(transport).onData(socket, oversizedPrefix());

    expect(socket.ended).toBe(true);
    expect(log.warnings).toEqual(['frame-decoder error from <unknown peer>; closing']);
  });

  test('an established peer past the cap is a WARN that names the association it cost', () => {
    const log = new CapturingLogger();
    const transport = new TcpTransport(new NodeAddress('inbound-guards', '127.0.0.1', 19_502, 'test-run'), log);
    const socket = mockSocket();
    internals(transport).attachInbound(socket);
    const peer = new NodeAddress('inbound-guards', '10.0.0.13', 2_552, 'test-run');
    internals(transport).onData(
      socket,
      encodeFrame({
        kind: 'hello',
        wireVersion: CLUSTER_WIRE_VERSION,
        minWireVersion: MIN_CLUSTER_WIRE_VERSION,
        self: peer.toJSON(),
      }),
    );
    expect(log.warnings).toEqual([]);

    internals(transport).onData(socket, oversizedPrefix());

    expect(socket.ended).toBe(true);
    expect(log.warnings).toEqual([`frame-decoder error from ${peer.toString()}; closing`]);
  });
});

describe('an inbound socket that never speaks does not keep its slot', () => {
  test('exploit: a socket that sends not one byte is on a handshake deadline', () => {
    // The cheapest attack on the cap there is: connect, send nothing, repeat.
    // `trackIncompleteFrame` is reached only from `onData` and returns at once
    // when no bytes are pending, so the stall deadline covers none of this —
    // the accepted socket needs a deadline of its own.
    const transport = newTransport(19_301);
    const socket = mockSocket();
    internals(transport).attachInbound(socket);

    const connection = internals(transport).bySocket.get(socket)!;
    expect(connection.incompleteFrameTimer).toBeNull();
    expect(internals(transport).inboundConnections).toBe(1);

    fireHandshakeDeadline(transport, connection);
    expect(socket.ended).toBe(true);
    expect(internals(transport).inboundConnections).toBe(0);
  });

  test('exploit: silent sockets can no longer saturate the cap for good', () => {
    const transport = newTransport(19_302);
    const silent: MockSocket[] = [];
    for (let index = 0; index < MAX_INBOUND_CONNECTIONS; index += 1) {
      const socket = mockSocket();
      internals(transport).attachInbound(socket);
      silent.push(socket);
    }
    // Not one byte was sent on any of them, and the cap is full: a legitimate
    // peer dialling now is refused, which is a partition rather than a defence.
    const refused = mockSocket();
    internals(transport).attachInbound(refused);
    expect(refused.ended).toBe(true);

    for (const socket of silent) {
      fireHandshakeDeadline(transport, internals(transport).bySocket.get(socket)!);
    }
    expect(internals(transport).inboundConnections).toBe(0);

    const admitted = mockSocket();
    internals(transport).attachInbound(admitted);
    expect(admitted.ended).toBe(false);
    expect(internals(transport).inboundConnections).toBe(1);
  });

  test('a socket whose data beat its open callback is on a deadline too', () => {
    // Bun's `data`-before-`open` route builds the Connection in `onData`, and a
    // deadline armed only on the `onOpen` route would leave that one uncovered.
    const transport = newTransport(19_303);
    const socket = mockSocket();

    internals(transport).onData(socket, partialHello(3));
    expect(internals(transport).bySocket.get(socket)?.handshakeTimer).not.toBeNull();
  });

  test('a peer that completes its hello is off the deadline for good', () => {
    // The bound is on the *handshake*, not on the connection: an established
    // inbound peer that then falls quiet — which is every peer between two
    // gossip rounds — must never be dropped for it.
    const transport = newTransport(19_304);
    const socket = mockSocket();
    internals(transport).attachInbound(socket);

    internals(transport).onData(
      socket,
      encodeFrame({
        kind: 'hello',
        wireVersion: CLUSTER_WIRE_VERSION,
        minWireVersion: MIN_CLUSTER_WIRE_VERSION,
        self: new NodeAddress('inbound-guards', '10.0.0.11', 2_552, 'test-run').toJSON(),
      }),
    );

    const connection = internals(transport).bySocket.get(socket)!;
    expect(connection.handshakeTimer).toBeNull();
    expect(socket.writes).toHaveLength(1); // the hello-ack
    expect(socket.ended).toBe(false);

    // And a deadline that had already been handed to the runtime when the hello
    // landed finds nothing left to do.
    internals(transport).onHandshakeTimeout(connection);
    expect(socket.ended).toBe(false);
    expect(internals(transport).inboundConnections).toBe(1);
  });

  test('a slow peer still trickling its hello keeps its connection', () => {
    // The deadline is armed once, at accept — so a hello arriving byte by byte
    // over a congested link is exactly the case that must survive it.  What
    // covers those bytes is the stall deadline, re-armed on every chunk.
    const transport = newTransport(19_305);
    const socket = mockSocket();
    internals(transport).attachInbound(socket);

    const frame = encodeFrame({
      kind: 'hello',
      wireVersion: CLUSTER_WIRE_VERSION,
      minWireVersion: MIN_CLUSTER_WIRE_VERSION,
      self: new NodeAddress('inbound-guards', '10.0.0.12', 2_552, 'test-run').toJSON(),
    });
    for (let index = 0; index < frame.byteLength; index += 1) {
      internals(transport).onData(socket, frame.subarray(index, index + 1));
    }

    expect(socket.ended).toBe(false);
    expect(internals(transport).bySocket.get(socket)?.handshakeTimer).toBeNull();
  });

  test('exploit: a socket dropped by the deadline cannot buy a fresh one with its next byte', () => {
    // Closing the socket half-closes it on Node, and Node goes on delivering
    // what the peer sends until the peer closes its own half.  A dropped
    // socket that was forgotten came back through `onData` as a stranger's
    // first bytes — a new connection, a new inbound slot and a new deadline —
    // so dripping one byte per deadline held a slot indefinitely (#1476).
    const transport = newTransport(19_307);
    const socket = mockSocket();
    internals(transport).attachInbound(socket);
    const dropped = internals(transport).bySocket.get(socket)!;
    fireHandshakeDeadline(transport, dropped);
    expect(internals(transport).inboundConnections).toBe(0);

    internals(transport).onData(socket, partialHello(1));
    internals(transport).attachInbound(socket); // and Bun's late `open`, for good measure

    expect(internals(transport).inboundConnections).toBe(0);
    expect(internals(transport).bySocket.get(socket)).toBe(dropped);
    // The byte was not decoded either: a dead connection arms no stall
    // deadline, and keeps no handshake deadline.
    expect(dropped.incompleteFrameTimer).toBeNull();
    expect(dropped.handshakeTimer).toBeNull();
  });

  test('a socket dropped for a fault is aborted, not half-closed', () => {
    // A half-close leaves the peer's half open, so a peer that never answers
    // the FIN keeps the socket — and its descriptor — for as long as it likes;
    // on Node it also goes on delivering, which is how a dropped socket used to
    // come back through `onData` (#1096, #1476).  Every fault this transport
    // drops a connection for goes the same way.
    const transport = newTransport(19_308);
    const provocations: ReadonlyArray<readonly [string, (socket: AbortableSocket) => void]> = [
      [
        'the handshake deadline',
        (socket) => {
          fireHandshakeDeadline(transport, internals(transport).bySocket.get(socket)!);
        },
      ],
      [
        'the stall deadline',
        (socket) => {
          internals(transport).onData(socket, partialHello(3));
          const connection = internals(transport).bySocket.get(socket)!;
          clearTimeout(connection.handshakeTimer as ReturnType<typeof setTimeout>);
          clearTimeout(connection.incompleteFrameTimer as ReturnType<typeof setTimeout>);
          internals(transport).onIncompleteFrameTimeout(connection);
        },
      ],
      [
        'a length prefix past the cap',
        (socket) => {
          const oversized = new Uint8Array(4);
          new DataView(oversized.buffer).setUint32(0, 0xffffffff, false);
          internals(transport).onData(socket, oversized);
        },
      ],
    ];

    for (const [fault, provoke] of provocations) {
      const socket = abortableSocket();
      internals(transport).attachInbound(socket);
      provoke(socket);
      expect({ fault, destroyed: socket.destroyed, ended: socket.ended }).toEqual({ fault, destroyed: true, ended: false });
    }
    expect(internals(transport).inboundConnections).toBe(0);
  });

  test('shutdown leaves no un-handshaken inbound socket behind', async () => {
    // `shutdown` walks `byPeer`, which a connection still mid-handshake has not
    // entered — so this deadline is the only thing that ever closes that socket.
    const transport = newTransport(19_306);
    const socket = mockSocket();
    internals(transport).attachInbound(socket);

    await transport.shutdown();
    fireHandshakeDeadline(transport, internals(transport).bySocket.get(socket)!);
    expect(socket.ended).toBe(true);
    expect(internals(transport).inboundConnections).toBe(0);
  });

  test('the accepting side is no stricter than the dialling side already is', () => {
    // Both ends bound the same handshake, and the dialler starts its clock
    // before the TCP connect and the TLS handshake while this one starts after
    // the accept — so a peer that is still trying has always given up first.
    expect(HANDSHAKE_TIMEOUT_MS).toBeGreaterThan(0);
    expect(INCOMPLETE_FRAME_IDLE_MS).toBeGreaterThan(HANDSHAKE_TIMEOUT_MS);
  });
});

/**
 * #846 — the same four bounds, now settable.
 *
 * The block above proves each guard fires; this one proves each guard fires on
 * the number the *deployment* named rather than on the module constant.  That
 * distinction is invisible to every test above — they all run an unconfigured
 * transport, where the two numbers are equal by construction — so a wiring that
 * accepted the option and went on reading the constant would pass all twenty of
 * them.
 *
 * Where a bound has no directly observable side effect at a distinct value
 * (a deadline's *duration* is not readable off a `setTimeout` handle), the
 * assertion is on the WARN the guard emits: each one interpolates the number it
 * enforced, so a stale read shows up as the shipped default in the message.
 * The WARN interpolates the field, though, not the delay the timer was armed
 * with — so the duration itself is read off a spy on `setTimeout`, which is the
 * one hop the message cannot vouch for.
 */
describe('the association-lifecycle bounds are configurable (#846)', () => {
  test('the inbound cap is the configured one, not the shipped one', () => {
    const transport = new TcpTransport(new NodeAddress('inbound-guards', '127.0.0.1', 19_401, 'test-run'), new NoopLogger(), {
      maxInboundConnections: 3,
    });
    const accepted: MockSocket[] = [];
    for (let index = 0; index < 3; index += 1) {
      const socket = mockSocket();
      internals(transport).attachInbound(socket);
      accepted.push(socket);
    }
    expect(internals(transport).inboundConnections).toBe(3);
    expect(accepted.every((socket) => !socket.ended)).toBe(true);

    const refused = mockSocket();
    internals(transport).attachInbound(refused);
    expect(refused.ended).toBe(true);
    expect(internals(transport).inboundConnections).toBe(3);
  });

  test('the outbound queue holds the configured number of frames, dropping oldest', async () => {
    // 19_499 is deliberately not listened on: the dial this `send` starts fails
    // on a later tick, well after the three synchronous buffer writes below.
    const transport = new TcpTransport(new NodeAddress('inbound-guards', '127.0.0.1', 19_402, 'test-run'), new NoopLogger(), {
      outboundQueueSize: 2,
    });
    const peer = new NodeAddress('unreachable-peer', '127.0.0.1', 19_499, 'test-run');
    try {
      transport.send(peer, {
        kind: 'hello',
        wireVersion: CLUSTER_WIRE_VERSION,
        minWireVersion: MIN_CLUSTER_WIRE_VERSION,
        self: peer.toJSON(),
      });
      transport.send(peer, { kind: 'hello-ack', wireVersion: CLUSTER_WIRE_VERSION, self: peer.toJSON() });
      transport.send(peer, { kind: 'heartbeat', from: peer.toJSON(), seq: 1, ts: 1 });

      const pending = internals(transport).byPeer.get(peer.toString())?.pending ?? [];
      // Two, not three, and the *first* is the one that went: the newest
      // membership and heartbeat state is the state worth keeping.
      expect(pending.map((message) => message.kind)).toEqual(['hello-ack', 'heartbeat']);
    } finally {
      await transport.shutdown();
    }
  });

  test('the handshake deadline that fires is the configured one', () => {
    const log = new CapturingLogger();
    const transport = new TcpTransport(new NodeAddress('inbound-guards', '127.0.0.1', 19_403, 'test-run'), log, {
      handshakeTimeoutMs: 250,
      incompleteFrameIdleMs: 900,
    });
    const socket = mockSocket();
    internals(transport).attachInbound(socket);

    fireHandshakeDeadline(transport, internals(transport).bySocket.get(socket)!);

    expect(socket.ended).toBe(true);
    // The message names the deadline it enforced, so this fails loudly against
    // a transport that took the option and kept reading HANDSHAKE_TIMEOUT_MS.
    expect(log.warnings.join('\n')).toContain('sent no hello within 250 ms');
    expect(log.warnings.join('\n')).not.toContain(`${HANDSHAKE_TIMEOUT_MS} ms`);
  });

  test('the stall deadline that fires is the configured one', () => {
    const log = new CapturingLogger();
    const transport = new TcpTransport(
      new NodeAddress('inbound-guards', '127.0.0.1', 19_404, 'test-run'),
      log,
      // The handshake deadline rides along because the ordering rule resolves
      // the pair: a lone 1500 ms stall deadline would sit under the 5 s default
      // handshake deadline, which is the inversion the validator refuses.
      { handshakeTimeoutMs: 500, incompleteFrameIdleMs: 1_500 },
    );
    const socket = mockSocket();
    internals(transport).attachInbound(socket);
    internals(transport).onData(socket, partialHello(3));

    const connection = internals(transport).bySocket.get(socket)!;
    clearTimeout(connection.incompleteFrameTimer as ReturnType<typeof setTimeout>);
    internals(transport).onIncompleteFrameTimeout(connection);

    expect(socket.ended).toBe(true);
    expect(log.warnings.join('\n')).toContain('for 1500 ms');
    expect(log.warnings.join('\n')).not.toContain(`${INCOMPLETE_FRAME_IDLE_MS} ms`);
  });

  test('both deadlines of an accepted socket are armed with the configured delay', () => {
    // The two cases above would pass against a transport that logged the
    // configured number and armed the shipped one: their WARN interpolates the
    // field, and a test that fires the callback by hand never waits for the
    // timer at all.  The delay handed to `setTimeout` is what actually decides
    // when a silent socket goes.
    const transport = new TcpTransport(new NodeAddress('inbound-guards', '127.0.0.1', 19_410, 'test-run'), new NoopLogger(), {
      handshakeTimeoutMs: 250,
      incompleteFrameIdleMs: 900,
    });
    const socket = mockSocket();

    const armed = armedDelays(() => {
      internals(transport).attachInbound(socket); // the handshake deadline
      internals(transport).onData(socket, partialHello(3)); // the stall deadline
    });

    const connection = internals(transport).bySocket.get(socket)!;
    clearTimeout(connection.handshakeTimer as ReturnType<typeof setTimeout>);
    clearTimeout(connection.incompleteFrameTimer as ReturnType<typeof setTimeout>);
    expect(armed).toEqual([250, 900]);
  });

  test('a dial is armed with the configured connect and handshake delays, connect first', async () => {
    // The dialling side runs the handshake deadline from an earlier moment,
    // and it is armed in `openOutbound` rather than on accept — a second call
    // site for the same number, so it is watched on its own.  The connect
    // deadline (#1475) is armed there too, from the same moment and before
    // it, so that a dial that never opens is given up by the connect deadline
    // even when the two are equal.
    const transport = new TcpTransport(new NodeAddress('inbound-guards', '127.0.0.1', 19_411, 'test-run'), new NoopLogger(), {
      connectTimeoutMs: 100,
      handshakeTimeoutMs: 250,
      incompleteFrameIdleMs: 900,
    });
    // A connect that never settles: nothing but a deadline could end this
    // dial, and no real socket is opened to a port that might be listening.
    internals(transport).backend = {
      listen: () => Promise.resolve({ port: 0, close: () => {} }),
      connect: () => new Promise<never>(() => {}),
    };
    const peer = new NodeAddress('inbound-guards-peer', '127.0.0.1', 19_412, 'test-run');

    const armed = armedDelays(() => {
      transport.send(peer, { kind: 'heartbeat', from: peer.toJSON(), seq: 1, ts: 1 });
    });

    await transport.shutdown();
    expect(armed).toEqual([100, 250]);
  });

  test('a dial with no connect deadline of its own is armed with the handshake delay twice', async () => {
    // Unset is the default and means "the handshake deadline", the one bound a
    // dial had before the key existed — not a constant of its own.
    const transport = new TcpTransport(new NodeAddress('inbound-guards', '127.0.0.1', 19_413, 'test-run'), new NoopLogger(), {
      handshakeTimeoutMs: 250,
      incompleteFrameIdleMs: 900,
    });
    internals(transport).backend = {
      listen: () => Promise.resolve({ port: 0, close: () => {} }),
      connect: () => new Promise<never>(() => {}),
    };
    const peer = new NodeAddress('inbound-guards-peer', '127.0.0.1', 19_414, 'test-run');

    const armed = armedDelays(() => {
      transport.send(peer, { kind: 'heartbeat', from: peer.toJSON(), seq: 1, ts: 1 });
    });

    await transport.shutdown();
    expect(armed).toEqual([250, 250]);
  });

  test('an unconfigured transport still enforces the shipped bounds', () => {
    // The control case.  Without it the four above would pass just as happily
    // if the constants had been dropped and every default become the option's
    // own — which is the shape in which "configurable" silently moves a bound.
    const transport = newTransport(19_405);
    const log = new CapturingLogger();
    const defaulted = new TcpTransport(new NodeAddress('inbound-guards', '127.0.0.1', 19_406, 'test-run'), log);
    const socket = mockSocket();
    internals(defaulted).attachInbound(socket);
    fireHandshakeDeadline(defaulted, internals(defaulted).bySocket.get(socket)!);

    expect(log.warnings.join('\n')).toContain(`sent no hello within ${HANDSHAKE_TIMEOUT_MS} ms`);
    expect(transport.maxFrameBytes).toBe(DEFAULT_MAX_FRAME_BYTES);
  });

  test('a stall deadline at or below the handshake deadline is refused at construction', () => {
    // The one cross-field rule, and it is not decoration: a socket that sends
    // nothing at all never reaches the stall deadline, so the handshake timer
    // is the only thing that reclaims it.  Inverting the two swaps their roles
    // for a peer that sends three bytes and stops.
    const address = new NodeAddress('inbound-guards', '127.0.0.1', 19_407, 'test-run');
    expect(
      () =>
        new TcpTransport(address, new NoopLogger(), {
          handshakeTimeoutMs: 5_000,
          incompleteFrameIdleMs: 5_000,
        }),
    ).toThrow(OptionsError);
    expect(
      () =>
        new TcpTransport(address, new NoopLogger(), {
          handshakeTimeoutMs: 5_000,
          incompleteFrameIdleMs: 1_000,
        }),
    ).toThrow(/must be greater than handshakeTimeoutMs/);
    // Neither set is the shipped pair, and it is ordered.
    expect(() => new TcpTransport(address, new NoopLogger(), {})).not.toThrow();
  });

  test('one bound alone is checked against the default the other resolves to', () => {
    // The rule is about the pair the transport will *run* with, not about the
    // pair the caller happened to type.  An unsupplied half is not absent at
    // run time — `Transport`'s constructor fills it from `cluster/Constants.ts`
    // one line after the validator has been and gone — so a rule that only
    // fired when both were supplied was silent for exactly the inputs an
    // operator writes: one key.
    const address = new NodeAddress('inbound-guards', '127.0.0.1', 19_409, 'test-run');
    // The measured hole: this transport used to construct, and resolved to the
    // inverted pair (5000, 1000) the rule exists to prevent.
    expect(() => new TcpTransport(address, new NoopLogger(), { incompleteFrameIdleMs: 1_000 })).toThrow(
      new RegExp(`must be greater than handshakeTimeoutMs \\(${HANDSHAKE_TIMEOUT_MS} ms`),
    );
    // Raising the handshake deadline past the default stall deadline is the
    // same inversion from the other side.
    expect(
      () =>
        new TcpTransport(address, new NoopLogger(), {
          handshakeTimeoutMs: INCOMPLETE_FRAME_IDLE_MS,
        }),
    ).toThrow(/handshakeTimeoutMs must be less than incompleteFrameIdleMs/);
    // Either half may still move alone, as far as the other one's default
    // allows: this is a bound on the pair, not a freeze on the two numbers.
    expect(() => new TcpTransport(address, new NoopLogger(), { handshakeTimeoutMs: 1_000 })).not.toThrow();
    expect(
      () =>
        new TcpTransport(address, new NoopLogger(), {
          incompleteFrameIdleMs: HANDSHAKE_TIMEOUT_MS + 1,
        }),
    ).not.toThrow();
  });

  test('none of the bounds has an "off" spelling', () => {
    // `0` is a distinct way of breaking the node for each: no handshake window,
    // no time for a dial to connect, no room to buffer a send racing the
    // handshake, no inbound connection admitted, no connection allowed to end
    // off a frame boundary.
    const address = new NodeAddress('inbound-guards', '127.0.0.1', 19_408, 'test-run');
    for (const options of [
      { handshakeTimeoutMs: 0 },
      { connectTimeoutMs: 0 },
      { outboundQueueSize: 0 },
      { maxInboundConnections: 0 },
      { incompleteFrameIdleMs: 0 },
    ]) {
      expect(() => new TcpTransport(address, new NoopLogger(), options)).toThrow(OptionsError);
    }
  });
});
