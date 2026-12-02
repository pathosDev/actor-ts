/**
 * #1487 — `actor-ts.http.server.idle-timeout` on the Hono backend under Bun,
 * end to end through `HttpExtension`.
 *
 * Under `bun test` the Hono backend serves through `Bun.serve`, whose own
 * `idleTimeout` is a **whole-connection** bound: a connection is closed once it
 * has been silent that long, between requests *and* while a request is in
 * flight and its handler has written nothing.  It counts whole seconds, at
 * most 255, and checks on a 4 s sweep — a value of `X` seconds is held as
 * `ceil(X / 4)` sweeps, so a silent connection goes up to one sweep early.
 *
 * Before #1487 nothing reached it: a configured `idle-timeout` was ignored, and
 * Bun's own 10 s cut any handler slower than about 12 s with no response — a
 * `requestTimeout()` 503 included.  Now a set key is written there, a key past
 * what Bun can hold fails `bind()` by name, and an unset key is derived from
 * the server's longest request deadline so the 503 is written first.
 *
 * Every wait here is an observation of time itself — a connection the server
 * should close inside a window, one it must not close, a handler meant to be
 * slow — so each carries its own budget and its test an explicit timeout.
 */
import { connect, type Socket } from 'node:net';
import { afterEach, describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { Config } from '../../../src/config/Config.js';
import type { ServerBinding } from '../../../src/http/backend/HttpServerBackend.js';
import { HttpExtensionId, type ServerBuilder } from '../../../src/http/HttpExtension.js';
import { HttpServerOptions } from '../../../src/http/HttpServerOptions.js';
import { requestTimeout } from '../../../src/http/middleware/Timeout.js';
import { complete, concat, fallback, get, path, withMiddleware, type Route } from '../../../src/http/Route.js';
import { Status, type HttpResponse } from '../../../src/http/Types.js';
import type { WebsocketServerRef } from '../../../src/http/websocket/WebsocketMessages.js';
import { websocket } from '../../../src/http/websocket/WebsocketRoute.js';
import { WebsocketServerActor } from '../../../src/http/websocket/WebsocketServerActor.js';
import { LogLevel, NoopLogger } from '../../../src/Logger.js';
import { OptionsError } from '../../../src/util/OptionsValidator.js';
import { RecordingLogger } from '../../util/RecordingLogger.js';

/** Bun's idle sweep: the most a silent connection can outlive its timeout, and the earliest it can be cut before it. */
const ONE_SWEEP_MS = 4_000;
/** Scheduling slack on top of a sweep, for a loaded machine. */
const SLACK_MS = 1_000;

const running: Array<{ readonly system: ActorSystem; readonly binding?: ServerBinding }> = [];
const sockets: Socket[] = [];

afterEach(async () => {
  while (sockets.length) sockets.shift()!.destroy();
  while (running.length) {
    const { system, binding } = running.pop()!;
    if (binding) await binding.unbind();
    await system.terminate();
  }
});

const ok: Route = get(() => complete(Status.OK, 'ok'));

/** A system on the Hono backend under `hocon`, its server bound to `routes` with `configure` applied. */
async function bindHono(
  hocon: string,
  routes: Route = ok,
  configure: (builder: ServerBuilder) => ServerBuilder = (builder) => builder,
): Promise<ServerBinding> {
  const systemOptions = ActorSystemOptions.create()
    .withLogger(new NoopLogger())
    .withLogLevel(LogLevel.Off)
    .withConfig(Config.parseString(`actor-ts.http.backend = hono\n${hocon}`));
  const system = ActorSystem.create('hono-bun-idle-timeout', systemOptions);
  const entry: { system: ActorSystem; binding?: ServerBinding } = { system };
  running.push(entry);
  const binding = await configure(system.extension(HttpExtensionId).newServerAt('127.0.0.1', 0)).bind(routes);
  entry.binding = binding;
  return binding;
}

/** Bind `routesOf(system)` on the Hono backend, keeping what `bind()` logged: the binding and its warnings. */
async function bindHonoRecording(
  routesOf: (system: ActorSystem) => Route,
  hocon = '',
): Promise<{ readonly binding: ServerBinding; readonly warnings: readonly string[] }> {
  const logger = new RecordingLogger(LogLevel.Info);
  const systemOptions = ActorSystemOptions.create()
    .withLogger(logger)
    .withLogLevel(LogLevel.Info)
    .withConfig(Config.parseString(`actor-ts.http.backend = hono\n${hocon}`));
  const system = ActorSystem.create('hono-bun-idle-timeout', systemOptions);
  const entry: { system: ActorSystem; binding?: ServerBinding } = { system };
  running.push(entry);
  const binding = await system.extension(HttpExtensionId).newServerAt('127.0.0.1', 0).bind(routesOf(system));
  entry.binding = binding;
  return { binding, warnings: logger.records.filter((record) => record.level === 'warn').map((record) => record.message) };
}

class SilentServer extends WebsocketServerActor<never, never> {
  onMessage(): void {
    /* never reached — nothing connects here */
  }
}

/** The refusal `bind()` produced, or `undefined` when it bound. */
async function refusalOf(binding: Promise<ServerBinding>): Promise<unknown> {
  try {
    await binding;
    return undefined;
  } catch (error) {
    return error;
  }
}

/** What happened to one request on a fresh connection: the status line, or that the server closed it first. */
type Exchange = { readonly status: number | 'closed without a byte'; readonly afterMs: number };

/**
 * Send one `GET` on a fresh keep-alive connection and settle on the first
 * thing that happens: the response's status line, or the server closing the
 * connection without having written a byte.  Gives up after `giveUpMs`, which
 * fails the case rather than hanging it.
 */
function exchange(binding: ServerBinding, requestPath: string, giveUpMs: number): Promise<Exchange> {
  return new Promise((resolve, reject) => {
    const started = performance.now();
    let received = '';
    const settle = (outcome: Exchange | Error): void => {
      clearTimeout(timer);
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };
    const socket = connect({ host: binding.host, port: binding.port }, () => {
      socket.write(`GET ${requestPath} HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n`);
    });
    sockets.push(socket);
    socket.on('data', (chunk) => {
      received += chunk.toString('latin1');
      const statusLine = /^HTTP\/1\.1 (\d{3})/.exec(received);
      if (statusLine) settle({ status: Number(statusLine[1]), afterMs: performance.now() - started });
    });
    socket.on('error', () => {
      /* observed as the close that follows */
    });
    socket.on('close', () => {
      if (received === '') settle({ status: 'closed without a byte', afterMs: performance.now() - started });
    });
    const timer = setTimeout(() => settle(new Error(`GET ${requestPath}: nothing within ${giveUpMs} ms`)), giveUpMs);
  });
}

/**
 * A keep-alive connection that has had its one exchange and is now idle:
 * resolves with how long after the response the server closed it, or `null`
 * when it was still open `withinMs` later.
 */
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

describe('Hono under Bun — an idle-timeout Bun.serve cannot hold fails bind(), by name', () => {
  test('withIdleTimeoutMs(256_000) is refused, naming the key and the builder method', async () => {
    const serverOptions = HttpServerOptions.create().withIdleTimeoutMs(256_000);
    const refusal = await refusalOf(bindHono('', ok, (builder) => builder.withServerOptions(serverOptions)));

    expect(refusal).toBeInstanceOf(OptionsError);
    expect((refusal as Error).message).toContain('actor-ts.http.server.idle-timeout');
    expect((refusal as Error).message).toContain('withIdleTimeoutMs');
  });

  test('so is HOCON idle-timeout = 5m', async () => {
    const refusal = await refusalOf(bindHono('actor-ts.http.server.idle-timeout = 5m'));

    expect(refusal).toBeInstanceOf(OptionsError);
    expect((refusal as Error).message).toContain('actor-ts.http.server.idle-timeout');
    expect((refusal as Error).message).toContain('withIdleTimeoutMs');
  });

  test('the refusal points at the most Bun.serve holds, and not at turning the bound off', async () => {
    // Under Bun the idle timeout is the one bound on a request whose body stops
    // arriving and on a connection left idle — header-timeout, request-timeout
    // and max-connections cannot be installed there — so 0 is no remedy for a
    // value that is too long.  The whole message is pinned, since a fragment
    // check lets a reworded offer ("zero turns it off") through.
    const message = ((await refusalOf(bindHono('actor-ts.http.server.idle-timeout = 5m'))) as Error).message;

    expect(message).toBe(
      'HttpServerOptions: actor-ts.http.server.idle-timeout (withIdleTimeoutMs in code) is 300000 ms, longer than the '
        + 'Hono backend can hold on this runtime — at most 255000 ms, in whole seconds — and the server would refuse it '
        + 'rather than bind. Set it to 255s or less.',
    );
    expect(message).not.toMatch(/\b0(?:s|ms)?\b/);
  });

  test('255s is the most it holds, and binds', async () => {
    const binding = await bindHono('actor-ts.http.server.idle-timeout = 255s');

    expect(binding.serverOptionsReport?.idleTimeoutMs).toBe(true);
  });
});

describe("Hono under Bun — a set idle-timeout is Bun.serve's idleTimeout", () => {
  test('idle-timeout = 2s closes an idle keep-alive connection within one sweep', async () => {
    const binding = await bindHono('actor-ts.http.server.idle-timeout = 2s');

    const closedAfterMs = await idleCloseAfterResponse(binding, ONE_SWEEP_MS + SLACK_MS);

    expect(closedAfterMs, 'an idle connection outlived idle-timeout = 2s by more than a sweep').not.toBeNull();
    expect(binding.serverOptionsReport?.idleTimeoutMs).toBe(true);
  }, 15_000);
});

describe('Hono under Bun — idle-timeout = 0 fails bind(), since it would remove the only bound (#1767)', () => {
  // Bun.serve reads idleTimeout 0 as "never close", and on this pair nothing
  // else bounds a request whose body stops arriving or a connection left idle:
  // header-timeout, request-timeout and max-connections cannot be installed.
  test('HOCON idle-timeout = 0 is refused, naming the key and the builder method', async () => {
    const refusal = await refusalOf(bindHono('actor-ts.http.server.idle-timeout = 0'));

    expect(refusal).toBeInstanceOf(OptionsError);
    expect((refusal as Error).message).toContain('actor-ts.http.server.idle-timeout');
    expect((refusal as Error).message).toContain('withIdleTimeoutMs');
    expect((refusal as Error).message).toContain('only bound');
  });

  test('so is withIdleTimeoutMs(0)', async () => {
    const serverOptions = HttpServerOptions.create().withIdleTimeoutMs(0);
    const refusal = await refusalOf(bindHono('', ok, (builder) => builder.withServerOptions(serverOptions)));

    expect(refusal).toBeInstanceOf(OptionsError);
    expect((refusal as OptionsError).field).toBe('idleTimeoutMs');
  });
});

describe('Hono under Bun — unset, the idle timeout is derived from the longest request deadline', () => {
  test('a 1 s deadline derives 8 s: idle connections are closed after more than one sweep and within two', async () => {
    // 4 * (ceil((1 s + 2 s) / 4) + 1) = 8 s, held as two sweeps, so each close
    // lands between 4 s and 8 s after its response, depending on where in the
    // sweep the response fell.  Bun's own 10 s is three sweeps — between 8 s
    // and 12 s — which borders that window, so one connection cannot tell the
    // two apart: four, one second apart, cover the sweep, and under 8 s the
    // earliest of them closes by about 5 s while under Bun's 10 s none closes
    // before 8 s.
    const binding = await bindHono('actor-ts.http.request-timeout.deadline = 1s');

    const closes = await Promise.all(
      [0, 1_000, 2_000, 3_000].map(
        (offsetMs) =>
          new Promise<number | null>((resolve, reject) => {
            // Staggered on purpose: the offsets are what spread the connections over the sweep.
            setTimeout(() => {
              idleCloseAfterResponse(binding, 2 * ONE_SWEEP_MS + SLACK_MS).then(resolve, reject);
            }, offsetMs);
          }),
      ),
    );

    expect(
      closes.every((close) => close !== null),
      `closed after ${JSON.stringify(closes)} ms`,
    ).toBe(true);
    const closedAfterMs = closes as number[];
    expect(Math.min(...closedAfterMs), `closed after ${JSON.stringify(closedAfterMs)} ms`).toBeLessThan(
      2 * ONE_SWEEP_MS - SLACK_MS,
    );
    expect(Math.min(...closedAfterMs), `closed after ${JSON.stringify(closedAfterMs)} ms`).toBeGreaterThan(
      ONE_SWEEP_MS - SLACK_MS,
    );
  }, 25_000);

  test('a 14 s requestTimeout() answers its 503 and a 14 s handler completes, under a 2 s configured deadline', async () => {
    // The configured deadline is 2 s, but one route holds 14 s: the default
    // has to come from the longer one, or both requests below are cut with no
    // response by about 8 s.  Before #1487 Bun's own 10 s cut them at ~12 s.
    const HANDLER_MS = 14_000;
    const routes = concat(
      path(
        'timed',
        withMiddleware(
          requestTimeout(HANDLER_MS),
          get(
            () =>
              new Promise<HttpResponse>(() => {
                /* never answers */
              }),
          ),
        ),
      ),
      path(
        'slow',
        // Deliberately slow: the handler's own duration is what is under test.
        get(() => new Promise<HttpResponse>((resolve) => setTimeout(() => resolve(complete(Status.OK, 'late')), HANDLER_MS))),
      ),
    );
    const binding = await bindHono('actor-ts.http.request-timeout.deadline = 2s', routes);

    const [timed, slow] = await Promise.all([
      exchange(binding, '/timed', HANDLER_MS + 6_000),
      exchange(binding, '/slow', HANDLER_MS + 6_000),
    ]);

    expect(timed.status, `the requestTimeout() route ended after ${Math.round(timed.afterMs)} ms`).toBe(
      Status.ServiceUnavailable,
    );
    expect(timed.afterMs).toBeGreaterThanOrEqual(HANDLER_MS - 100);
    expect(timed.afterMs).toBeLessThan(HANDLER_MS + 2_000);
    expect(slow.status, `the slow handler ended after ${Math.round(slow.afterMs)} ms`).toBe(Status.OK);
    expect(slow.afterMs).toBeGreaterThanOrEqual(HANDLER_MS - 100);
    // Unset is not "set": nothing the deployment named was installed, so the
    // report keeps saying so — and there is nothing for bind() to warn about.
    expect(binding.serverOptionsReport?.idleTimeoutMs).toBe(false);
  }, 30_000);
});

describe('Hono under Bun — a set idle-timeout below what the deadline needs is said, and does what it says', () => {
  test("idle-timeout = 5s, the configuration reference's example: bind() warns, and a 10 s handler is cut without a byte from 4 s on", async () => {
    // The warning claims a cut from 4 s on under the built-in 30 s deadline;
    // the handler shows it, cut on the sweep that completes five seconds —
    // between 4 and 8 s.
    const HANDLER_MS = 10_000;
    const { binding, warnings } = await bindHonoRecording(
      // Deliberately slow: the handler's own duration is what is under test.
      () => get(() => new Promise<HttpResponse>((resolve) => setTimeout(() => resolve(complete(Status.OK, 'late')), HANDLER_MS))),
      'actor-ts.http.server.idle-timeout = 5s',
    );

    const cut = warnings.filter((warning) => warning.includes('can be cut from'));
    expect(cut).toHaveLength(1);
    expect(cut[0]).toContain('cut from 4000 ms on');

    const answer = await exchange(binding, '/', HANDLER_MS + 4_000);
    expect(answer.status, `the handler ended after ${Math.round(answer.afterMs)} ms`).toBe('closed without a byte');
    expect(answer.afterMs).toBeGreaterThanOrEqual(ONE_SWEEP_MS - SLACK_MS);
    expect(answer.afterMs).toBeLessThan(2 * ONE_SWEEP_MS + SLACK_MS);
  }, 20_000);
});

describe("Hono under Bun — a fallback or websocket route's requestTimeout() counts like an HTTP route's", () => {
  // Bun closes a connection whose handler has written nothing for the idle
  // timeout, and a fallback or an upgrade request is such a request as much as
  // an HTTP route's.  400 s is past what 255 s covers, so the derived timeout
  // is held at the ceiling and the binding says so — which it can only do if
  // the deadline it was derived from counted that route.
  const heldAtCeiling = (warnings: readonly string[]): string[] =>
    warnings.filter((warning) => warning.includes('the most this runtime can hold'));

  test('a fallback() under requestTimeout(400_000) is reported held at the ceiling, and bind() warns naming its deadline', async () => {
    const { binding, warnings } = await bindHonoRecording(() =>
      concat(
        ok,
        withMiddleware(
          requestTimeout(400_000),
          fallback(() => complete(Status.NotFound, 'none')),
        ),
      ),
    );

    expect(binding.serverOptionsReport?.idleTimeoutHeldAtCeilingMs).toBe(255_000);
    expect(heldAtCeiling(warnings)).toHaveLength(1);
    expect(heldAtCeiling(warnings)[0]).toContain('400000 ms');
  });

  test('a websocket() route under requestTimeout(400_000) is too', async () => {
    const { binding, warnings } = await bindHonoRecording((system) => {
      const server = system.spawn(SilentServer, 'silent') as unknown as WebsocketServerRef<never, never, never>;
      return concat(ok, withMiddleware(requestTimeout(400_000), websocket('socket', server)));
    });

    expect(binding.serverOptionsReport?.idleTimeoutHeldAtCeilingMs).toBe(255_000);
    expect(heldAtCeiling(warnings)).toHaveLength(1);
    expect(heldAtCeiling(warnings)[0]).toContain('400000 ms');
  });

  test('the warning names the remedies that keep a bound, and not turning it off', async () => {
    // For the reason the refusal above offers no 0: under Bun nothing else
    // bounds a stalled body or an idle connection on this backend.  Pinned
    // whole, for the reason given there.
    const { binding, warnings } = await bindHonoRecording(() => withMiddleware(requestTimeout(400_000), ok));

    expect(heldAtCeiling(warnings)).toEqual([
      `[http] ${binding.host}:${binding.port}: actor-ts.http.server.idle-timeout is unset, so the "hono" backend derived `
        + "the idle timeout from this server's request deadline, 400000 ms — and holds it at 255000 ms, the most this "
        + 'runtime can hold, which is too short to cover it: a handler that writes nothing for about that long is cut '
        + 'with no response before its 503. Shorten the deadline, or have such a handler write sooner; or set '
        + 'actor-ts.http.server.idle-timeout (withIdleTimeoutMs in code) to choose the bound yourself.',
    ]);
    // Past the `[http] 127.0.0.1:port: ` prefix, whose address has zeros of its own.
    expect(heldAtCeiling(warnings)[0]?.slice(`[http] ${binding.host}:${binding.port}: `.length)).not.toMatch(/\b0(?:s|ms)?\b/);
  });
});
