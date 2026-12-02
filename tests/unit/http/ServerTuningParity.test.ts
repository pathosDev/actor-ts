import { connect, type Socket } from 'node:net';
import { afterEach, describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { Config } from '../../../src/config/Config.js';
import { ExpressBackend } from '../../../src/http/backend/ExpressBackend.js';
import { FastifyBackend } from '../../../src/http/backend/FastifyBackend.js';
import { HonoBackend } from '../../../src/http/backend/HonoBackend.js';
import { NativeHttpBackend } from '../../../src/http/backend/NativeHttpBackend.js';
import { NativeHttpBackendOptions } from '../../../src/http/backend/NativeHttpBackendOptions.js';
import {
  applyServerOptions,
  enforceHeaderTimeout,
  enforceMaxConnections,
  type Http2SessionLike,
  type HttpServerBackend,
  type NodeHttpServerLike,
  type ServerBinding,
} from '../../../src/http/backend/HttpServerBackend.js';
import { HttpExtensionId } from '../../../src/http/HttpExtension.js';
import { HttpServerOptions } from '../../../src/http/HttpServerOptions.js';
import { complete, get, type Route } from '../../../src/http/Route.js';
import { Status } from '../../../src/http/Types.js';
import { LogLevel, NoopLogger } from '../../../src/Logger.js';
import { diagnoseMaxConnections } from '../../util/MaxConnectionsSupport.js';

/**
 * #870 — `actor-ts.http.server` installs connection-level bounds on the server
 * a backend just started listening on.  Modelled on `BodySizeParity.test.ts`,
 * but with the opposite conclusion baked in: the body cap is a property of the
 * *framework* and holds on all three backends, while these bounds are
 * properties of a `node:http` server and hold only where one exists.
 *
 * So this suite asserts **per-target support explicitly**, in the shape
 * `BackendTransportFrameCap.test.ts` uses for the `ws` shim.  A test that
 * expected one behaviour everywhere would be wrong on Hono, and papering over
 * that is how a caveat becomes a surprise in production.
 *
 * **The Hono expectation is about the runtime, not about Hono.**  Hono owns no
 * server: it delegates to a per-runtime runner, and only `@hono/node-server`
 * hands its `node:http` server back (as `HonoServerHandle.raw`).  This suite
 * runs under Bun, where `Bun.serve` exposes neither that server nor an
 * equivalent knob — so the cap is *not installed*, and the test says so out
 * loud.  The day a Hono runner exposes one, this case goes red and both the
 * docs caveat and the table in `applyServerOptions` can be lifted.
 */

const backends: Array<[name: string, make: () => HttpServerBackend, installsCap: boolean, installsIdleTimeout: boolean]> = [
  ['fastify', () => new FastifyBackend({ logger: false }), true, true],
  ['express', () => new ExpressBackend(), true, true],
  // The cap is false under Bun — see the note above; it would be true under
  // Node.  The idle timeout is true on every runtime but Deno: under Bun it is
  // `Bun.serve`'s own `idleTimeout`, which the runner writes (#1487).
  ['hono', () => new HonoBackend(), false, true],
  // The native backend's default `node` listener is a `node:http` server of
  // its own, Express's case; its `runtime` listener is `Bun.serve` here, Hono's.
  ['native', () => new NativeHttpBackend(), true, true],
  [
    'native (runtime listener)',
    () => new NativeHttpBackend(NativeHttpBackendOptions.create().withListener('runtime')),
    false,
    true,
  ],
];

const live: Array<{ binding: ServerBinding; system: ActorSystem }> = [];
const sockets: Socket[] = [];

afterEach(async () => {
  while (sockets.length) sockets.shift()!.destroy();
  while (live.length) {
    const { binding, system } = live.shift()!;
    await binding.unbind();
    await system.terminate();
  }
});

const routes: Route = get(() => complete(Status.OK, 'ok'));

async function start(backend: HttpServerBackend, maxConnections: number): Promise<ServerBinding> {
  const systemOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  const system = ActorSystem.create('http-server-tuning-parity', systemOptions);
  const serverOptions = HttpServerOptions.create().withMaxConnections(maxConnections);
  const binding = await system
    .extension(HttpExtensionId)
    .newServerAt('127.0.0.1', 0)
    .useBackend(backend)
    .withServerOptions(serverOptions)
    .bind(routes);
  live.push({ binding, system });
  return binding;
}

/**
 * Connect, and **speak** — a connection the server has never heard from is not
 * a connection it can be asked about.
 *
 * Measured on bun 1.4.0 (#1505): a `node:http` server on Linux surfaces an
 * accepted socket only once its first byte arrives — no `'connection'` event,
 * and `getConnections()` answers 0 — while on Windows and on node the event
 * fires on accept.  A test that connects and stays silent therefore asks the
 * Linux server about a connection it does not have, and the cap it is testing
 * cannot act on one it cannot see.  Sending a request makes the two platforms
 * agree, and it is also the connection a cap is actually about.
 *
 * An `'error'` after the connect is expected rather than exceptional: the cap
 * refuses by destroying, which reaches the client as `ECONNRESET`.  It is
 * swallowed here and observed as the `'close'` that follows it.
 */
function open(binding: ServerBinding): Promise<Socket> {
  return new Promise((resolve, reject) => {
    let connected = false;
    const socket = connect({ host: binding.host, port: binding.port }, () => {
      connected = true;
      resolve(socket);
      socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n');
    });
    socket.on('error', (error) => {
      if (!connected) reject(error);
    });
    sockets.push(socket);
  });
}

/** Resolve `true` if the server closes `socket` within `withinMs`. */
function closedWithin(socket: Socket, withinMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    // Without this listener the socket stays paused and never emits 'close',
    // so every case reads as "left open" whatever the server did.
    socket.on('data', () => {
      /* drain */
    });
    socket.once('close', () => resolve(true));
    const timer = setTimeout(() => resolve(false), withinMs);
    (timer as { unref?: () => void }).unref?.();
  });
}

describe('the resolved server policy reaches each backend', () => {
  test.each(backends)('%s', async (name, make, installsCap) => {
    const binding = await start(make(), 1);
    await open(binding);
    const second = await open(binding);

    // One assertion, two meanings, and the boolean in the table is the whole
    // point: on a backend that owns a node:http server the cap closes the
    // second connection; on one that does not, the connection survives and
    // the key is documented as unavailable rather than quietly ineffective.
    const closed = await closedWithin(second, 3_000);
    // Only when it is about to fail: the probe binds two servers and costs
    // about two seconds, which is worth paying once on a red run and never on
    // a green one.  `expect(true).toBe(false)` is what this said on the Linux
    // runners for five runs of five, and it named neither the layer nor the
    // platform (#1505).
    const diagnosis = closed === installsCap ? undefined : await diagnoseMaxConnections();
    expect(closed, diagnosis).toBe(installsCap);
  });

  test.each(backends)(
    '%s says what it installed, on the binding listen() returns',
    async (_name, make, installsCap, installsIdleTimeout) => {
      // What `HttpExtension.bind` warns from.  A backend that dropped the report
      // would leave an inert policy unannounced — which is how all three shipped
      // until #870 — so each one is held to returning it.  The cap's boolean
      // covers three of the four fields here: under Bun, Hono has no server to
      // install them on.  The idle timeout has its own: `Bun.serve` takes it
      // when it is built (#1487).
      const binding = await make().listen('127.0.0.1', 0, {
        idleTimeoutMs: 5_000,
        headerTimeoutMs: 60_000,
        requestTimeoutMs: 20_000,
        maxConnections: 5,
      });
      try {
        expect(binding.serverOptionsReport).toEqual({
          idleTimeoutMs: installsIdleTimeout,
          headerTimeoutMs: installsCap,
          requestTimeoutMs: installsCap,
          maxConnections: installsCap,
        });
      } finally {
        await binding.unbind();
      }
    },
  );
});

/**
 * #1487 — `idle-timeout` from HOCON, end to end on each backend: a keep-alive
 * connection that has had its one exchange is closed once it has been idle
 * that long.
 *
 * A separate case from the cap above, because the two do not travel together
 * any more.  Fastify and Express write it as `keepAliveTimeout` on their
 * `node:http` server — which both runtimes pad by a second — and the Hono
 * backend under Bun hands it to `Bun.serve` as `idleTimeout`, whole seconds
 * checked on a 4 s sweep, so the connection is closed within a sweep of going
 * idle.  Unset, none of the three would close it within this window: Fastify
 * keeps 72 s, Express 5 s — the closest — and Hono under Bun 36 s.
 */
describe('a HOCON idle-timeout reaches every backend', () => {
  /** A sweep of Bun's idle check, plus slack for a loaded machine. */
  const WITHIN_MS = 5_000;

  /** How long after its response the server closed an idle keep-alive connection, or `null` past `withinMs`. */
  function idleCloseAfterResponse(binding: ServerBinding, withinMs: number): Promise<number | null> {
    return new Promise((resolve, reject) => {
      let received = '';
      let answeredAt: number | undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const socket = connect({ host: binding.host, port: binding.port }, () => {
        socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n');
      });
      sockets.push(socket);
      socket.on('data', (chunk) => {
        received += chunk.toString('latin1');
        // `ok` is the whole body: once it is in, the connection is idle.
        if (answeredAt === undefined && received.endsWith('ok')) {
          answeredAt = performance.now();
          timer = setTimeout(() => resolve(null), withinMs);
        }
      });
      socket.on('error', () => {
        /* observed as the close that follows */
      });
      socket.on('close', () => {
        if (timer) clearTimeout(timer);
        if (answeredAt === undefined) reject(new Error(`closed before the response completed: ${JSON.stringify(received)}`));
        else resolve(performance.now() - answeredAt);
      });
    });
  }

  test.each(backends)(
    '%s',
    async (_name, make) => {
      const systemOptions = ActorSystemOptions.create()
        .withLogger(new NoopLogger())
        .withLogLevel(LogLevel.Off)
        .withConfig(Config.parseString('actor-ts.http.server.idle-timeout = 2s'));
      const system = ActorSystem.create('http-server-idle-timeout-parity', systemOptions);
      const binding = await system.extension(HttpExtensionId).newServerAt('127.0.0.1', 0).useBackend(make()).bind(routes);
      live.push({ binding, system });

      const closedAfterMs = await idleCloseAfterResponse(binding, WITHIN_MS);

      expect(closedAfterMs, 'an idle keep-alive connection outlived idle-timeout = 2s by more than a sweep').not.toBeNull();
      expect(binding.serverOptionsReport?.idleTimeoutMs).toBe(true);
    },
    15_000,
  );
});

/**
 * The mapping itself, away from any server — the half that is the same on
 * every target, so it is worth pinning once rather than three times.
 */
describe('applyServerOptions', () => {
  test('writes every field the policy names', () => {
    const server: NodeHttpServerLike = {};
    const report = applyServerOptions(server, {
      idleTimeoutMs: 1_000,
      headerTimeoutMs: 2_000,
      requestTimeoutMs: 3_000,
      maxConnections: 4,
    });

    expect(server.keepAliveTimeout).toBe(1_000);
    expect(server.headersTimeout).toBe(2_000);
    expect(server.requestTimeout).toBe(3_000);
    expect(server.maxConnections).toBe(4);
    // Written is not the same as in effect.  The two bounds actor-ts holds
    // itself need the server to report its connections, and one without `on`
    // cannot host either guard — the property alone is what on Bun was
    // accepted and ignored, so it does not count.
    expect(report).toEqual({
      idleTimeoutMs: true,
      headerTimeoutMs: false,
      requestTimeoutMs: true,
      maxConnections: false,
    });
  });

  test('reports the two bounds actor-ts holds as in effect where their guard was installed', () => {
    const server: NodeHttpServerLike = { on: (() => server) as NodeHttpServerLike['on'] };
    const report = applyServerOptions(server, {
      idleTimeoutMs: 1_000,
      headerTimeoutMs: 2_000,
      requestTimeoutMs: 3_000,
      maxConnections: 4,
    });

    expect(report).toEqual({
      idleTimeoutMs: true,
      headerTimeoutMs: true,
      requestTimeoutMs: true,
      maxConnections: true,
    });
  });

  test('a header-timeout of 0 is in effect wherever the property is written — it asks for no guard, and gets none', () => {
    // Reported as not in effect, the opt-out would be warned about on every
    // backend that honours it.
    expect(applyServerOptions({}, { headerTimeoutMs: 0 }).headerTimeoutMs).toBe(true);
  });

  test('an unset field and an Infinity cap are reported as not installed — nothing was', () => {
    const server: NodeHttpServerLike = { on: (() => server) as NodeHttpServerLike['on'] };
    expect(applyServerOptions(server, { maxConnections: Infinity })).toEqual({
      idleTimeoutMs: false,
      headerTimeoutMs: false,
      requestTimeoutMs: false,
      maxConnections: false,
    });
  });

  test('leaves a field the policy does not name completely alone', () => {
    // Load-bearing, not tidiness: Fastify sets keepAliveTimeout to 72 s on
    // purpose, and an unset idle-timeout has to preserve that rather than
    // overwrite it with `undefined`.
    const server: NodeHttpServerLike = { keepAliveTimeout: 72_000, requestTimeout: 0 };
    const applied = applyServerOptions(server, { headerTimeoutMs: 5_000 });

    expect(server.keepAliveTimeout).toBe(72_000);
    expect(server.requestTimeout).toBe(0);
    expect(server.headersTimeout).toBe(5_000);
    expect(applied.idleTimeoutMs).toBe(false);
    expect(applied.maxConnections).toBe(false);
  });

  test('does not write Infinity — it is the code spelling of "no cap", not a value', () => {
    const server: NodeHttpServerLike = {};
    const applied = applyServerOptions(server, { maxConnections: Infinity });

    expect(server.maxConnections).toBeUndefined();
    expect(applied.maxConnections).toBe(false);
  });

  test('0 IS written — it is the runtime\'s own "disable this guard"', () => {
    const server: NodeHttpServerLike = { requestTimeout: 300_000 };
    applyServerOptions(server, { requestTimeoutMs: 0 });

    expect(server.requestTimeout).toBe(0);
  });

  test('an absent server is ordinary — it is how an untunable runtime reports itself', () => {
    expect(applyServerOptions(undefined, { maxConnections: 1 }).maxConnections).toBe(false);
    expect(applyServerOptions(null, { maxConnections: 1 }).maxConnections).toBe(false);
  });

  /**
   * `keepAliveTimeout` is an HTTP/1.1 property: an HTTP/2 session never reads
   * it.  Measured on node v26.10.0 and bun 1.4.2, an h2 session that completed
   * one request under `keepAliveTimeout = 800` was still open past 5 s, on
   * Fastify and on a bare `http2.createSecureServer` alike.  So `idle-timeout`
   * reaches each session from `'session'`: the runtime's own session timer is
   * cleared and a timer of the framework's own, counting open streams, bounds
   * it — or, for a session that cannot report its streams, the runtime's timer
   * is armed with the value instead.  `Http2SessionIdle.test.ts` pins the
   * stream counting itself.
   */
  type RecordedTimeout = { readonly milliseconds: number; readonly callback: (() => void) | undefined };

  function sessionServer() {
    const listeners = new Map<string, Array<(...args: ReadonlyArray<unknown>) => void>>();
    const server: NodeHttpServerLike = {
      on: ((event: string, listener: (...args: ReadonlyArray<unknown>) => void): unknown => {
        listeners.set(event, [...(listeners.get(event) ?? []), listener]);
        return server;
      }) as NodeHttpServerLike['on'],
    };
    const openSession = ({ reportsStreams = false }: { readonly reportsStreams?: boolean } = {}) => {
      const timeouts: RecordedTimeout[] = [];
      let closed = 0;
      let destroyed = false;
      let subscribedToStreams = false;
      const session: Http2SessionLike = {
        setTimeout: (milliseconds, callback) => {
          timeouts.push({ milliseconds, callback });
          return session;
        },
        close: () => {
          closed++;
        },
        destroy: () => {
          destroyed = true;
        },
        ...(reportsStreams
          ? {
              on: () => {
                subscribedToStreams = true;
                return session;
              },
              once: () => session,
            }
          : {}),
      };
      for (const listener of listeners.get('session') ?? []) listener(session);
      return {
        timeouts,
        get closed() {
          return closed;
        },
        get destroyed() {
          return destroyed;
        },
        get subscribedToStreams() {
          return subscribedToStreams;
        },
      };
    };
    return { server, openSession, subscribed: (event: string): number => listeners.get(event)?.length ?? 0 };
  }

  test("idle-timeout reaches a session that cannot report its streams through the runtime's timer, and its expiry closes the session", () => {
    const { server, openSession } = sessionServer();
    applyServerOptions(server, { idleTimeoutMs: 800 });

    const opened = openSession();

    // Cleared first — whatever a backend armed — then armed with the value.
    expect(
      opened.timeouts.map((t) => t.milliseconds),
      'idle-timeout never reached the HTTP/2 session',
    ).toEqual([0, 800]);
    expect(opened.closed, 'the session was closed before its timer fired').toBe(0);
    opened.timeouts[1]!.callback?.();
    // `close`, not `destroy`: whatever is still open finishes, and the client
    // learns why through a GOAWAY.
    expect(opened.closed, 'the timer fired and nothing closed the session').toBe(1);
    expect(opened.destroyed, 'an idle session was torn down rather than closed').toBe(false);
  });

  test("a session that reports its streams has the runtime's timer cleared and not re-armed — the framework's own governs it", () => {
    const { server, openSession } = sessionServer();
    applyServerOptions(server, { idleTimeoutMs: 800 });

    const opened = openSession({ reportsStreams: true });

    expect(opened.timeouts.map((t) => t.milliseconds)).toEqual([0]);
    expect(opened.subscribedToStreams, "the idle timer never learned of the session's streams").toBe(true);
  });

  test('every session gets its own timer, not only the first', () => {
    const { server, openSession } = sessionServer();
    applyServerOptions(server, { idleTimeoutMs: 1_500 });

    const first = openSession();
    const second = openSession();

    expect(first.timeouts.map((t) => t.milliseconds)).toEqual([0, 1_500]);
    expect(second.timeouts.map((t) => t.milliseconds)).toEqual([0, 1_500]);
  });

  test('idle-timeout 0 disarms the session timer — the documented "0 disables it" on HTTP/2 too', () => {
    // `0` is how both runtimes clear a session timer someone else armed:
    // Fastify arms its own 72 s `http2SessionTimeout` in a 'session' listener
    // of its own, and a later `setTimeout(0)` is what lifts it — measured on
    // node v26.10.0 and bun 1.4.2 against a 1 s timer armed first.
    const { server, openSession } = sessionServer();
    applyServerOptions(server, { idleTimeoutMs: 0 });

    const opened = openSession();

    expect(opened.timeouts.map((t) => t.milliseconds)).toEqual([0]);
  });

  test("an unset idle-timeout leaves a session's timer to the backend", () => {
    // The negative control: unset keeps the backend's own — on an HTTP/2
    // session Fastify's own session timer, 72 s on Node and 144 s on Bun.
    const { server, openSession, subscribed } = sessionServer();
    applyServerOptions(server, { requestTimeoutMs: 3_000, maxConnections: 10 });

    expect(subscribed('session'), 'a policy without idle-timeout subscribed to sessions').toBe(0);
    // Beside the header deadline, which does subscribe, the timer is still untouched.
    applyServerOptions(server, { headerTimeoutMs: 60_000 });
    expect(openSession().timeouts, 'an unset idle-timeout armed a session timer').toEqual([]);
  });
});

/**
 * The header deadline held in this repository, against a server that ignores
 * the property — which on the primary toolchain is every server there is.
 *
 * Measured on a bare `node:http` server, a socket that sends a header block
 * with no terminating blank line: node v26.7.0 answers `408` and closes;
 * bun 1.4.0 stores `headersTimeout`, reports it back unchanged and enforces
 * nothing (`2000`, `40000`, `120000` and `0` all closed at ~12 s with no bytes
 * received, which is Bun's own idle timeout); deno 2.6.8 ignores it and never
 * closes at all.  `HttpConfigDefaults.test.ts` observes the repaired behaviour
 * end to end; this pins the mechanism, including the two halves that suite
 * cannot reach — the `'upgrade'` path and a runtime with no seam (#870).
 */
describe('the header deadline is enforced here, not delegated', () => {
  type FakeSocket = {
    destroy: () => void;
    once: (event: 'close', listener: () => void) => unknown;
    end: (data?: string) => unknown;
  };
  type FakeListener = (...args: ReadonlyArray<unknown>) => void;

  /** Long enough to be unambiguous under load, short enough to stay a unit test. */
  const DEADLINE_MS = 25;
  const SETTLE_MS = 400;

  const settle = (): Promise<void> =>
    new Promise((resolve) => {
      const timer = setTimeout(resolve, SETTLE_MS);
      (timer as { unref?: () => void }).unref?.();
    });

  function fakeServer() {
    const listeners = new Map<string, FakeListener[]>();
    const record = (event: string, listener: FakeListener): unknown => {
      const existing = listeners.get(event);
      if (existing) existing.push(listener);
      else listeners.set(event, [listener]);
      return undefined;
    };
    const server: NodeHttpServerLike = { on: record as NodeHttpServerLike['on'] };
    const emit = (event: string, ...args: ReadonlyArray<unknown>): void => {
      for (const listener of listeners.get(event) ?? []) listener(...args);
    };
    const connect = () => {
      let destroyed = false;
      let wrote = '';
      const closeListeners: Array<() => void> = [];
      const socket: FakeSocket = {
        destroy: () => {
          destroyed = true;
        },
        once: (_event, listener) => {
          closeListeners.push(listener);
          return socket;
        },
        end: (data) => {
          wrote += data ?? '';
          return socket;
        },
      };
      emit('connection', socket);
      return {
        socket,
        get destroyed() {
          return destroyed;
        },
        get wrote() {
          return wrote;
        },
        close: () => {
          for (const listener of closeListeners) listener();
        },
      };
    };
    return { server, connect, emit };
  }

  test('a runtime that ignores headersTimeout still hangs up on a slow-loris', async () => {
    const { server, connect } = fakeServer();
    applyServerOptions(server, { headerTimeoutMs: DEADLINE_MS });

    // The fake never acts on this, which is the whole point of the fake.
    expect(server.headersTimeout).toBe(DEADLINE_MS);

    const connection = connect();
    await settle();

    expect(connection.destroyed, 'the header deadline never fired').toBe(true);
    expect(connection.wrote, 'hung up without the documented 408').toContain('408 Request Timeout');
  });

  test('a completed header block disarms the deadline', async () => {
    // Both halves, or this passes against a guard that never arms: the socket
    // that finished its headers survives, the one beside it that did not does
    // not.
    const { server, connect, emit } = fakeServer();
    applyServerOptions(server, { headerTimeoutMs: DEADLINE_MS });

    const completed = connect();
    const dribbling = connect();
    emit('request', { socket: completed.socket }, {});
    await settle();

    expect(completed.destroyed, 'a request that delivered its headers was cut off').toBe(false);
    expect(dribbling.destroyed, 'the deadline was not armed at all').toBe(true);
  });

  test('a WebSocket upgrade disarms it too, or every socket dies one timeout in', async () => {
    // `'upgrade'` hands (request, socket, head) — the socket at a different
    // index than `'request'` puts it, which is why the guard matches by
    // identity.  Without this arm a WebSocket connection, whose whole purpose
    // is to outlive its handshake, is destroyed a header timeout after it
    // opens.
    const { server, connect, emit } = fakeServer();
    applyServerOptions(server, { headerTimeoutMs: DEADLINE_MS });

    const upgraded = connect();
    emit('upgrade', {}, upgraded.socket, new Uint8Array());
    await settle();

    expect(upgraded.destroyed).toBe(false);
  });

  test('0 arms nothing — the documented opt-out, not "close immediately"', async () => {
    const { server, connect } = fakeServer();
    applyServerOptions(server, { headerTimeoutMs: 0 });

    // Still written: `0` is also `node:http`'s own spelling for "no bound".
    expect(server.headersTimeout).toBe(0);

    const connection = connect();
    await settle();

    expect(connection.destroyed).toBe(false);
  });

  test('the other three knobs arm no deadline of their own', async () => {
    // The negative control: a policy that only caps connections must not start
    // hanging up on connections that are merely slow.
    const { server, connect } = fakeServer();
    applyServerOptions(server, { idleTimeoutMs: 1_000, requestTimeoutMs: 3_000, maxConnections: 10 });

    const connection = connect();
    await settle();

    expect(connection.destroyed).toBe(false);
  });

  test('a closed connection disarms itself, so nothing is left holding a timer', async () => {
    const { server, connect } = fakeServer();
    applyServerOptions(server, { headerTimeoutMs: DEADLINE_MS });

    const connection = connect();
    connection.close();
    await settle();

    // `destroy` on an already-closed socket is harmless, but a guard that
    // still fired would also still be writing to it — and, on a real server,
    // holding the timer that keeps the process awake.
    expect(connection.wrote).toBe('');
  });

  test('a server that emits no connections is left alone rather than half-guarded', () => {
    // `Bun.serve` / `Deno.serve` handles reach `applyServerOptions` with no
    // `on` at all, and Deno's `node:http` shim has one that never emits
    // `'connection'`.  Writing the property and installing nothing is the
    // honest outcome; throwing would take down a bind that works today.
    const server: NodeHttpServerLike = {};
    expect(() => applyServerOptions(server, { headerTimeoutMs: 1_000 })).not.toThrow();
    expect(server.headersTimeout).toBe(1_000);
    expect(enforceHeaderTimeout(server, 1_000)()).toEqual({ installed: false, endpointEntries: 0 });
  });
});

/**
 * The cap held in this repository, against a server that ignores the property.
 *
 * This is the half no end-to-end case here can reach.  The three cases above
 * pass locally *because the runtime enforces `maxConnections` itself* — probed
 * on bun 1.4.0 and node v26.7.0, the second connection is closed and only one
 * `'connection'` event is emitted, the refused socket never reaching a
 * listener.  On GitHub's Linux runners the same bun release does not, which is
 * how those three cases were red on `develop` in two independent workflows
 * while green on every developer machine.
 *
 * A fake stands in for that runtime deliberately: it is the only way to write
 * "the property was set and the runtime did nothing about it" as a test that
 * fails on the machine reading it, rather than only on an operating system
 * this suite cannot run.  What the fake does *not* stand in for is whether the
 * event fires at all on that runtime — that stays a CI observation, and the
 * three cases above are what report it.
 */
describe('the connection cap is enforced here, not delegated', () => {
  type FakeSocket = { destroy: () => void; once: (event: 'close', listener: () => void) => unknown };

  function fakeServer() {
    const listeners: Array<(socket: FakeSocket) => void> = [];
    const server: NodeHttpServerLike = {
      // Only `'connection'` hands out a socket.  The other events the policy
      // subscribes to carry other objects — an HTTP/2 session, a request — and
      // handing them this socket would test a server no runtime is.
      on: (event, listener) => {
        if (event === 'connection') listeners.push(listener as (socket: FakeSocket) => void);
        return server;
      },
    };
    const open = (): { destroyed: boolean; close: () => void } => {
      let destroyed = false;
      const closeListeners: Array<() => void> = [];
      const socket: FakeSocket = {
        destroy: () => {
          destroyed = true;
        },
        once: (_event, listener) => {
          closeListeners.push(listener);
          return socket;
        },
      };
      for (const listener of listeners) listener(socket);
      return {
        get destroyed() {
          return destroyed;
        },
        close: () => {
          for (const l of closeListeners) l();
        },
      };
    };
    return { server, open };
  }

  test('a socket that cannot report its close is still counted, not waved through', () => {
    // The direction a security control has to degrade in.  The first shape of
    // this guard read `if (typeof socket.once !== 'function') { held--; return; }`
    // — so on a runtime whose sockets carry no `once`, every connection was
    // counted and immediately uncounted, `held` never grew, and the cap never
    // fired at all.  Failing open is the one outcome a cap must not have; a
    // count that only rises is stricter than asked for, which is the wrong
    // answer in the right direction.
    const listeners: Array<(socket: { destroy: () => void }) => void> = [];
    const server: NodeHttpServerLike = {
      on: (_event, listener) => {
        listeners.push(listener as (socket: { destroy: () => void }) => void);
        return server;
      },
    };
    const report = enforceMaxConnections(server, 1);
    const openWithoutOnce = (): boolean => {
      let destroyed = false;
      // No `once` — the shape the old guard silently gave up on.
      for (const listener of listeners)
        listener({
          destroy: () => {
            destroyed = true;
          },
        });
      return destroyed;
    };

    expect(openWithoutOnce()).toBe(false);
    expect(openWithoutOnce(), 'the cap failed open on a socket with no close event').toBe(true);
    expect(report().refused).toBe(1);
  });

  test('a runtime that ignores maxConnections still gets the documented cap', () => {
    const { server, open } = fakeServer();
    applyServerOptions(server, { maxConnections: 2 });

    // The fake never acts on this, which is the whole point of the fake.
    expect(server.maxConnections).toBe(2);

    const first = open();
    const second = open();
    const third = open();

    expect(first.destroyed).toBe(false);
    expect(second.destroyed).toBe(false);
    expect(third.destroyed, 'the connection past the cap was admitted').toBe(true);
  });

  test('a closed connection releases its slot, so the cap bounds concurrency and not a lifetime', () => {
    // Without the 'close' bookkeeping the count only rises and `max-connections
    // = 2` becomes "two connections, ever" — a server that stops accepting
    // after its third client and reports nothing.
    const { server, open } = fakeServer();
    applyServerOptions(server, { maxConnections: 2 });

    const first = open();
    open();

    // Both halves, or this passes against no guard at all: with the cap full a
    // further connection must be refused, and after a close the next one must
    // not be.  Asserting only the second is true of a server that never
    // refuses anything.
    expect(open().destroyed, 'the cap was not holding before the close').toBe(true);
    first.close();
    expect(open().destroyed, 'a slot freed by a close was not reused').toBe(false);
  });

  test('an unset max-connections installs no cap at all', () => {
    // The negative control: the guard must not be armed by the other three
    // knobs, or a policy that only sets timeouts would start dropping traffic.
    const { server, open } = fakeServer();
    applyServerOptions(server, { idleTimeoutMs: 1_000, headerTimeoutMs: 2_000, requestTimeoutMs: 3_000 });

    for (let i = 0; i < 50; i++) expect(open().destroyed).toBe(false);
  });

  test('Infinity installs no cap, matching the property that is deliberately not written', () => {
    const { server, open } = fakeServer();
    applyServerOptions(server, { maxConnections: Infinity });

    expect(server.maxConnections).toBeUndefined();
    for (let i = 0; i < 50; i++) expect(open().destroyed).toBe(false);
  });

  test('a server that cannot report connections is left alone rather than half-guarded', () => {
    // `Bun.serve` / `Deno.serve` handles reach `applyServerOptions` as objects
    // with no `on`.  Writing the property and installing nothing is the honest
    // outcome; throwing would take down a bind that works today.
    const server: NodeHttpServerLike = {};
    expect(() => applyServerOptions(server, { maxConnections: 1 })).not.toThrow();
    expect(server.maxConnections).toBe(1);
  });
});

/**
 * The connection cap against a **real** `node:http` server, with the runtime's
 * own `maxConnections` deliberately left unset.
 *
 * This case exists to answer a question the three end-to-end cases above
 * cannot: they were red on GitHub's Linux runners and green on Windows and in
 * every local run, and a timeout tells you only that the second connection
 * lived — not whether the guard was installed, whether the connection event
 * ever reached it, or whether it hung up on a socket whose close the peer did
 * not observe.  Those are three different defects with three different fixes.
 *
 * So: no backend, no framework, no property for the runtime to honour.  If
 * this passes where those fail, the guard works and the gap is in what the
 * backend hands us; if it fails, the report in the message says which half.
 */
/** Enough of a request for a server to surface the connection — see below. */
const REQUEST_BYTES = 'GET / HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n';

describe('the connection cap on a bare node:http server', () => {
  test('holds without the runtime property, and says what it saw if it does not', async () => {
    const { createServer } = await import('node:http');
    const server = createServer((_request, response) => {
      response.end('ok');
    });
    // Unset on purpose: with it, a runtime that honours the property would
    // close the socket and this case would pass without exercising the guard.
    expect(server.maxConnections).toBeUndefined();

    const report = enforceMaxConnections(server as unknown as NodeHttpServerLike, 1);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    // The connection has to **speak**.  Measured on bun 1.4.0: an `http.Server`
    // emits `'connection'` for an accepted socket immediately on Windows and on
    // node, and on Linux only once its first byte arrives — `getConnections()`
    // answers 0 until then, so a silent socket is invisible to the server
    // object rather than merely uncounted.  Dialling and staying quiet asks the
    // Linux server about a connection it does not have, and this case's own
    // message says so: `seen=0` (#1505).
    //
    // That is also the split #1409 could not explain — the header deadline held
    // on that runner while the cap did not, on what looked like the same event.
    // A slow-loris writes a partial header block; these dials wrote nothing.
    const dial = (): Promise<Socket> =>
      new Promise((resolve, reject) => {
        let connected = false;
        const socket = connect({ host: '127.0.0.1', port }, () => {
          connected = true;
          resolve(socket);
          socket.write(REQUEST_BYTES);
        });
        // A refusal arrives as ECONNRESET rather than a clean FIN; it is observed
        // by `closedWithin` below, so it must not reject the dial.
        socket.on('error', (error) => {
          if (!connected) reject(error);
        });
        sockets.push(socket);
      });

    try {
      await dial();
      const second = await dial();
      const closed = await closedWithin(second, 3_000);

      const seen = report();
      expect(
        closed,
        `the cap did not close the second connection — installed=${seen.installed} `
          + `seen=${seen.seen} refused=${seen.refused} held=${seen.held}. `
          + 'installed=false means the server exposed no `on`; seen=0 means the '
          + 'connection event never arrived; refused>0 with closed=false means the '
          + 'guard hung up and the peer did not observe it.',
      ).toBe(true);
      expect(seen.installed).toBe(true);
      expect(seen.seen).toBe(2);
      expect(seen.refused).toBe(1);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });
});
