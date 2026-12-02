/**
 * Shared WebSocket integration suite, parameterised per HTTP backend.
 * Each backend's *.test.ts calls `runWebsocketBackendSuite(label, makeBackend)`.
 * Clients use the runtime's native `WebSocket` global (Bun provides one).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { connect } from 'node:net';
import { ActorSystem } from '../../../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../../../src/ActorSystemOptions.js';
import { LogLevel, NoopLogger } from '../../../../../src/Logger.js';
import { HttpExtensionId } from '../../../../../src/http/HttpExtension.js';
import type { HttpServerBackend, ServerBinding } from '../../../../../src/http/backend/HttpServerBackend.js';
import {
  complete,
  completeText,
  concat,
  get,
  path,
  queryParam,
  withMiddleware,
  type Middleware,
  type Route,
} from '../../../../../src/http/Route.js';
import { requestId, securityHeaders } from '../../../../../src/http/middleware/index.js';
import { Status } from '../../../../../src/http/Types.js';
import { WebsocketServerActor } from '../../../../../src/http/websocket/WebsocketServerActor.js';
import { websocket } from '../../../../../src/http/websocket/WebsocketRoute.js';
import { WebsocketRouteOptions } from '../../../../../src/http/websocket/WebsocketRouteOptions.js';
import type { WebsocketConnection } from '../../../../../src/http/websocket/WebsocketConnection.js';
import { awaitCondition, sleep } from '../../../../util/AwaitCondition.js';

type SIn = { kind: 'ping'; n: number } | { kind: 'broadcast'; text: string };
type SOut = { kind: 'pong'; n: number } | { kind: 'bcast'; text: string };

class TestServer extends WebsocketServerActor<SOut, SIn> {
  constructor(private readonly events: string[]) {
    super();
  }
  onMessage(message: SIn): void {
    if (message.kind === 'ping') this.reply({ kind: 'pong', n: message.n });
    else this.broadcast({ kind: 'bcast', text: message.text });
  }
  override onClientConnected(c: WebsocketConnection<SOut>): void {
    this.events.push(`connect:${c.id}`);
  }
  override onClientDisconnected(c: WebsocketConnection<SOut>): void {
    this.events.push(`disconnect:${c.id}`);
  }
}

/** Extra headers to put on the HTTP upgrade request. */
type UpgradeHeaders = Readonly<Record<string, string>>;

/**
 * The options-taking half of Bun's `WebSocket` constructor.  The global is
 * typed by `lib.dom` here (`tsconfig.dev.json` loads `DOM` for the whole
 * tree), and lib.dom's second parameter is the sub-protocol list — so
 * `Bun.WebSocketOptions` has to be reached through a cast rather than by
 * overload resolution.  The cast is narrow on purpose: it names the real Bun
 * signature instead of `any`, so a Bun release that changes the option shape
 * still fails the compile.
 */
const WebSocketWithOptions = WebSocket as unknown as new (url: string, options: Bun.WebSocketOptions) => WebSocket;

/**
 * Dial with optional upgrade headers.  Every other client in this suite uses
 * the bare form, which sends **no `Origin` at all** — that is exactly why the
 * origin guard had no backend-level coverage: only its fail-open branch had
 * ever run here.
 *
 * Bun's `WebSocket` honours `{ headers }` on the constructor, and **a `host`
 * entry, if supplied, replaces the computed one**; only when none is supplied
 * does the client compute `Host` for the bound address.  Measured against a
 * `node:http` upgrade capture on bun 1.4.2: `{ origin, host: 'evil.example' }`
 * reached the server as `{"host":"evil.example","origin":"http://evil.example"}`,
 * `{ origin }` alone as `{"host":"127.0.0.1:<port>", …}`.
 *
 * This replaces the opposite claim, which stood here and in a30a895a's message
 * and was the stated reason the forged-pair case was left at the unit seam: a
 * client that cannot forge `Host` cannot express it.  It can.
 *
 * The corrected sentence is **bound rather than merely rewritten**, which is
 * the whole point of the #1514 bundle — no gate reads JSDoc, so a sentence
 * with nothing under it drifts again.  Two cases below straddle it: a foreign
 * `Origin` alone is refused with 403, and the same `Origin` with a matching
 * forged `Host` opens.  If Bun ever started overriding a supplied `host`, the
 * second goes red.
 */
function dial(url: string, headers?: UpgradeHeaders): WebSocket {
  return headers === undefined ? new WebSocket(url) : new WebSocketWithOptions(url, { headers });
}

function wsOpen(url: string, timeoutMs = 3000, headers?: UpgradeHeaders): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = dial(url, headers);
    const timer = setTimeout(() => reject(new Error('timeout opening ws')), timeoutMs);
    ws.onopen = () => {
      clearTimeout(timer);
      ws.onopen = null;
      ws.onerror = null;
      resolve(ws);
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error('ws errored before open'));
    };
    ws.onclose = (e) => {
      clearTimeout(timer);
      reject(new Error(`ws closed before open (code ${e.code})`));
    };
  });
}

function nextMessage<T = unknown>(ws: WebSocket, timeoutMs = 3000): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for message')), timeoutMs);
    ws.addEventListener(
      'message',
      (e: MessageEvent) => {
        clearTimeout(timer);
        resolve(JSON.parse(String(e.data)) as T);
      },
      { once: true },
    );
  });
}

function nextClose(ws: WebSocket, timeoutMs = 3000): Promise<number> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout waiting for close')), timeoutMs);
    ws.addEventListener(
      'close',
      (e: CloseEvent) => {
        clearTimeout(timer);
        resolve(e.code);
      },
      { once: true },
    );
  });
}

/**
 * Drive the HTTP upgrade by hand over a raw TCP socket and answer with the
 * **status code the server actually sent**.
 *
 * `expectUpgradeRejected` below cannot do this, and that is the point.  It
 * resolves on `onerror`, on an `onclose` that precedes `open`, *and* on its own
 * timeout, and a `WebSocket` never exposes the handshake's status code to its
 * caller — so it answers "the socket did not open" and nothing about why.
 * Measured: pointing the two origin cases at `${base}/does-not-exist`, a path
 * with no route on it at all, left all three backend suites at 56 pass / 0
 * fail, exit 0.  The cases were green on a 404.
 *
 * The docs sentence the origin work binds — refused **with 403** before the
 * handshake, on all three backends — needs the number, and the servers do send
 * it, so the assertion can observe it.
 *
 * Every path destroys the socket, including the timeout and the error path: a
 * socket left open here keeps a handle alive for the rest of the file, which
 * is the shape that turns a suite into a hang rather than a failure.
 */
function rawUpgradeStatus(url: string, headers: UpgradeHeaders, timeoutMs = 3000): Promise<number> {
  const target = new URL(url);
  const port = Number(target.port);
  const resource = `${target.pathname}${target.search}`;
  // A well-formed 16-byte key, because a malformed one is its own 400 and
  // would read exactly like the rejection this is trying to attribute.
  const key = randomBytes(16).toString('base64');
  // Keyed by LOWERCASED name, because HTTP header names are case-insensitive
  // and a plain spread is not: `{ Host: …, ...{ host: 'evil.example' } }` keeps
  // both and sends the request with two `Host` lines, whereupon the server
  // reads the first and the caller's override silently does nothing.  Measured
  // while writing the forged-pair case below — it returned 403 (the default
  // `Host` winning) where the same headers through Bun's client open.
  const sent = new Map<string, readonly [string, string]>();
  const put = (name: string, value: string): void => {
    sent.set(name.toLowerCase(), [name, value] as const);
  };
  put('Host', `${target.hostname}:${port}`);
  put('Connection', 'Upgrade');
  put('Upgrade', 'websocket');
  put('Sec-WebSocket-Version', '13');
  put('Sec-WebSocket-Key', key);
  for (const [name, value] of Object.entries(headers)) put(name, value);

  const request =
    `GET ${resource} HTTP/1.1\r\n` + [...sent.values()].map(([name, value]) => `${name}: ${value}\r\n`).join('') + '\r\n';

  return new Promise((resolve, reject) => {
    const socket = connect(port, target.hostname);
    let received = '';
    let settled = false;
    // `destroy()` itself fires 'close', which would re-enter this — and the
    // re-entry carries the "no status line" rejection, so without the latch a
    // successful read would be followed by a spurious second settle.
    const finish = (settle: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      settle();
    };
    const timer = setTimeout(() => finish(() => reject(new Error(`timeout awaiting upgrade response from ${url}`))), timeoutMs);
    socket.on('connect', () => socket.write(request));
    socket.on('data', (chunk: Buffer) => {
      received += chunk.toString('latin1');
      const lineEnd = received.indexOf('\r\n');
      if (lineEnd < 0) return;
      const status = Number(received.slice(0, lineEnd).split(' ')[1]);
      finish(() =>
        Number.isInteger(status) ? resolve(status) : reject(new Error(`unparsable status line: ${received.slice(0, lineEnd)}`)),
      );
    });
    socket.on('error', (e: Error) => finish(() => reject(e)));
    socket.on('close', () => finish(() => reject(new Error('socket closed with no status line'))));
  });
}

/** Resolve if the upgrade is rejected (never opens); reject if it opens. */
function expectUpgradeRejected(url: string, timeoutMs = 3000, headers?: UpgradeHeaders): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = dial(url, headers);
    let opened = false;
    const timer = setTimeout(() => (opened ? reject(new Error('opened unexpectedly')) : resolve()), timeoutMs);
    ws.onopen = () => {
      opened = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      reject(new Error('upgrade should have been rejected but opened'));
    };
    ws.onerror = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.onclose = () => {
      if (!opened) {
        clearTimeout(timer);
        resolve();
      }
    };
  });
}

export function runWebsocketBackendSuite(label: string, makeBackend: () => HttpServerBackend): void {
  describe(`WebSocket integration — ${label}`, () => {
    const systems: ActorSystem[] = [];
    const bindings: ServerBinding[] = [];

    afterEach(async () => {
      while (bindings.length) {
        try {
          await bindings.shift()!.unbind();
        } catch {
          /* ignore */
        }
      }
      await Promise.all(systems.splice(0).map((s) => s.terminate().catch(() => {})));
    });

    // Bind a route tree using a server actor spawned in a fresh system.
    async function bindServer(
      events: string[],
      makeRoutes: (server: ReturnType<ActorSystem['spawn']>) => Route,
    ): Promise<{ base: string; binding: ServerBinding }> {
      const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
      const system = ActorSystem.create(`ws-${label}`, sysOptions);
      systems.push(system);
      const server = system.spawn(() => new TestServer(events), 'ws-server');
      const binding = await system
        .extension(HttpExtensionId)
        .newServerAt('127.0.0.1', 0)
        .useBackend(makeBackend())
        .bind(makeRoutes(server));
      bindings.push(binding);
      return { base: `ws://127.0.0.1:${binding.port}`, binding };
    }

    test('round-trip ping/pong', async () => {
      const { base } = await bindServer([], (s) => websocket('/ws', s));
      const ws = await wsOpen(`${base}/ws`);
      ws.send(JSON.stringify({ kind: 'ping', n: 42 }));
      expect(await nextMessage<{ kind: string; n: number }>(ws)).toEqual({ kind: 'pong', n: 42 });
      ws.close();
    });

    test('first frame sent immediately on open is not lost (race)', async () => {
      const { base } = await bindServer([], (s) => websocket('/ws', s));
      for (let i = 0; i < 10; i++) {
        const ws = new WebSocket(`${base}/ws`);
        const got = nextMessage<{ kind: string; n: number }>(ws);
        ws.onopen = () => ws.send(JSON.stringify({ kind: 'ping', n: i }));
        expect(await got).toEqual({ kind: 'pong', n: i });
        ws.close();
      }
    });

    test('broadcast reaches all connected clients', async () => {
      const { base } = await bindServer([], (s) => websocket('/ws', s));
      const wsA = await wsOpen(`${base}/ws`);
      const wsB = await wsOpen(`${base}/ws`);
      const aGot = nextMessage(wsA);
      const bGot = nextMessage(wsB);
      wsA.send(JSON.stringify({ kind: 'broadcast', text: 'hello all' }));
      expect(await aGot).toEqual({ kind: 'bcast', text: 'hello all' });
      expect(await bGot).toEqual({ kind: 'bcast', text: 'hello all' });
      wsA.close();
      wsB.close();
    });

    test('oversize inbound frame closes the connection', async () => {
      const { base } = await bindServer([], (s) => {
        const routeOptions = WebsocketRouteOptions.create().withMaxFrameBytes(64 * 1024);
        return websocket('/ws', s, routeOptions);
      });
      const ws = await wsOpen(`${base}/ws`);
      const closed = nextClose(ws);
      ws.send(JSON.stringify({ kind: 'broadcast', text: 'x'.repeat(80 * 1024) }));
      // Which layer refuses it — and therefore which close code the client
      // sees — is a property of the runtime, not of the guarantee.  Since #373
      // the transport is asked for the route's own 64 KiB rather than the 1 MiB
      // framework default, and where that is honoured the frame never reaches
      // the connection actor: Hono on Bun drops the connection and the client
      // synthesises 1006, Hono on Node gets a clean 1009 out of `ws`.  On
      // **Bun with Express or Fastify** it is not honoured — `ws` is Bun's
      // built-in shim there and ignores `maxPayload` — so the frame is
      // buffered whole and the connection actor sends the 1009 itself.  That
      // is the only runtime this suite ever executes on
      // (`package.json`: `test = bun test`), so on two of the three backends
      // the code below is the actor's, not the transport's.  Either way the
      // frame is refused before it is decoded, which is what this pins;
      // `BackendTransportFrameCap.test.ts` is where the layers are told apart.
      expect([1006, 1009]).toContain(await closed);
    });

    test('a route that raises maxFrameBytes past the framework default receives that frame (#373)', async () => {
      // The transport cap used to be the 1 MiB framework default on every
      // backend whatever the route asked for, so a frame in this band was cut
      // off by the runtime before the connection actor — which admits it —
      // ever saw it.  2 MiB is over that default and well under the route's
      // own cap, so only a transport sized from the route can deliver it.
      const { base } = await bindServer([], (s) => {
        const routeOptions = WebsocketRouteOptions.create().withMaxFrameBytes(8 * 1024 * 1024);
        return websocket('/ws', s, routeOptions);
      });
      const ws = await wsOpen(`${base}/ws`);
      const text = 'x'.repeat(2 * 1024 * 1024);
      const echoed = nextMessage<{ kind: string; text: string }>(ws, 10_000);
      ws.send(JSON.stringify({ kind: 'broadcast', text }));

      const reply = await echoed;
      expect(reply.kind).toBe('bcast');
      // Compared by length: a mismatch on two megabytes of 'x' is unreadable
      // as a diff, and the length is what the cap is about anyway.
      expect(reply.text.length).toBe(text.length);
      ws.close();
    });

    test('invalid JSON closes the connection (1003) under the default policy', async () => {
      const { base } = await bindServer([], (s) => websocket('/ws', s));
      const ws = await wsOpen(`${base}/ws`);
      const closed = nextClose(ws);
      ws.send('this is not json {');
      expect(await closed).toBe(1003);
    });

    test('client close fires onClientDisconnected on the server', async () => {
      const events: string[] = [];
      const { base } = await bindServer(events, (s) => websocket('/ws', s));
      const ws = await wsOpen(`${base}/ws`);
      ws.close();
      await awaitCondition(
        () => events.some((e) => e.startsWith('connect:')) && events.some((e) => e.startsWith('disconnect:')),
        { timeoutMs: 4_000, intervalMs: 10, label: 'the server saw both connect and disconnect' },
      );
      expect(events.some((e) => e.startsWith('connect:'))).toBe(true);
      expect(events.some((e) => e.startsWith('disconnect:'))).toBe(true);
    });

    test('a burst of open-then-close connections all disconnect (#570)', async () => {
      // The connection actor attaches its socket listeners from preStart —
      // two mailbox hops after the upgrade returns — and a client may close
      // inside that window.  An adapter that buffers messages but drops
      // close never stops the actor, never frees its maxConnections slot,
      // and reports one disconnect for the whole burst.
      //
      // The sequential test above cannot catch that: `await wsOpen(...)`
      // hands the server enough time to attach before the close arrives, so
      // it wins the race every time.  Concurrency is what widens the window.
      const events: string[] = [];
      const { base } = await bindServer(events, (s) => websocket('/ws', s));
      const burst = 20;

      await Promise.all(
        Array.from(
          { length: burst },
          () =>
            new Promise<void>((resolve) => {
              const ws = new WebSocket(`${base}/ws`);
              const done = (): void => {
                ws.onopen = null;
                ws.onerror = null;
                resolve();
              };
              ws.onopen = () => {
                ws.close();
                done();
              };
              ws.onerror = () => done();
            }),
        ),
      );
      // The bug this guards is *missing* disconnects, so wait for them: a
      // fixed second is both slower than the healthy case and, on a loaded
      // runner, not necessarily longer than the unhealthy one.
      await awaitCondition(() => events.filter((e) => e.startsWith('disconnect:')).length >= burst, {
        timeoutMs: 4_000,
        intervalMs: 10,
        label: `all ${burst} bursted connections disconnected`,
      });
      // Both counts are exact, and a poll returns on the event that reaches
      // the target — so leave a beat for a surplus to show up.
      await sleep(50);

      const connects = events.filter((e) => e.startsWith('connect:')).length;
      const disconnects = events.filter((e) => e.startsWith('disconnect:')).length;
      expect(connects).toBe(burst);
      expect(disconnects).toBe(connects);
    });

    test('unbind with open connections resolves promptly (no hang)', async () => {
      const { base, binding } = await bindServer([], (s) => websocket('/ws', s));
      await wsOpen(`${base}/ws`);
      await wsOpen(`${base}/ws`);
      // Not a wait before an assertion — the elapsed time IS the assertion:
      // the claim is that `unbind` resolves rather than hanging on the two open
      // sockets, and this delay is the losing arm of the race that proves it.
      const done = await Promise.race([
        binding.unbind(500).then(() => 'unbound'),
        sleep(4000).then(() => 'timeout'), // the elapsed time IS the assertion
      ]);
      expect(done).toBe('unbound');
    });

    test('middleware runs at upgrade: rejected without token, accepted with', async () => {
      const auth: Middleware = (req, next) =>
        queryParam(req, 'token') === 'secret' ? next() : complete(Status.Unauthorized, 'denied');
      const { base } = await bindServer([], (s) => withMiddleware(auth, websocket('/ws', s)));

      await expectUpgradeRejected(`${base}/ws`);

      const ws = await wsOpen(`${base}/ws?token=secret`);
      ws.send(JSON.stringify({ kind: 'ping', n: 1 }));
      expect(await nextMessage<{ kind: string; n: number }>(ws)).toEqual({ kind: 'pong', n: 1 });
      ws.close();
    });

    test('a response-decorating middleware above the route still lets the upgrade complete (#757)', async () => {
      // The unit test proves this at the `compile()` seam; this one proves
      // it end to end, through the backend's real upgrade path and a real
      // client, on every backend the suite parameterises — which is the
      // half a `compile()`-level assertion cannot reach, since "authorize
      // returned null" is not yet "the socket opened".
      //
      // Reverting the fix fails this on all three backends with `ws errored
      // before open`: the decorated sentinel read as a rejection, so the
      // backend answered the upgrade with an ordinary 101-status response
      // carrying no `Sec-WebSocket-Accept` instead of handing the socket
      // over, and the handshake never completed.
      const { base } = await bindServer([], (s) =>
        withMiddleware(securityHeaders(), withMiddleware(requestId(), websocket('/ws', s))),
      );

      const ws = await wsOpen(`${base}/ws`);
      ws.send(JSON.stringify({ kind: 'ping', n: 3 }));
      expect(await nextMessage<{ kind: string; n: number }>(ws)).toEqual({ kind: 'pong', n: 3 });
      ws.close();
    });

    /**
     * The origin guard is every route's default since #756, and until now no
     * test drove it through a backend at all: every origin case in the tree
     * calls `compile(route)` and invokes `endpoint.authorize(request)` by
     * hand, while every client here dials the bare native `WebSocket`, which
     * sends no `Origin`.  So only the fail-open branch of `makeOriginGuard`
     * had ever run at this level.  A backend refactor that stopped running
     * the innermost `authorize` on upgrade would silently unguard every
     * `websocket()` route in every consumer's application, with `bun test`,
     * the smoke matrix and the coverage badge all staying green — before the
     * flip that cost an opt-in feature, after it the default security
     * posture.
     *
     * It is also the evidence the flip itself cited.  "The whole in-process
     * WebSocket integration suite is green" was true and could not have
     * failed on the axis that changed, because nothing in it sent an
     * `Origin`.  Now it can.  And it binds what the pages assert — the 403
     * happens "on all three backends", which the three `*Websocket.test.ts`
     * callers of this suite are what makes true.
     */
    describe('origin guard at the upgrade seam (#756)', () => {
      test('a foreign Origin is refused with 403 before the handshake', async () => {
        const { base } = await bindServer([], (s) => websocket('/ws', s));
        // The status, not merely "it did not open": see `rawUpgradeStatus`.
        // Against `${base}/does-not-exist` this reads 404 and the case goes
        // red, which is what the `expectUpgradeRejected` form could not do.
        expect(await rawUpgradeStatus(`${base}/ws`, { origin: 'https://evil.example' })).toBe(403);
      });

      test('the opaque origin null is refused with 403', async () => {
        const { base } = await bindServer([], (s) => websocket('/ws', s));
        expect(await rawUpgradeStatus(`${base}/ws`, { origin: 'null' })).toBe(403);
      });

      test('no Origin at all opens and round-trips (non-browser client)', async () => {
        const { base } = await bindServer([], (s) => websocket('/ws', s));
        const ws = await wsOpen(`${base}/ws`);
        ws.send(JSON.stringify({ kind: 'ping', n: 11 }));
        expect(await nextMessage<{ kind: string; n: number }>(ws)).toEqual({ kind: 'pong', n: 11 });
        ws.close();
      });

      test('an Origin naming this server opens and round-trips', async () => {
        const { base, binding } = await bindServer([], (s) => websocket('/ws', s));
        // The same-origin arm compares against the `Host` the client sends for
        // the bound address, so this is the loopback origin on that same port.
        const ws = await wsOpen(`${base}/ws`, 3000, { origin: `http://127.0.0.1:${binding.port}` });
        ws.send(JSON.stringify({ kind: 'ping', n: 12 }));
        expect(await nextMessage<{ kind: string; n: number }>(ws)).toEqual({ kind: 'pong', n: 12 });
        ws.close();
      });

      test('a forged Origin+Host pair passes the same-origin arm (#1514)', async () => {
        // A **characterisation** test of a known limit, not a regression
        // guard: both halves the same-origin arm compares are client-supplied,
        // so a caller that sets them to agree defeats it.  That is the
        // DNS-rebinding shape #1514 is open about; whether to demand a
        // configured allowlist instead is the maintainer's design question,
        // not this suite's.  If that arm is later tightened this goes red **on
        // purpose** — flip it to `rawUpgradeStatus(...) === 403` and keep the
        // contrast with the case above, because the pair is what observes the
        // header rather than the verdict.
        //
        // It belongs at the backend seam, not only at `compile()`/`authorize()`
        // where it previously sat alone: the reason given for keeping it there
        // was that Bun's client could not forge `Host`.  It can (see `dial`),
        // so the real upgrade path can express the case.
        //
        // Driven through `dial` rather than `rawUpgradeStatus` deliberately —
        // the claim being bound is about **Bun's** `WebSocket`, and a raw
        // socket writing its own headers would prove nothing about it.
        const { base } = await bindServer([], (s) => websocket('/ws', s));
        const ws = await wsOpen(`${base}/ws`, 3000, {
          origin: 'http://evil.example',
          host: 'evil.example',
        });
        ws.send(JSON.stringify({ kind: 'ping', n: 14 }));
        expect(await nextMessage<{ kind: string; n: number }>(ws)).toEqual({ kind: 'pong', n: 14 });
        ws.close();
      });

      test('withRequireSameOrigin(false) admits the foreign Origin again', async () => {
        const { base } = await bindServer([], (s) => {
          const routeOptions = WebsocketRouteOptions.create().withRequireSameOrigin(false);
          return websocket('/ws', s, routeOptions);
        });
        const ws = await wsOpen(`${base}/ws`, 3000, { origin: 'https://evil.example' });
        ws.send(JSON.stringify({ kind: 'ping', n: 13 }));
        expect(await nextMessage<{ kind: string; n: number }>(ws)).toEqual({ kind: 'pong', n: 13 });
        ws.close();
      });
    });

    test('HTTP and WebSocket routes coexist in one tree', async () => {
      const { base } = await bindServer([], (s) =>
        concat(
          websocket('/ws', s),
          path(
            'health',
            get(() => completeText(Status.OK, 'ok')),
          ),
        ),
      );
      const httpBase = base.replace('ws://', 'http://');
      const response = await fetch(`${httpBase}/health`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('ok');

      const ws = await wsOpen(`${base}/ws`);
      ws.send(JSON.stringify({ kind: 'ping', n: 7 }));
      expect(await nextMessage<{ kind: string; n: number }>(ws)).toEqual({ kind: 'pong', n: 7 });
      ws.close();
    });

    describe('server heartbeat (#651)', () => {
      const HEARTBEAT_MS = 250;

      test('a peer that answers no ping is dropped, and the route admits the next client', async () => {
        const events: string[] = [];
        const { base } = await bindServer(events, (s) => {
          const routeOptions = WebsocketRouteOptions.create().withHeartbeatIntervalMs(HEARTBEAT_MS).withMaxConnections(1);
          return websocket('/ws', s, routeOptions);
        });
        const silent = await silentPeer(`${base}/ws`);
        try {
          await awaitCondition(() => events.some((e) => e.startsWith('connect:')), {
            timeoutMs: 3_000,
            label: 'the silent peer was connected',
          });
          // Dropped between one and two intervals after it went quiet; the
          // budget is generous because the server's timers run in real time.
          await awaitCondition(() => events.some((e) => e.startsWith('disconnect:')), {
            timeoutMs: 20 * HEARTBEAT_MS,
            label: 'the silent peer was dropped',
          });
          await silent.closed;
        } finally {
          silent.destroy();
        }
        // The one slot came back: a real client is admitted and served.
        const ws = await wsOpen(`${base}/ws`);
        ws.send(JSON.stringify({ kind: 'ping', n: 1 }));
        expect(await nextMessage<{ kind: string; n: number }>(ws)).toEqual({ kind: 'pong', n: 1 });
        ws.close();
      });

      test('a client that answers pings stays connected across several intervals', async () => {
        const events: string[] = [];
        const { base } = await bindServer(events, (s) => {
          const routeOptions = WebsocketRouteOptions.create().withHeartbeatIntervalMs(HEARTBEAT_MS);
          return websocket('/ws', s, routeOptions);
        });
        // The runtime's own `WebSocket` answers pings by itself and sends
        // nothing else here, so only the pong path keeps it alive.
        const ws = await wsOpen(`${base}/ws`);
        // The elapsed time IS the assertion: eight intervals with nothing but
        // pongs on the wire, where an unheard pong drops the client by the second.
        await sleep(8 * HEARTBEAT_MS);
        expect(events.filter((e) => e.startsWith('disconnect:'))).toEqual([]);
        ws.send(JSON.stringify({ kind: 'ping', n: 2 }));
        expect(await nextMessage<{ kind: string; n: number }>(ws)).toEqual({ kind: 'pong', n: 2 });
        ws.close();
      });
    });
  });
}

/**
 * A peer that completes the upgrade and then goes quiet: raw TCP, so the
 * server's pings arrive as bytes nobody answers — the half-open peer #651 is
 * about, short of pulling a cable.  `closed` settles when the server drops the
 * socket; `destroy` releases it on every path, so no handle outlives the case.
 */
function silentPeer(url: string): Promise<{ readonly closed: Promise<void>; destroy(): void }> {
  const target = new URL(url);
  const port = Number(target.port);
  const key = randomBytes(16).toString('base64');
  const request =
    `GET ${target.pathname} HTTP/1.1\r\n`
    + `Host: ${target.hostname}:${port}\r\n`
    + 'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n'
    + `Sec-WebSocket-Key: ${key}\r\n\r\n`;
  return new Promise((resolve, reject) => {
    const socket = connect(port, target.hostname);
    let upgraded = false;
    let markClosed = (): void => {
      /* replaced below */
    };
    const closed = new Promise<void>((done) => {
      markClosed = done;
    });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`timeout awaiting the upgrade from ${url}`));
    }, 3_000);
    socket.on('connect', () => socket.write(request));
    socket.on('data', (chunk: Buffer) => {
      if (upgraded) return;
      if (!chunk.toString('latin1').startsWith('HTTP/1.1 101')) {
        clearTimeout(timer);
        socket.destroy();
        reject(new Error(`upgrade refused: ${chunk.toString('latin1').split('\r\n')[0]}`));
        return;
      }
      upgraded = true;
      clearTimeout(timer);
      resolve({ closed, destroy: () => socket.destroy() });
    });
    socket.on('error', () => {
      /* observed as the close that follows */
    });
    socket.on('close', () => {
      clearTimeout(timer);
      markClosed();
      if (!upgraded) reject(new Error('socket closed before the upgrade'));
    });
  });
}
