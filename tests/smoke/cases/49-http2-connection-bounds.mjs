/**
 * Smoke case: the connection bounds of the default backend's HTTP/2
 * listener — the native backend's node listener and Fastify, over `withTls` +
 * `withHttp2` — on the runtime the user actually runs (#870, #413).
 *
 * `tests/unit/http/Http2StreamRequestTimeout.test.ts` proves the mechanism
 * under `bun test`, which is always Bun's HTTP/2 server.  This case binds the
 * same listener on whichever runtime the harness is on, so Node's own
 * `http2.createSecureServer` is held to the same rules:
 *
 *   - **request-timeout bounds an HTTP/2 stream's receive.**  A POST that
 *     announces 1000 bytes and sends 10 is answered `408` and reset at the
 *     deadline, and a request received in full is left to a handler slower
 *     than the deadline.  Measured before the stream deadline existed, the
 *     stalled stream was still open 12 s later on both runtimes.
 *   - **idle-timeout bounds a session with no stream open**, at the same
 *     value on every runtime: a session pinged every 250 ms is closed about
 *     800 ms after its response, and a handler slower than the bound is
 *     answered with no GOAWAY under it.
 *   - **Unset, the session is bounded by the framework's default** (#1757),
 *     PINGs or not, on Fastify and — under Node — on Hono, with the 72 s
 *     default shortened through an internal seam.
 *   - **idle-timeout bounds the HTTP/1.1 connections on the same port** on
 *     Bun as on Node (#1756).
 *   - **The binding report says which protocol a bound holds for.**  On Bun
 *     every bound holds for both, and nothing is said; on Node the
 *     header cap holds for HTTP/1.1 only — and bind() warns in those words.
 *     On Deno the server holds no header cap at all, so a set
 *     max-header-bytes refuses the bind, and the two timeouts are in effect.
 *
 * Skipped where the runtime cannot build `node:http2`'s `createSecureServer`,
 * which Fastify serves HTTP/2 from — deno 2.6.8 answers `ERR_NOT_IMPLEMENTED`;
 * 2.7.13 is the first that serves from one — and the skip names the runtime's
 * own answer.  Fastify on Deno is not a supported
 * pair, which is the reason it is held to what it says rather than skipped
 * once it binds (#1793).  Every binding, session and stream is released on
 * every path.
 */
import { readFile } from 'node:fs/promises';
import { connect as http2Connect } from 'node:http2';
import { connect as tlsConnect } from 'node:tls';

export const name = 'http2 connection bounds';
export const description =
  'request-timeout answers a stalled HTTP/2 stream 408 at the deadline and leaves a request received in full to its handler, and idle-timeout closes a session with no stream open at the same value on every runtime, PINGs or not, on the Fastify HTTP/2 listener — and unset, at the framework default on Fastify and on Hono under Node';

const FIXTURES = new URL('../../fixtures/tls/', import.meta.url);
/** The request deadline the listener is bound with. */
const REQUEST_TIMEOUT_MS = 1_000;
/** The latest a stalled stream may be answered — the deadline plus slack for a loaded runner. */
const CUT_WITHIN_MS = REQUEST_TIMEOUT_MS + 1_500;
/** The earliest: half the deadline, so a stream cut at once reads as wrong too. */
const CUT_NOT_BEFORE_MS = REQUEST_TIMEOUT_MS / 2;
/** A handler slower than the deadline. */
const SLOW_HANDLER_MS = REQUEST_TIMEOUT_MS + 800;
/** How long a stream is watched before it counts as never answered. */
const WATCH_MS = 4_000;
/** The idle bound the idle legs bind with. */
const IDLE_TIMEOUT_MS = 800;
/** The latest an idle session may close — the value plus slack, and short of the doubled runtime timer Bun fires. */
const IDLE_CLOSE_WITHIN_MS = IDLE_TIMEOUT_MS + 700;
/** A client that pings well inside the idle bound. */
const PING_INTERVAL_MS = 250;
/** A handler that outlasts the idle bound, and the doubled runtime timer, by a margin jitter does not close. */
const SLOW_IDLE_HANDLER_MS = 2 * IDLE_TIMEOUT_MS + 600;

/**
 * Open a stream with `headers`, let `feed` write to it, and resolve with the
 * status the server answered and how long after opening the stream closed —
 * `null` when it was still open after {@link WATCH_MS}.  The stream is
 * destroyed on every path.
 */
function watchStream(session, headers, feed) {
  return new Promise((resolve) => {
    const openedAt = performance.now();
    const stream = session.request(headers, { endStream: false });
    let status;
    stream.on('response', (response) => {
      status = Number(response[':status']);
    });
    stream.on('data', () => {
      /* drained so the stream can end */
    });
    stream.on('error', () => {
      /* a reset is an outcome, read from 'close' */
    });
    feed(stream);
    const finish = (closedAfterMs) => {
      clearTimeout(watch);
      stream.destroy();
      resolve({ status, closedAfterMs });
    };
    const watch = setTimeout(() => finish(null), WATCH_MS);
    stream.once('close', () => finish(performance.now() - openedAt));
  });
}

/** Bind Fastify over TLS + HTTP/2 under `configure`, run `leg` with a client session, and release both on every path. */
async function withListener({ system, HttpExtensionId, HttpServerOptions, routes, cert, key, ca }, configure, leg) {
  const serverOptions = configure(HttpServerOptions.create().withTls({ cert, key }).withHttp2());
  const binding = await system
    .extension(HttpExtensionId)
    .newServerAt('127.0.0.1', 0)
    .withServerOptions(serverOptions)
    .bind(routes);
  let session;
  try {
    session = http2Connect(`https://127.0.0.1:${binding.port}`, { ca, servername: 'localhost' });
    session.on('error', () => {
      /* observed through the stream outcomes */
    });
    await leg(session, binding);
  } finally {
    session?.destroy();
    await binding.unbind().catch(() => {});
  }
}

/** One request on `session`; resolves with the status and when the response ended, rejects after the watch. */
function requestOnce(session, requestPath) {
  return new Promise((resolve, reject) => {
    const stream = session.request({ ':path': requestPath });
    let status;
    const watch = setTimeout(() => {
      stream.destroy();
      reject(new Error(`no answer on ${requestPath} within ${WATCH_MS}ms`));
    }, WATCH_MS);
    stream.on('response', (response) => {
      status = Number(response[':status']);
    });
    stream.on('data', () => {
      /* drained so the stream can end */
    });
    stream.on('error', (e) => {
      clearTimeout(watch);
      reject(e);
    });
    stream.on('end', () => {
      clearTimeout(watch);
      resolve({ status, endedAt: performance.now() });
    });
    stream.end();
  });
}

/** How long after `since` the server closed `session`, or `null` while it is still open after the watch. */
function sessionClosedAfter(session, since) {
  return new Promise((resolve) => {
    if (session.closed || session.destroyed) {
      resolve(performance.now() - since);
      return;
    }
    const watch = setTimeout(() => resolve(null), WATCH_MS);
    session.once('close', () => {
      clearTimeout(watch);
      resolve(performance.now() - since);
    });
  });
}

/**
 * idle-timeout bounds a session with no stream open — the same value on every
 * runtime, PINGs or not — and never sends a GOAWAY under a request in flight.
 * Before the bound counted streams it was the runtime's own session timer:
 * Bun fired it at twice the value, a PING every 300 ms kept a Bun session open
 * indefinitely, and on both runtimes it fired under a handler still working.
 */
async function idleTimeoutLeg(context, runtime) {
  await withListener(
    context,
    (options) => options.withIdleTimeoutMs(IDLE_TIMEOUT_MS),
    async (session) => {
      const answered = await requestOnce(session, '/');
      const pinger = setInterval(() => {
        if (!session.closed && !session.destroyed)
          session.ping(() => {
            /* the answer is not the point */
          });
      }, PING_INTERVAL_MS);
      let closedAfterMs;
      try {
        closedAfterMs = await sessionClosedAfter(session, answered.endedAt);
      } finally {
        clearInterval(pinger);
      }
      if (closedAfterMs === null) {
        throw new Error(
          `an idle HTTP/2 session pinged every ${PING_INTERVAL_MS}ms was still open ${WATCH_MS}ms after its response under a ${IDLE_TIMEOUT_MS}ms idle-timeout on ${runtime}`,
        );
      }
      if (closedAfterMs > IDLE_CLOSE_WITHIN_MS || closedAfterMs < IDLE_TIMEOUT_MS / 2) {
        throw new Error(
          `an idle HTTP/2 session closed ${Math.round(closedAfterMs)}ms after its response, outside ${IDLE_TIMEOUT_MS / 2}–${IDLE_CLOSE_WITHIN_MS}ms for a ${IDLE_TIMEOUT_MS}ms idle-timeout on ${runtime}`,
        );
      }
    },
  );
  await withListener(
    context,
    (options) => options.withIdleTimeoutMs(IDLE_TIMEOUT_MS),
    async (session) => {
      let goawayAt = null;
      session.on('goaway', () => {
        goawayAt ??= performance.now();
      });
      const answered = await requestOnce(session, '/slow-get');
      if (answered.status !== 200) {
        throw new Error(`a handler that outlasted idle-timeout was answered ${answered.status} on ${runtime}`);
      }
      if (goawayAt !== null && goawayAt < answered.endedAt) {
        throw new Error(
          `a GOAWAY arrived ${Math.round(answered.endedAt - goawayAt)}ms before the response of a handler still working on ${runtime} — idle-timeout fired under a request in flight`,
        );
      }
    },
  );
}

/** The default the seam stands in for 72 s in the unset legs. */
const DEFAULT_STAND_IN_MS = 300;
/** A client that pings well inside the default. */
const DEFAULT_PING_INTERVAL_MS = 50;
/** The latest the session may close under the stand-in: the value plus slack for a loaded runner. */
const DEFAULT_CLOSE_WITHIN_MS = DEFAULT_STAND_IN_MS + 1_200;

/**
 * The internal seam that shortens the unset default for a run, reached the way
 * the TCP cases reach runtime plumbing — it is no public API, and no barrel
 * publishes it.
 */
async function loadSessionIdleSeam() {
  const fromBuild =
    globalThis.process?.env?.ACTOR_TS_SMOKE_USE_DIST === '1' || globalThis.Deno?.env?.get?.('ACTOR_TS_SMOKE_USE_DIST') === '1';
  const backendPath = fromBuild
    ? '../../../dist/http/backend/HttpServerBackend.js'
    : '../../../src/http/backend/HttpServerBackend.ts';
  const { setHttp2SessionIdleDefaultOverride } = await import(new URL(backendPath, import.meta.url).href);
  return setHttp2SessionIdleDefaultOverride;
}

/**
 * idle-timeout **unset** (#1757): a session that opens no stream and pings
 * every 50 ms is closed at the framework's default, on every pair a
 * `node:http2` server backs — Fastify on any runtime that builds one, and
 * Hono on Node.  Before the default, Fastify under Node closed it at its own
 * 72 s, Fastify under Bun never while the PINGs kept coming, and Hono under
 * Node never at all.  The default is 72 s, so the internal seam stands in a
 * short value for it; the path is the unset one, since a set idle-timeout
 * never reads the seam.  The seam is put back, and the system, binding,
 * session and pinger released, on every path.
 */
async function defaultIdleLeg({ actorTs, HttpExtensionId, HttpServerOptions, routes, cert, key, ca }, runtime) {
  const backends = runtime === 'node' ? ['fastify', 'native', 'hono'] : ['fastify', 'native'];
  const setHttp2SessionIdleDefaultOverride = await loadSessionIdleSeam();
  const { ActorSystem, ActorSystemOptions, LogLevel, NoopLogger } = actorTs;
  for (const backend of backends) {
    setHttp2SessionIdleDefaultOverride(DEFAULT_STAND_IN_MS);
    const systemOptions = ActorSystemOptions.create()
      .withLogger(new NoopLogger())
      .withLogLevel(LogLevel.Off)
      .withConfig({ 'actor-ts': { http: { backend } } });
    const system = ActorSystem.create(`smoke-http2-idle-default-${backend}`, systemOptions);
    let binding;
    let session;
    let pinger;
    try {
      const serverOptions = HttpServerOptions.create().withTls({ cert, key }).withHttp2();
      binding = await system.extension(HttpExtensionId).newServerAt('127.0.0.1', 0).withServerOptions(serverOptions).bind(routes);
      const reported = binding.serverOptionsReport?.http2SessionIdleDefaultMs;
      if (reported !== DEFAULT_STAND_IN_MS) {
        throw new Error(
          `${backend} on ${runtime} reports the HTTP/2 session default as ${reported}, not the ${DEFAULT_STAND_IN_MS}ms stand-in — the unset path was not taken`,
        );
      }
      session = http2Connect(`https://127.0.0.1:${binding.port}`, { ca, servername: 'localhost' });
      session.on('error', () => {
        /* observed as the 'close' that follows */
      });
      await new Promise((resolve, reject) => {
        session.once('connect', resolve);
        session.once('close', () => {
          reject(new Error(`the ${backend} session closed before it connected on ${runtime}`));
        });
      });
      if (session.alpnProtocol !== 'h2') {
        throw new Error(
          `${backend} negotiated ${session.alpnProtocol}, not h2, on ${runtime} — the leg proves nothing about sessions`,
        );
      }
      const since = performance.now();
      pinger = setInterval(() => {
        if (!session.closed && !session.destroyed)
          session.ping(() => {
            /* the answer is not the point */
          });
      }, DEFAULT_PING_INTERVAL_MS);
      const closedAfterMs = await sessionClosedAfter(session, since);
      if (closedAfterMs === null) {
        throw new Error(
          `an idle HTTP/2 session pinged every ${DEFAULT_PING_INTERVAL_MS}ms was still open ${WATCH_MS}ms in with idle-timeout unset, on ${backend} under ${runtime}`,
        );
      }
      if (closedAfterMs > DEFAULT_CLOSE_WITHIN_MS || closedAfterMs < DEFAULT_STAND_IN_MS / 2) {
        throw new Error(
          `an idle HTTP/2 session closed ${Math.round(closedAfterMs)}ms in, outside ${DEFAULT_STAND_IN_MS / 2}–${DEFAULT_CLOSE_WITHIN_MS}ms for a ${DEFAULT_STAND_IN_MS}ms default, on ${backend} under ${runtime}`,
        );
      }
    } finally {
      clearInterval(pinger);
      session?.destroy();
      if (binding) await binding.unbind().catch(() => {});
      await system.terminate();
      setHttp2SessionIdleDefaultOverride(null);
    }
  }
}

/**
 * The HTTP/1.1 half of idle-timeout on the same listener (#1756): a client
 * that negotiates `http/1.1` through ALPN is held to the bound too.  Bun's
 * HTTP/2 server reads no `keepAliveTimeout` for such a connection, so there
 * the framework's own timer closes it; Node reads the property itself and
 * pads it by a second.  Measured on bun 1.4.2 before the timer, the
 * connection was still open 6 s after its response under 800 ms.
 */
async function http1IdleLeg(context, runtime) {
  await withListener(
    context,
    (options) => options.withIdleTimeoutMs(IDLE_TIMEOUT_MS),
    async (_session, binding) => {
      const closedAfterMs = await http1ClosedAfterResponse(binding.port, context.ca);
      if (closedAfterMs === null) {
        throw new Error(
          `an idle HTTP/1.1 keep-alive connection on the HTTP/2 listener was still open ${HTTP1_WATCH_MS}ms after its response under a ${IDLE_TIMEOUT_MS}ms idle-timeout on ${runtime}`,
        );
      }
      if (closedAfterMs > HTTP1_IDLE_CLOSE_WITHIN_MS) {
        throw new Error(
          `an idle HTTP/1.1 keep-alive connection on the HTTP/2 listener closed ${Math.round(closedAfterMs)}ms after its response, past ${HTTP1_IDLE_CLOSE_WITHIN_MS}ms for a ${IDLE_TIMEOUT_MS}ms idle-timeout on ${runtime}`,
        );
      }
    },
  );
}

/** How long an HTTP/1.1 connection is watched after its response. */
const HTTP1_WATCH_MS = 5_000;
/** The latest it may close: the value, Node's one-second padding, and slack. */
const HTTP1_IDLE_CLOSE_WITHIN_MS = IDLE_TIMEOUT_MS + 1_000 + 1_500;

/**
 * One GET on a fresh TLS connection that negotiated `http/1.1`; resolves with
 * how long after the response the server closed it, or `null` while it is
 * open after {@link HTTP1_WATCH_MS}.  The socket and every timer are released
 * on every path.
 */
function http1ClosedAfterResponse(port, ca) {
  return new Promise((resolve, reject) => {
    let answeredAt;
    let received = '';
    let watch;
    const socket = tlsConnect({ host: '127.0.0.1', port, ca, servername: 'localhost', ALPNProtocols: ['http/1.1'] });
    const finish = (outcome, failed) => {
      clearTimeout(watch);
      socket.destroy();
      if (failed) reject(outcome);
      else resolve(outcome);
    };
    socket.on('secureConnect', () => {
      if (socket.alpnProtocol !== 'http/1.1') {
        finish(new Error(`ALPN negotiated ${socket.alpnProtocol}, not http/1.1`), true);
        return;
      }
      socket.write('GET / HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n');
    });
    socket.on('data', (chunk) => {
      received += chunk.toString('latin1');
      if (answeredAt === undefined && received.includes('\r\n\r\nok')) {
        answeredAt = performance.now();
        clearTimeout(watch);
        watch = setTimeout(() => {
          finish(null, false);
        }, HTTP1_WATCH_MS);
      }
    });
    socket.on('error', () => {
      /* observed as the close that follows */
    });
    socket.on('close', () => {
      if (answeredAt === undefined)
        finish(new Error(`the HTTP/1.1 connection closed before its response: ${JSON.stringify(received.slice(0, 120))}`), true);
      else finish(performance.now() - answeredAt, false);
    });
    watch = setTimeout(() => {
      finish(new Error(`no HTTP/1.1 response within ${HTTP1_WATCH_MS}ms`), true);
    }, HTTP1_WATCH_MS);
  });
}

async function requestTimeoutLeg(context, runtime) {
  await withListener(
    context,
    (options) => options.withRequestTimeoutMs(REQUEST_TIMEOUT_MS),
    async (session) => {
      const stalled = await watchStream(
        session,
        { ':method': 'POST', ':path': '/upload', 'content-length': '1000' },
        (stream) => {
          stream.write(Buffer.alloc(10, 0x61));
        },
      );
      if (session.alpnProtocol !== 'h2') {
        throw new Error(`the listener negotiated ${session.alpnProtocol}, not h2 — the case proves nothing about streams`);
      }
      if (stalled.closedAfterMs === null) {
        throw new Error(
          `a stalled HTTP/2 stream was still open ${WATCH_MS}ms after it opened under a ${REQUEST_TIMEOUT_MS}ms request-timeout on ${runtime}`,
        );
      }
      if (stalled.status !== 408) {
        throw new Error(`a stalled HTTP/2 stream was cut without a 408 (status ${stalled.status}) on ${runtime}`);
      }
      if (stalled.closedAfterMs > CUT_WITHIN_MS || stalled.closedAfterMs < CUT_NOT_BEFORE_MS) {
        throw new Error(
          `a stalled HTTP/2 stream was cut ${Math.round(stalled.closedAfterMs)}ms after it opened, outside ${CUT_NOT_BEFORE_MS}–${CUT_WITHIN_MS}ms for a ${REQUEST_TIMEOUT_MS}ms request-timeout on ${runtime}`,
        );
      }
      const whole = await watchStream(session, { ':method': 'POST', ':path': '/slow', 'content-length': '5' }, (stream) => {
        stream.end('hello');
      });
      if (whole.status !== 200) {
        throw new Error(
          `a request received in full was answered ${whole.status} while its handler outlasted request-timeout on ${runtime} — the deadline cut a response`,
        );
      }
    },
  );
}

/**
 * Whether this runtime can build the server Fastify serves HTTP/2 from.  Asked
 * of the runtime rather than read off its name: deno 2.6.8 answers
 * `ERR_NOT_IMPLEMENTED`, and a Deno that grows the function should run the
 * case instead of skipping it on reputation.  The probe server is closed on
 * every path.
 */
async function canServeHttp2(cert, key) {
  const { createSecureServer } = await import('node:http2');
  try {
    const server = createSecureServer({ cert, key });
    server.close();
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: `${e.code ?? ''} ${e.message}`.trim() };
  }
}

export async function run({ actorTs, runtime, loadEntry }) {
  const [cert, key, ca] = await Promise.all([
    readFile(new URL('localhost-cert.pem', FIXTURES), 'utf8'),
    readFile(new URL('localhost-key.pem', FIXTURES), 'utf8'),
    readFile(new URL('test-ca.pem', FIXTURES), 'utf8'),
  ]);
  const http2Server = await canServeHttp2(cert, key);
  if (!http2Server.ok) {
    console.log(
      `  (skipped: ${runtime} cannot build node:http2's createSecureServer, which Fastify serves HTTP/2 from — ${http2Server.reason})`,
    );
    return;
  }
  const { ActorSystem, ActorSystemOptions, LogLevel, NoopLogger } = actorTs;
  const { HttpExtensionId, HttpServerOptions, completeText, concat, get, path, post } = await loadEntry('http');
  const routes = concat(
    path(
      '',
      get(() => completeText(200, 'ok')),
    ),
    path(
      'upload',
      post(() => completeText(200, 'uploaded')),
    ),
    path(
      'slow',
      post(async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, SLOW_HANDLER_MS);
        }); // the handler's own work, which the deadline must not cut
        return completeText(200, 'slow');
      }),
    ),
    path(
      'slow-get',
      get(async () => {
        await new Promise((resolve) => {
          setTimeout(resolve, SLOW_IDLE_HANDLER_MS);
        }); // a request in flight, which idle-timeout must not interrupt
        return completeText(200, 'slow');
      }),
    ),
  );
  // Fastify, and the native backend's node listener — an
  // `http2.createSecureServer` of its own (#413) — held to the same legs.
  for (const backend of ['fastify', 'native']) {
    const systemOptions = ActorSystemOptions.create()
      .withLogger(new NoopLogger())
      .withLogLevel(LogLevel.Off)
      .withConfig({ 'actor-ts': { http: { backend } } });
    const system = ActorSystem.create(`smoke-http2-connection-bounds-${backend}`, systemOptions);
    try {
      const context = { system, HttpExtensionId, HttpServerOptions, routes, cert, key, ca };
      await requestTimeoutLeg(context, runtime);
      await idleTimeoutLeg(context, runtime);
      await http1IdleLeg(context, runtime);
    } finally {
      await system.terminate();
    }
  }
  await defaultIdleLeg({ actorTs, HttpExtensionId, HttpServerOptions, routes, cert, key, ca }, runtime);
  await reportLeg({ actorTs, HttpExtensionId, HttpServerOptions, routes, cert, key, ca }, runtime);
}

/**
 * The report leg on Deno, whose `node:http2` secure server has no
 * `maxHeaderSize` and ignores the option — a 4 KiB header was answered `200`
 * over its HTTP/1.1 fallback under a 1 KiB cap on deno 2.9.8, where Node
 * answered `431` — so a set max-header-bytes must refuse the bind, naming the
 * key, rather than bind uncapped.  Without it, idle-timeout and
 * request-timeout must read in effect with nothing warned: from deno 2.7.13,
 * the first release that builds this server at all, both hold on its HTTP/1.1
 * fallback as on Node (1.7 s idle close, `408` at 30 s), and the two legs
 * above hold them over HTTP/2.
 */
async function denoReportLeg({ actorTs, HttpExtensionId, HttpServerOptions, routes, cert, key }) {
  const { ActorSystem, ActorSystemOptions, LogLevel } = actorTs;
  const bindUnder = async (server) => {
    const { logger, warnings } = recordingLogger(LogLevel);
    const systemOptions = ActorSystemOptions.create()
      .withLogger(logger)
      .withLogLevel(LogLevel.Info)
      .withConfig({ 'actor-ts': { http: { backend: 'fastify', server } } });
    const system = ActorSystem.create('smoke-http2-report', systemOptions);
    let binding;
    try {
      const serverOptions = HttpServerOptions.create().withTls({ cert, key }).withHttp2();
      binding = await system.extension(HttpExtensionId).newServerAt('127.0.0.1', 0).withServerOptions(serverOptions).bind(routes);
      return { report: binding.serverOptionsReport, said: warnings() };
    } catch (e) {
      return { refused: e };
    } finally {
      if (binding) await binding.unbind().catch(() => {});
      await system.terminate();
    }
  };
  const capped = await bindUnder({ 'idle-timeout': '800ms', 'request-timeout': '20s', 'max-header-bytes': 1024 });
  if (!capped.refused || !capped.refused.message.includes('max-header-bytes')) {
    throw new Error(
      `the HTTP/2 listener bound under max-header-bytes on deno, whose server holds no header cap — it must refuse, naming the key${capped.refused ? `; it refused with: ${capped.refused.message}` : ''}`,
    );
  }
  const uncapped = await bindUnder({ 'idle-timeout': '800ms', 'request-timeout': '20s' });
  if (uncapped.refused)
    throw new Error(`the HTTP/2 listener did not bind on deno without max-header-bytes: ${uncapped.refused.message}`);
  const actual = {
    idleTimeoutMs: uncapped.report?.idleTimeoutMs,
    requestTimeoutMs: uncapped.report?.requestTimeoutMs,
    held: uncapped.report?.heldForOneProtocol ?? {},
  };
  const expected = { idleTimeoutMs: true, requestTimeoutMs: true, held: {} };
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`the HTTP/2 listener's report on deno is ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`);
  }
  if (uncapped.said.length !== 0)
    throw new Error(`bind() warned on deno about bounds that hold: ${JSON.stringify(uncapped.said)}`);
}

/** Collects what the system logged, children included — the shape the unit suites use for bind()'s warnings. */
function recordingLogger(LogLevel) {
  const records = [];
  const make = () => ({
    level: LogLevel.Info,
    debug: (message) => {
      records.push({ level: 'debug', message: String(message) });
    },
    info: (message) => {
      records.push({ level: 'info', message: String(message) });
    },
    warn: (message) => {
      records.push({ level: 'warn', message: String(message) });
    },
    error: (message) => {
      records.push({ level: 'error', message: String(message) });
    },
    withSource: () => make(),
    withFields: () => make(),
  });
  return { logger: make(), warnings: () => records.filter((record) => record.level === 'warn').map((record) => record.message) };
}

/**
 * What the binding report and bind()'s warning say about the HTTP/2 listener
 * on this runtime, and the runtime facts they rest on.  A connection that
 * negotiates HTTP/1.1 on Bun's HTTP/2 listener reads neither keepAliveTimeout
 * nor requestTimeout, so the framework holds both there itself (#1756); under
 * Node they hold for both.  The header cap is the other way round: Bun caps an
 * HTTP/2 stream's header list with it (a 4 KiB one is reset under 1 KiB) and
 * Node does not (the same stream reaches the handler), so under Node it holds
 * for HTTP/1.1 only.  Before the report said so, every one of these read "in
 * effect" and bind() said nothing.
 */
async function reportLeg(context, runtime) {
  if (runtime === 'deno') {
    await denoReportLeg(context);
    return;
  }
  const { actorTs, HttpExtensionId, HttpServerOptions, routes, cert, key, ca } = context;
  const { ActorSystem, ActorSystemOptions, LogLevel } = actorTs;
  const { logger, warnings } = recordingLogger(LogLevel);
  const systemOptions = ActorSystemOptions.create()
    .withLogger(logger)
    .withLogLevel(LogLevel.Info)
    .withConfig({
      'actor-ts': {
        http: {
          backend: 'fastify',
          server: { 'idle-timeout': '800ms', 'request-timeout': '20s', 'max-header-bytes': 1024 },
        },
      },
    });
  const system = ActorSystem.create('smoke-http2-report', systemOptions);
  let binding;
  let session;
  try {
    const serverOptions = HttpServerOptions.create().withTls({ cert, key }).withHttp2();
    binding = await system.extension(HttpExtensionId).newServerAt('127.0.0.1', 0).withServerOptions(serverOptions).bind(routes);
    const report = binding.serverOptionsReport;
    const held = report?.heldForOneProtocol ?? {};
    const said = warnings();
    // On Bun every bound holds for both protocols since the framework bounds
    // the HTTP/1.1 half itself (#1756), so nothing is said; on Node the
    // header cap holds for HTTP/1.1 only, which the one warning says.
    const expectedWarnings = runtime === 'bun' ? 0 : 1;
    if (said.length !== expectedWarnings) {
      throw new Error(`bind() logged ${said.length} warnings on ${runtime}, not ${expectedWarnings}: ${JSON.stringify(said)}`);
    }
    const expected =
      runtime === 'bun'
        ? { idleTimeoutMs: true, requestTimeoutMs: true, maxHeaderBytes: true, held: {} }
        : { idleTimeoutMs: true, requestTimeoutMs: true, maxHeaderBytes: false, held: { maxHeaderBytes: 'HTTP/1.1' } };
    const actual = {
      idleTimeoutMs: report?.idleTimeoutMs,
      requestTimeoutMs: report?.requestTimeoutMs,
      maxHeaderBytes: report?.maxHeaderBytes,
      held,
    };
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`the HTTP/2 listener's report on ${runtime} is ${JSON.stringify(actual)}, not ${JSON.stringify(expected)}`);
    }
    if (runtime !== 'bun' && !said[0].includes('for HTTP/1.1 only')) {
      throw new Error(`bind()'s warning on ${runtime} does not say the bound holds for HTTP/1.1 only: ${said[0]}`);
    }
    // The runtime fact the header-cap answer rests on: a 4 KiB header list
    // over HTTP/2 under the 1 KiB cap.
    session = http2Connect(`https://127.0.0.1:${binding.port}`, { ca, servername: 'localhost' });
    session.on('error', () => {
      /* observed through the stream outcome */
    });
    const oversized = await watchStream(session, { ':method': 'GET', ':path': '/', 'x-padding': 'a'.repeat(4096) }, (stream) => {
      stream.end();
    });
    const capped = oversized.status === undefined;
    if (capped !== (runtime === 'bun')) {
      throw new Error(
        `a 4 KiB HTTP/2 header list under max-header-bytes = 1024 was ${capped ? 'refused' : `answered ${oversized.status}`} on ${runtime} — the runtime no longer does what the report says it does`,
      );
    }
  } finally {
    session?.destroy();
    if (binding) await binding.unbind().catch(() => {});
    await system.terminate();
  }
}
