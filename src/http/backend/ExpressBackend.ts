import type { IncomingMessage, Server } from 'node:http';
import { createServer, ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type ServerOptions as HttpsServerOptions } from 'node:https';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { pipeline, Readable } from 'node:stream';
import { match } from 'ts-pattern';
import { detectRuntime } from '../../runtime/Detect.js';
import { refuseClientCertificateDemand } from '../../runtime/http/DenoHonoRunner.js';
import { closeIdleConnectionsWhileDraining, nodeTlsServerOptions } from '../../runtime/http/NodeHonoRunner.js';
import { Lazy } from '../../util/Lazy.js';
import { requestIdHeadersOfError } from '../middleware/RequestId.js';
import { withStreamedBody } from '../StreamedRequestBody.js';
import {
  closeNodeConnectionAfterResponse,
  declaredBodyLength,
  limitedRequestBody,
  type NodeExchangeRequest,
  type NodeExchangeResponse,
  nodeRequestBodySource,
  remainderForcesClose,
  type RequestBodyProgress,
  type ContinueServer,
  deferContinueUntilBodyRead,
  sendDeferredContinue,
} from './RequestBodyStream.js';
import { HttpError, type HttpMethod, type HttpRequest, type HttpResponse } from '../Types.js';
import { ExpressBackendOptionsValidator } from './ExpressBackendOptions.js';
import type { ExpressBackendOptions, ExpressBackendOptionsType } from './ExpressBackendOptions.js';
import { DEFAULT_HTTP_MAX_BODY_BYTES } from '../Constants.js';
import {
  applyServerOptions,
  bodyCapOf,
  contentLengthExceeds,
  DEFAULT_RESPONSE_SECURITY_HEADERS,
  drainWindowOf,
  NOT_FOUND_RESPONSE,
  PAYLOAD_TOO_LARGE_RESPONSE,
  serverOptionsReportOf,
  transportFrameCapOf,
} from './HttpServerBackend.js';
import type { HttpServerBackend, RouteRegistration, ServerBinding, WebsocketRouteRegistration } from './HttpServerBackend.js';
import type { HttpServerOptionsType, HttpTlsOptionsType } from '../HttpServerOptions.js';
import { websocketPackageAdapter, type WebsocketPackageSocket } from '../websocket/SocketAdapter.js';

/** Minimal shape of the `ws` package's WebSocketServer (noServer mode). */
interface WebsocketServerLike {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, callback: (ws: WebsocketPackageSocket) => void): void;
  emit(event: 'connection', ws: WebsocketPackageSocket, req: IncomingMessage): boolean;
  readonly clients?: Iterable<{ terminate?: () => void; close?: () => void }>;
}

// `ws` is an optional peer dep — lazy-import its WebSocketServer (cached).
const wsServerConstructorLazy: Lazy<Promise<new (opts: { noServer: boolean; maxPayload?: number }) => WebsocketServerLike>> =
  Lazy.of(async () => {
    try {
      const name = 'ws';
      const mod = (await import(name)) as {
        WebSocketServer?: new (opts: { noServer: boolean; maxPayload?: number }) => WebsocketServerLike;
        default?: { WebSocketServer?: new (opts: { noServer: boolean; maxPayload?: number }) => WebsocketServerLike };
      };
      const Constructor = mod.WebSocketServer ?? mod.default?.WebSocketServer;
      if (!Constructor) throw new Error('ws: WebSocketServer not exported');
      return Constructor;
    } catch (e) {
      throw new Error(
        'websocket() routes on the Express backend require the "ws" package.  '
          + 'Install it with: bun add ws\nOriginal error: '
          + (e instanceof Error ? e.message : String(e)),
      );
    }
  });

/*
 * We deliberately keep Express imports narrow + structural — the peer dep
 * is optional, so the type aliases below describe only what we touch.
 * Callers can still hand us a real Express app via `new ExpressBackend(app)`.
 */

/** Minimal shape of the Express Request we rely on. */
type ExpressRequestLike = {
  method: string;
  url: string;
  path?: string;
  headers: Record<string, string | string[] | undefined>;
  params: Record<string, string>;
  query: Record<string, unknown>;
  /** Populated by our raw-body middleware. */
  rawBody?: Uint8Array | null;
  body?: unknown;
  /**
   * Express's IP accessor — by default the socket peer.  With
   * `app.set('trust proxy', ...)` it is whatever `proxy-addr` resolves,
   * and *which* entry that is depends entirely on the value: a subnet
   * list (or a hop count) yields the rightmost entry outside the trusted
   * set, while `true` trusts every hop and therefore yields the
   * **leftmost**, client-controlled entry.  Forwarded into
   * `HttpRequest.remoteAddress` either way, so `true` is never the right
   * setting under an `IpAllowlist` (#715).
   */
  ip?: string;
  /** Raw socket — fallback when `req.ip` isn't populated. */
  socket?: { remoteAddress?: string };
};

/** Minimal shape of the Express Response we rely on. */
interface ExpressResponseLike {
  status(code: number): ExpressResponseLike;
  setHeader(name: string, value: string): void;
  end(body?: string | Uint8Array): void;
}

type ExpressNext = (err?: unknown) => void;
type ExpressHandler = (req: ExpressRequestLike, res: ExpressResponseLike, next: ExpressNext) => void | Promise<void>;
type ExpressErrorHandler = (
  err: unknown,
  req: ExpressRequestLike,
  res: ExpressResponseLike,
  next: ExpressNext,
) => void | Promise<void>;

/** What one `read()` of a stream body's reader settles with — named off the reader, whichever lib spells it. */
type ChunkReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>['read']>>;

/**
 * The chunks of a stream body after the first, which has already been read.
 *
 * A read that rejects is the source failing: it is reported once and
 * rethrown, so `pipeline` destroys the response.  Leaving early — the
 * response destroyed because the client went away — runs `finally` with the
 * stream unfinished, and the source is cancelled there, which is what
 * releases whatever it reads from.
 */
async function* chunksAfter(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  first: Uint8Array,
  onSourceFailure: (err: unknown) => void,
): AsyncGenerator<Uint8Array> {
  let settled = false;
  try {
    yield first;
    for (;;) {
      let next: ChunkReadResult;
      try {
        next = await reader.read();
      } catch (err) {
        settled = true;
        onSourceFailure(err);
        throw err;
      }
      if (next.done) {
        settled = true;
        return;
      }
      yield next.value;
    }
  } finally {
    if (!settled)
      await reader.cancel().catch(() => {
        /* the source failed while cancelling */
      });
  }
}

/** Escape a literal string for safe embedding in a RegExp source. */
function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * `ServerResponse.assignSocket`/`detachSocket` are typed for a `net.Socket`,
 * while the `'upgrade'` event hands over the widest shape it can promise, a
 * `Duplex`.  On a real `http.Server` it is always the former — the two are
 * the same object — and this narrowing records that rather than widening the
 * fields that carry it.
 */
function asNetSocket(socket: Duplex): Socket {
  return socket as Socket;
}

/**
 * The server `listen()` binds: `node:https` under `tls`, `node:http`
 * otherwise, built with the header cap when one is set and handed the app as
 * `app.listen()` hands it.
 *
 * Everything after construction treats the two alike, and can: an
 * `https.Server` carries the same `keepAliveTimeout`, `headersTimeout`,
 * `requestTimeout` and `maxConnections`, and emits the same `'upgrade'`, so
 * the server timeouts, the header guard and the WebSocket dispatch reach a TLS
 * listener unchanged.  The header guard follows each connection into TLS at
 * `'secureConnection'` — on Node the TCP and the TLS socket are two objects,
 * and the `408` has to be written to the second — see `enforceHeaderTimeout`.
 */
function serverFor(app: ExpressAppLike, tls: HttpTlsOptionsType | undefined, headerCap: number | undefined): Server {
  const tuning = headerCap !== undefined ? { maxHeaderSize: headerCap } : {};
  if (tls === undefined) return createServer(tuning, app);
  // The TLS fields map through `nodeTlsServerOptions`, the spelling the Hono
  // runner on Node and Fastify's factory options share.  Bytes arrive as a
  // Uint8Array, which `node:tls` reads as it reads a Buffer — any
  // ArrayBufferView, on Node, Bun and Deno alike — though `@types/node` names
  // only Buffer, hence the cast.
  const options = { ...tuning, ...nodeTlsServerOptions(tls) } as HttpsServerOptions;
  return createHttpsServer(options, app);
}

/**
 * Refuse a client-certificate demand on the runtime that would accept it and
 * enforce nothing.
 *
 * Deno's `node:https` takes `requestCert` and ignores it: measured on deno
 * 2.6.8, a server built with `{ ca, requestCert: true }` answered a client that
 * presented no certificate at all, where node v26.10.0 and bun 1.4.2 refused
 * the same client during the handshake.  The rule is the one `DenoHonoRunner`
 * applies to `Deno.serve`, which has no such option, and it lives once, in
 * {@link refuseClientCertificateDemand}; this backend adds the runtime check,
 * since it runs everywhere, and its own reason.
 */
function refuseUnenforcedClientCertificate(tls: HttpTlsOptionsType): void {
  if (detectRuntime() !== 'deno') return;
  refuseClientCertificateDemand(
    tls,
    'ExpressBackend: tls.requestClientCert is not supported on Deno — its node:https accepts requestCert and '
      + 'enforces nothing (deno 2.6.8 answered a client that presented no certificate), so the demand could only '
      + 'be ignored.  Terminate TLS in front of the process, or run on Node or Bun, where it is enforced.',
  );
}

/**
 * Subset of the Express app API we touch.  Covers v4 and v5.  Paths accept
 * a RegExp as well as a string: a trailing-`*` wildcard route registers as
 * a RegExp so it works identically on Express 4 and 5 (v5's path-to-regexp
 * rejects a bare string `*`).
 *
 * The call signature is the app itself — `express()` returns
 * `function (request, response, next) { app.handle(...) }` — and it is what
 * this backend hands to `http.createServer`, or to `https.createServer` under
 * `tls`, which call it without `next`, as Express's own `app.listen()`
 * arranges: Express falls back to its final handler then.  Calling it with a `next` is how a WebSocket upgrade is
 * pushed through the middleware chain (see
 * {@link ExpressBackend.attachUpgradeDispatch}).  It is declared instead of
 * `app.handle` deliberately: `@types/express` types the app as callable but
 * does not declare `handle`, so requiring the method would reject a genuine
 * Express app at `ExpressBackendOptionsBuilder.withApp`.
 *
 * `app.listen` is not part of it: the backend builds and listens on its own
 * server, because `app.listen()` takes no server options and the header cap
 * is one (#1488) — and the certificate is another.
 */
export interface ExpressAppLike {
  (request: IncomingMessage, response: ServerResponse, next?: ExpressNext): void;
  get(path: string | RegExp, ...handlers: ExpressHandler[]): void;
  post(path: string | RegExp, ...handlers: ExpressHandler[]): void;
  put(path: string | RegExp, ...handlers: ExpressHandler[]): void;
  delete(path: string | RegExp, ...handlers: ExpressHandler[]): void;
  patch(path: string | RegExp, ...handlers: ExpressHandler[]): void;
  head(path: string | RegExp, ...handlers: ExpressHandler[]): void;
  options(path: string | RegExp, ...handlers: ExpressHandler[]): void;
  use(...middleware: Array<ExpressHandler | ExpressErrorHandler>): void;
}

/**
 * One in-flight WebSocket upgrade, parked while the Express stack runs.
 *
 * Node hands the raw socket to the `'upgrade'` listener and never to the
 * request handler, so the socket cannot travel through Express with the
 * request.  This record is how the WebSocket route handler — invoked deep
 * inside the middleware chain — finds the socket belonging to the request it
 * was called with.
 */
type PendingUpgrade = {
  /** The raw request; `ws` needs it verbatim to compute the handshake. */
  readonly request: IncomingMessage;
  readonly socket: Duplex;
  /** Bytes the client already sent after the request head. */
  readonly head: Buffer;
  /** Synthesised response the Express stack writes to; owns `socket`. */
  readonly response: ServerResponse;
  /** Set once the socket's fate is decided, so it is torn down exactly once. */
  settled: boolean;
};

/**
 * Express-backed HTTP backend — drop-in alternative to the Fastify
 * default.  Intended for teams that already have an Express-based plugin
 * ecosystem (session stores, auth, observability) they want to reuse.
 *
 * That reuse covers **WebSocket handshakes too**: an upgrade is dispatched
 * through the app itself, so everything installed with `app.use(...)` —
 * sessions, authentication, rate limiting — runs before a socket is upgraded,
 * and a middleware that answers the request cancels the handshake (#623).
 * See {@link ExpressBackend.attachUpgradeDispatch} for the mechanics.
 *
 * **TLS is terminated on the server the backend builds.**  Under
 * `HttpServerOptions.tls` that server is `https.createServer`, handed the app
 * the way Express's own HTTPS recipe hands it, so the header cap, the server
 * timeouts and the WebSocket upgrade path reach the TLS listener exactly as
 * they reach a plain one — see {@link serverFor}.  On Deno a client-certificate
 * demand is refused rather than accepted and ignored: see
 * {@link refuseUnenforcedClientCertificate}.
 *
 * **HTTP/2 is refused**, at `listen()`, rather than answered as HTTP/1.1 under
 * a setting that says h2.  Express reassigns every request and response onto
 * prototypes derived from `node:http`'s `IncomingMessage` and `ServerResponse`
 * (`app.handle` in express 5.2.1), and `node:http2`'s compatibility objects do
 * not survive it: their `url`, `method`, `headers` and `socket` are accessors on
 * prototypes of their own, and their header store is not the one `node:http`'s
 * response methods write to.  Measured with express 5.2.1 behind
 * `http2.createSecureServer({ allowHTTP1: true })`: an h2 request negotiated
 * `h2` through ALPN and was never answered on node v26.10.0 — a `TypeError` in
 * `IncomingMessage._read`, then one in finalhandler's `removeHeader` — nor on
 * bun 1.4.2, where finalhandler's `removeHeader` threw likewise, while HTTP/1.1
 * on the same port was answered on both; deno 2.6.8 does not implement
 * `http2.createSecureServer` at all.  HTTP/2 stays with the Hono and Fastify
 * backends.
 *
 * Express 4, the other half of the peer range, is not installed in this
 * repository, and neither path was run against it.  What is known about it:
 * `https.createServer(options, app)` is the HTTPS recipe its own documentation
 * gives, and its `expressInit` middleware reassigns the same two prototypes,
 * so nothing suggests HTTP/2 would fare better there.
 *
 * `express` is an optional peer dependency: install it only if you use
 * this backend.  When no app is injected, the backend imports `express`
 * dynamically and builds a fresh one.
 */
export class ExpressBackend implements HttpServerBackend {
  readonly name = 'express';
  /** Honours `RouteRegistration.streamedBody` — see {@link serveStreamed} (#1868). */
  readonly streamsRequestBodies = true;

  private app: ExpressAppLike | null;
  private server: Server | null = null;
  private readonly ownsApp: boolean;
  /** Upgrades waiting for the Express stack to reach their route. */
  private readonly pendingUpgrades = new WeakMap<object, PendingUpgrade>();
  /**
   * What `withMaxBodyBytes` said, or `undefined` — kept apart from the default
   * so `listen()` can tell an untouched backend, which yields to the server's
   * `max-content-length`, from one built with a cap of its own, which must
   * agree with it.  See {@link bodyCapOf}.
   */
  private readonly maxBodyBytes: number | undefined;
  /** The cap the body reader holds, decided at `listen()`. */
  private bodyCapBytes = DEFAULT_HTTP_MAX_BODY_BYTES;
  private readonly registered: RouteRegistration[] = [];
  private readonly wsRegistered: WebsocketRouteRegistration[] = [];
  private wss: WebsocketServerLike | null = null;
  private notFoundHandler: ((request: HttpRequest) => Promise<HttpResponse> | HttpResponse) | null = null;
  private errorHandler: ((err: unknown, request: HttpRequest) => Promise<HttpResponse> | HttpResponse) | null = null;
  private streamFailureHandler: ((err: unknown, request: HttpRequest | undefined) => void) | null = null;
  private defaultResponseHeaders: Readonly<Record<string, string>> = DEFAULT_RESPONSE_SECURITY_HEADERS;

  constructor(options: ExpressBackendOptions = {}) {
    const resolvedOptions = options as ExpressBackendOptionsType;
    new ExpressBackendOptionsValidator().validate(resolvedOptions);
    this.app = resolvedOptions.app ?? null;
    this.ownsApp = resolvedOptions.app == null;
    this.maxBodyBytes = resolvedOptions.maxBodyBytes;
  }

  /** Inject / access the underlying Express app — useful for native middleware. */
  getApp(): ExpressAppLike {
    if (!this.app)
      throw new Error('ExpressBackend: app not constructed yet — call listen() first or pass `{ app }` to the constructor.');
    return this.app;
  }

  registerRoute(route: RouteRegistration): void {
    if (this.registered.some((r) => r.method === route.method && r.pattern === route.pattern)) {
      throw new Error(`ExpressBackend: duplicate ${route.method} route for pattern "${route.pattern}".`);
    }
    this.registered.push(route);
  }

  registerWebSocket(reg: WebsocketRouteRegistration): void {
    if (this.wsRegistered.some((r) => r.pattern === reg.pattern)) {
      throw new Error(`ExpressBackend: duplicate websocket route for pattern "${reg.pattern}".`);
    }
    this.wsRegistered.push(reg);
  }

  setNotFound(handler: (request: HttpRequest) => Promise<HttpResponse> | HttpResponse): void {
    this.notFoundHandler = handler;
  }

  setErrorHandler(handler: (err: unknown, request: HttpRequest) => Promise<HttpResponse> | HttpResponse): void {
    this.errorHandler = handler;
  }

  setStreamFailureHandler(handler: (err: unknown, request: HttpRequest | undefined) => void): void {
    this.streamFailureHandler = handler;
  }

  setDefaultResponseHeaders(headers: Readonly<Record<string, string>>): void {
    this.defaultResponseHeaders = headers;
  }

  async listen(host: string, port: number, serverOptions?: Partial<HttpServerOptionsType>): Promise<ServerBinding> {
    // Every refusal comes before anything is registered on the app, so a
    // refused bind leaves it as the caller handed it over.
    //
    // TLS is terminated below, on the server this backend builds; HTTP/2 is
    // not, because Express does not survive `node:http2`'s compatibility API
    // (see the class comment for what was measured).  Answering HTTP/1.1
    // under a setting that says h2 is the outcome ruled out (#1522).
    if (serverOptions?.http2 === true) {
      throw new Error(
        'ExpressBackend serves TLS but not HTTP/2, and will not serve HTTP/1.1 under HttpServerOptions.http2.  '
          + "Express reassigns every request and response onto node:http's own prototypes, which node:http2's "
          + 'compatibility objects do not survive: with express 5.2.1 behind '
          + 'http2.createSecureServer({ allowHTTP1: true }), an h2 request was negotiated and never answered on '
          + 'node v26.10.0 and bun 1.4.2, and deno 2.6.8 does not implement http2.createSecureServer.  '
          + 'Drop http2 to serve HTTPS from Express, or use the Hono or Fastify backend for HTTP/2.',
      );
    }
    if (serverOptions?.tls !== undefined) refuseUnenforcedClientCertificate(serverOptions.tls);
    this.bodyCapBytes = bodyCapOf('ExpressBackend', this.maxBodyBytes, serverOptions?.maxContentLength);
    if (!this.app) this.app = await this.createExpressApp();
    // The body is read per route rather than by one app-wide middleware, so a
    // streamedBody() route can skip it and get the body unread (#1868): every
    // buffered route, and the not-found handler, carries rawBodyMiddleware in
    // front of its handler instead.
    // WebSocket routes go in ahead of the HTTP ones.  A wildcard GET route
    // registered first would match the upgrade request and answer it as an
    // ordinary GET, and the handshake would never reach its own route.
    if (this.wsRegistered.length > 0) await this.attachWebsocketRoutes(this.app);
    // Apply routes.  Express treats patterns like "/users/:id" natively.
    for (const route of this.registered) this.attachRoute(route);
    // 404 + error middlewares MUST come last.  With no not-found hook set the
    // framework's own 404 is written here too, rather than by Express's final
    // handler, so it carries the default headers (#1059).
    const handler = this.notFoundHandler ?? ((): HttpResponse => NOT_FOUND_RESPONSE);
    const notFound: ExpressHandler = async (req, res, next) => {
      try {
        const adapted = this.adaptRequest(req);
        const out = await handler(adapted);
        await this.writeResponse(res, out, adapted);
      } catch (err) {
        next(err);
      }
    };
    this.app.use(this.rawBodyMiddleware(), notFound);
    this.app.use(this.makeErrorMiddleware());

    // The server is built here rather than by `app.listen()`, which is
    // `http.createServer(app)` with no way to pass a server option — and
    // `maxHeaderSize`, the header cap, exists only as one (#1488), as the
    // certificate does under `tls`.  The app is handed over exactly as
    // `app.listen()` hands it, and the `'error'` that a failed bind raises
    // still rejects.
    const headerCap = serverOptions?.maxHeaderBytes;
    const server = serverFor(this.app, serverOptions?.tls, headerCap);
    this.server = server;
    deferContinueUntilBodyRead(server as unknown as ContinueServer);
    // The forced half of `unbind()` destroys these itself: on bun 1.4.2
    // `closeAllConnections()` left a connection with a request in flight
    // open, so `unbind(0)` let it finish — the very wait `0` rules out (#997).
    const connections = new Set<Socket>();
    server.on('connection', (socket: Socket) => {
      connections.add(socket);
      socket.once('close', () => connections.delete(socket));
    });
    const actualPort = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') resolve(addr.port);
        else resolve(port);
      });
    });

    // Express never touched these, so the server has carried `node:http`'s
    // own numbers since the backend existed — 5 s keep-alive, 300 s request
    // timeout.  The policy overwrites whichever of them it names, on the https
    // server exactly as on the http one, and what took goes back on the
    // binding, for `bind()` to warn from.  The body cap is this backend's own
    // reader, so a set key always holds; the header cap is read back, because
    // a runtime may accept the option and ignore it — Deno's `node:http` and
    // `node:https` shims read it back as `undefined` (deno 2.6.8).
    const serverOptionsReport = serverOptionsReportOf(applyServerOptions(server, serverOptions), serverOptions, {
      maxHeaderBytes: headerCap !== undefined && (server as { maxHeaderSize?: number }).maxHeaderSize === headerCap,
    });

    if (this.wsRegistered.length > 0 && this.server) {
      this.attachUpgradeDispatch(this.server, this.app);
    }

    return {
      host,
      port: actualPort,
      serverOptionsReport,
      unbind: async (gracePeriodMs?: number) => {
        const srv = this.server;
        if (!srv) return;
        this.server = null;
        // Force-terminate live WebSocket connections first — otherwise
        // server.close() waits on them forever (a long-lived socket never
        // drains) and shutdown hangs.
        if (this.wss?.clients) {
          for (const client of this.wss.clients) {
            try {
              client.terminate?.();
            } catch {
              /* already gone */
            }
          }
        }
        await new Promise<void>((resolve) => {
          let done = false;
          const finish = (): void => {
            if (!done) {
              done = true;
              resolve();
            }
          };
          const grace = drainWindowOf(gracePeriodMs);
          // Bound the wait — on some runtimes (Bun) close() can hang after
          // WS upgrades even once sockets are terminated.  This one-shot
          // timer is intentionally NOT unref'd: it must fire to guarantee
          // unbind resolves; it clears itself once close() or the deadline
          // wins, so it never keeps the process alive afterwards.
          const stopSweep =
            grace > 0
              ? closeIdleConnectionsWhileDraining(srv)
              : () => {
                  /* forced at once */
                };
          const hard = setTimeout(() => {
            stopSweep();
            try {
              srv.closeAllConnections?.();
            } catch {
              /* best-effort */
            }
            for (const socket of connections) socket.destroy();
            finish();
          }, grace);
          srv.close(() => {
            clearTimeout(hard);
            stopSweep();
            finish();
          });
        });
      },
    };
  }

  /**
   * Register every WebSocket route as an ordinary Express GET.
   *
   * Reaching one of these handlers *is* the guarantee #623 asked for: the
   * request only gets there after the whole middleware chain ran and let it
   * through, exactly like any other route on this app.
   */
  private async attachWebsocketRoutes(app: ExpressAppLike): Promise<void> {
    const WebsocketServerConstructor = await wsServerConstructorLazy.get();
    // Cap the transport payload so an oversized frame is rejected at the
    // protocol level instead of being buffered up to the `ws` default of
    // 100 MiB first (security audit WS-3).  The number is the widest frame any
    // registered route admits, not the framework default, so a route or a
    // HOCON setting that moves `maxFrameBytes` moves this with it (#373) —
    // one `WebSocketServer` serves every route on this app.  A server per
    // route is structurally available here, unlike on Fastify and Bun, and is
    // deliberately not built: `transportFrameCapOf` carries the reasoning.
    const wss = new WebsocketServerConstructor({ noServer: true, maxPayload: transportFrameCapOf(this.wsRegistered) });
    this.wss = wss;
    for (const registration of this.wsRegistered) {
      app.get(registration.pattern, (req, res, next) => {
        const pending = this.pendingUpgrades.get(req);
        // A plain GET to a WebSocket path is not a handshake — fall through,
        // so it lands wherever it landed before this route existed (a
        // wildcard route, or the not-found handler).
        if (!pending) {
          next();
          return;
        }
        this.completeUpgrade(pending, registration, wss, req, res).catch(() => {
          // Last-resort guard: this handler must never reject into an
          // unhandled rejection (process-fatal under Node's default, and
          // Express 4 does not await a handler's promise).  Any unexpected
          // throw closes the socket instead (security audit WS-1).
          this.releaseUpgrade(pending);
        });
      });
    }
  }

  /**
   * Push every upgrade through the Express app, the way `@fastify/websocket`
   * pushes one through `fastify.routing`.
   *
   * Node emits `'upgrade'` on the server and never routes it into the request
   * handler, so an adapter that answers the event itself — as this backend
   * used to — silently skips every `app.use(...)` the application installed:
   * sessions, authentication, rate limiting (#623).  Binding a synthesised
   * `ServerResponse` to the raw socket and calling the app restores the
   * ordinary request path.  The socket is upgraded only if the chain reached
   * the WebSocket route without answering; a middleware that writes a
   * response instead cancels the handshake and gets that response delivered.
   *
   * The `ServerResponse` also replaces the hand-rolled socket write this path
   * used before, which measurably delivered *zero bytes* under Bun 1.3.1 — a
   * rejected client saw a bare connection close instead of the guard's 401.
   * Written through a `ServerResponse` the status line arrives on both Bun
   * and Node.  Deno delivers neither, before or after this change: its
   * `'upgrade'` socket is write-only in the direction of a completed
   * handshake, so a rejected client there still just sees the connection go.
   */
  private attachUpgradeDispatch(server: Server, app: ExpressAppLike): void {
    server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      // Attach the raw-socket error guard BEFORE any other work: a peer that
      // vanishes mid-handshake (or a malformed upgrade) must never surface as
      // an unhandled 'error' event, which would crash the process (WS-1).
      socket.on('error', () => {
        /* ignore */
      });
      const response = new ServerResponse(request);
      const pending: PendingUpgrade = { request, socket, head, response, settled: false };
      this.pendingUpgrades.set(request, pending);
      // Which event marks "the app answered" differs per runtime — Node emits
      // only 'finish', Bun 'finish' then 'close', Deno 'close' with the socket
      // already destroyed — so both are wired and the teardown is idempotent.
      const release = (): void => this.releaseUpgrade(pending);
      response.on('finish', release);
      response.on('close', release);
      try {
        response.assignSocket(asNetSocket(socket));
        // Only a GET can become a WebSocket (RFC 6455 §4.1), and anything
        // else must not enter the app at all: the raw-body middleware would
        // try to drain a body from a socket the HTTP parser already let go of.
        if ((request.method ?? '').toUpperCase() !== 'GET') {
          this.answerUpgrade(pending, 405, 'Method Not Allowed');
          return;
        }
        app(request, response, () => this.answerUpgrade(pending, 404, 'Not Found'));
      } catch {
        release();
      }
    });
  }

  /**
   * Run the DSL's own upgrade guard and, if it passes, hand the socket to
   * `ws`.  Everything before this point was the application's middleware; the
   * `authorize` fold here is what `withMiddleware()` / `allowedOrigins`
   * compile down to, and it stays the last word.
   */
  private async completeUpgrade(
    pending: PendingUpgrade,
    registration: WebsocketRouteRegistration,
    wss: WebsocketServerLike,
    req: ExpressRequestLike,
    res: ExpressResponseLike,
  ): Promise<void> {
    // Express already matched the pattern and populated `req.params`, so the
    // upgrade reuses the very same adapter the HTTP path uses — including
    // `req.ip`, which honours `app.set('trust proxy', …)`.
    const adapted = this.adaptRequest(req);
    let reject: HttpResponse | null;
    try {
      reject = await registration.authorize(adapted);
    } catch {
      reject = { status: 500, body: 'Internal Server Error' };
    }
    // The peer may have gone away while `authorize` awaited.
    if (pending.settled) return;
    if (reject) {
      await this.writeResponse(res, reject);
      return;
    }
    // Hand the socket over.  The response has to let go of it first, or Node
    // keeps treating it as the body of an HTTP response.
    pending.settled = true;
    this.pendingUpgrades.delete(pending.request);
    pending.response.detachSocket(asNetSocket(pending.socket));
    wss.handleUpgrade(pending.request, pending.socket, pending.head, (ws) => {
      // Keep wss.clients populated so the unbind terminate-walk works.
      wss.emit('connection', ws, pending.request);
      registration.onConnection(
        adapted,
        websocketPackageAdapter(ws, {
          remoteAddress: adapted.remoteAddress,
          preAttachBuffer: registration.preAttachBuffer,
        }),
      );
    });
  }

  /**
   * Answer an upgrade the app itself never answered, using the bare
   * `ServerResponse` API.  Both callers can be reached before Express's own
   * `expressInit` middleware swapped the response prototype, so `res.status(…)`
   * — what {@link writeResponse} uses — is not guaranteed to exist yet.
   */
  private answerUpgrade(pending: PendingUpgrade, status: number, body: string): void {
    const { response } = pending;
    if (pending.settled || response.headersSent) {
      this.releaseUpgrade(pending);
      return;
    }
    response.statusCode = status;
    for (const [key, value] of Object.entries(this.defaultResponseHeaders)) response.setHeader(key, value);
    response.setHeader('content-type', 'text/plain; charset=utf-8');
    response.end(body);
  }

  /** Give up an upgrade that will not happen and close its socket, once. */
  private releaseUpgrade(pending: PendingUpgrade): void {
    if (pending.settled) return;
    pending.settled = true;
    this.pendingUpgrades.delete(pending.request);
    try {
      pending.response.detachSocket(asNetSocket(pending.socket));
    } catch {
      /* runtime already did */
    }
    try {
      pending.socket.destroy();
    } catch {
      /* already gone */
    }
  }

  /* ============================ internals ============================ */

  private attachRoute(route: RouteRegistration): void {
    const method = route.method.toLowerCase() as Lowercase<HttpMethod>;
    // A trailing-`*` pattern registers as a RegExp (v4/v5-safe) and the
    // captured remainder is exposed as params['*'] — the wildcard contract.
    const wildcard = route.pattern.endsWith('/*');
    const registerPath: string | RegExp = wildcard
      ? new RegExp('^' + escapeRegExp(route.pattern.slice(0, -2)) + '/(.*)$')
      : route.pattern;
    const withWildcard = (adapted: HttpRequest): HttpRequest =>
      wildcard ? { ...adapted, params: { ...adapted.params, '*': adapted.params['0'] ?? '' } } : adapted;
    const buffered: ExpressHandler = async (req, res, next) => {
      try {
        const finalRequest = withWildcard(this.adaptRequest(req));
        const out = await route.handler(finalRequest);
        await this.writeResponse(res, out, finalRequest);
      } catch (err) {
        next(err);
      }
    };
    const streamedBody = route.streamedBody;
    const handlers: ExpressHandler[] =
      streamedBody === undefined
        ? [this.rawBodyMiddleware(), buffered]
        : [(req, res, next) => this.serveStreamed(req, res, next, route, streamedBody.maxBytes, withWildcard)];
    const app = this.app!;
    match(method)
      .with('get', () => app.get(registerPath, ...handlers))
      .with('post', () => app.post(registerPath, ...handlers))
      .with('put', () => app.put(registerPath, ...handlers))
      .with('delete', () => app.delete(registerPath, ...handlers))
      .with('patch', () => app.patch(registerPath, ...handlers))
      .with('head', () => app.head(registerPath, ...handlers))
      .with('options', () => app.options(registerPath, ...handlers))
      .exhaustive();
  }

  /**
   * The handler of a `streamedBody()` route (#1868): no body middleware in
   * front of it, so the request reaches the route with its body still on the
   * socket.  A declared length over `maxBytes` is answered 413 before the
   * route runs; otherwise the route reads `req` in paused mode through the
   * limited stream, and after it answered — or threw — the connection is
   * closed lingeringly where `remainderForcesClose` says so.
   */
  private async serveStreamed(
    req: ExpressRequestLike,
    res: ExpressResponseLike,
    next: (err?: unknown) => void,
    route: RouteRegistration,
    maxBytes: number,
    withWildcard: (request: HttpRequest) => HttpRequest,
  ): Promise<void> {
    const raw = req as unknown as NodeExchangeRequest;
    const rawResponse = res as unknown as NodeExchangeResponse;
    const headers = req.headers as Record<string, string | undefined>;
    const declaredLength = declaredBodyLength(headers, false);
    if (declaredLength !== undefined && declaredLength > maxBytes) {
      const unread: RequestBodyProgress = { state: 'unread', bytesRead: 0 };
      if (remainderForcesClose(unread, declaredLength)) closeNodeConnectionAfterResponse(raw, rawResponse);
      await this.writeResponse(res, PAYLOAD_TOO_LARGE_RESPONSE);
      return;
    }
    const { body, progress } = limitedRequestBody(nodeRequestBodySource(raw), {
      maxBytes,
      declaredLength,
      onFirstPull: () => sendDeferredContinue(req),
    });
    const contentLength = headers['content-length'] === undefined ? undefined : declaredLength;
    const finalRequest = withWildcard(
      withStreamedBody(this.adaptRequest(req), {
        body,
        ...(contentLength !== undefined ? { contentLength } : {}),
      }),
    );
    const settle = (): void => {
      if (remainderForcesClose(progress, declaredLength)) closeNodeConnectionAfterResponse(raw, rawResponse);
    };
    try {
      const out = await route.handler(finalRequest);
      settle();
      await this.writeResponse(res, out, finalRequest);
    } catch (err) {
      settle();
      next(err);
    }
  }

  /**
   * Read the whole request body into a single Uint8Array on `req.rawBody`.
   * We intentionally avoid express.json/urlencoded so the DSL's own
   * content-negotiation (JSON vs. CBOR vs. text) stays in charge.
   */
  private rawBodyMiddleware(): ExpressHandler {
    const cap = this.bodyCapBytes;
    return async (req, res, next) => {
      const method = req.method.toUpperCase();
      if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
        req.rawBody = null;
        next();
        return;
      }
      // A declared length over the cap is refused before a byte is read, the
      // way Hono and Fastify already refuse it — otherwise a client
      // announcing a gigabyte still gets `cap` bytes read and buffered first.
      const declaredLength = req.headers['content-length'];
      if (contentLengthExceeds(typeof declaredLength === 'string' ? declaredLength : undefined, cap)) {
        await this.writeResponse(res, PAYLOAD_TOO_LARGE_RESPONSE);
        return;
      }
      // The body is about to be read: a deferred 100 Continue goes out now.
      sendDeferredContinue(req);
      try {
        const chunks: Buffer[] = [];
        let total = 0;
        const readable = req as unknown as NodeJS.ReadableStream;
        for await (const chunk of readable) {
          const buffer = chunk as Buffer;
          total += buffer.length;
          // The backstop for a chunked body, which declares no length.
          if (total > cap) {
            await this.writeResponse(res, PAYLOAD_TOO_LARGE_RESPONSE);
            return;
          }
          chunks.push(buffer);
        }
        const merged = Buffer.concat(chunks, total);
        req.rawBody = new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength);
        next();
      } catch (e) {
        next(e);
      }
    };
  }

  private makeErrorMiddleware(): ExpressErrorHandler {
    return async (err, req, res, _next) => {
      this.applyDefaultResponseHeaders(res);
      const adapted = this.adaptRequest(req);
      if (this.errorHandler) {
        try {
          const out = await this.errorHandler(err, adapted);
          await this.writeResponse(res, out, adapted);
          return;
        } catch (inner) {
          err = inner;
        }
      }
      if (err instanceof HttpError) {
        res.status(err.status).setHeader('content-type', 'application/json; charset=utf-8');
        if (err.headers) for (const [k, v] of Object.entries(err.headers)) res.setHeader(k, v);
        res.end(JSON.stringify({ error: err.message, ...err.extra }));
        return;
      }
      res.status(500).setHeader('content-type', 'application/json; charset=utf-8');
      for (const [k, v] of Object.entries(requestIdHeadersOfError(err))) res.setHeader(k, v);
      // No `message` field — see the note on FastifyBackend.writeError.
      res.end(JSON.stringify({ error: 'Internal Server Error' }));
    };
  }

  private adaptRequest(req: ExpressRequestLike): HttpRequest {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers[key] = value;
      else if (Array.isArray(value)) headers[key] = value.join(',');
    }
    const body = req.rawBody ?? null;
    // Express's `req.ip` is the standard accessor — also honours
    // `app.set('trust proxy', ...)` when the operator has configured
    // it.  Fall back to the raw socket peer if `req.ip` isn't set
    // (test-double / barebones Express setup).
    const remoteAddress = req.ip ?? req.socket?.remoteAddress;
    return {
      method: req.method.toUpperCase() as HttpRequest['method'],
      path: req.path ?? req.url,
      headers,
      query: this.normaliseQuery(req.query),
      params: { ...req.params },
      body,
      ...(remoteAddress ? { remoteAddress } : {}),
    };
  }

  /**
   * The request's query parameters as every backend hands them over: one value
   * as a string, a repeated parameter as the array of its values.
   *
   * Each parameter is defined on the copy rather than assigned to it.  An
   * assignment runs a parameter named `__proto__` through `Object.prototype`'s
   * setter instead of creating it, so that one never arrived as a parameter and
   * the query did not stay the record the other parameters are in; defined, it
   * is an own parameter like any other.
   */
  private normaliseQuery(raw: Record<string, unknown>): Record<string, string | string[] | undefined> {
    const out: Record<string, string | string[] | undefined> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (value === undefined || value === null) continue;
      Object.defineProperty(out, key, {
        value: typeof value === 'string' ? value : Array.isArray(value) ? value.map((x) => String(x)) : String(value),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }

  /**
   * Write the server-wide defaults first — `setHeader` replaces (and matches
   * case-insensitively), so anything set afterwards overrides them.
   */
  private applyDefaultResponseHeaders(res: ExpressResponseLike): void {
    for (const [key, value] of Object.entries(this.defaultResponseHeaders)) res.setHeader(key, value);
  }

  /**
   * Write `response`.  Settles at once for every body but a `ReadableStream`,
   * where it settles once the first chunk is on its way — and rejects if the
   * source fails before that, so the caller's `next(err)` puts the failure
   * through the error handler while a status can still be chosen.
   */
  private writeResponse(res: ExpressResponseLike, response: HttpResponse, request?: HttpRequest): Promise<void> | void {
    res.status(response.status);
    this.applyDefaultResponseHeaders(res);
    if (response.headers) for (const [key, value] of Object.entries(response.headers)) res.setHeader(key, value);
    if (response.contentType) res.setHeader('content-type', response.contentType);

    const body = response.body;
    if (body === undefined || body === null) {
      res.end();
      return;
    }
    if (typeof body === 'string') {
      if (!response.contentType && !response.headers?.['content-type']) {
        res.setHeader('content-type', 'text/plain; charset=utf-8');
      }
      res.end(body);
      return;
    }
    if (body instanceof Uint8Array) {
      if (!response.contentType) res.setHeader('content-type', 'application/octet-stream');
      res.end(body);
      return;
    }
    if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
      if (!response.contentType && !response.headers?.['content-type']) res.setHeader('content-type', 'application/octet-stream');
      return this.writeStream(res, body as ReadableStream<Uint8Array>, request);
    }
    // Plain object → JSON.
    if (!response.contentType) res.setHeader('content-type', 'application/json; charset=utf-8');
    res.end(JSON.stringify(body));
  }

  /**
   * Stream `body` into `res` so that neither end can outlive a failure of the
   * other (#979).
   *
   * This used to be `Readable.fromWeb(body).pipe(res)`, and `pipe` installs an
   * error handler on the destination only.  A source whose `pull` rejected
   * raised an unhandled `'error'` on the adapter — the process exited on
   * Node, and the request hung on Bun — and a client that went away left the
   * adapter holding its reader lock, so the source's `cancel` never ran and
   * whatever it read from (a file handle, a cursor, an upstream body) leaked
   * once per aborted download.  `pipeline` destroys every stream in the chain
   * on any error, a premature close included, and `chunksAfter` turns that
   * destruction into a `cancel` of the source.  A bare `on('error')` on the
   * adapter would have stopped the exit and left the leak.
   *
   * The first chunk is read before anything is written, because until then
   * the status is still open: a source that fails there rejects, and the
   * caller hands the failure to the error handler like any other.  After it,
   * the headers are on the wire and a `200` cannot be taken back, so the only
   * honest signal left is a truncated body — `pipeline` destroys the socket —
   * and the failure goes to {@link setStreamFailureHandler}, which
   * `HttpExtension` logs.  A client that disconnected is not a failure of the
   * source and is not reported.
   */
  private async writeStream(
    res: ExpressResponseLike,
    body: ReadableStream<Uint8Array>,
    request: HttpRequest | undefined,
  ): Promise<void> {
    const reader = body.getReader();
    const destination = res as unknown as NodeJS.WritableStream & ServerResponse;
    // A client gone before the first chunk exists must still release the source.
    const cancelOnClose = (): void => {
      reader.cancel().catch(() => {
        /* already settled */
      });
    };
    destination.once('close', cancelOnClose);
    let first: ChunkReadResult;
    try {
      first = await reader.read();
    } catch (err) {
      reader.releaseLock();
      throw err;
    } finally {
      destination.off('close', cancelOnClose);
    }
    if (first.done) {
      res.end();
      return;
    }
    const report = (err: unknown): void => {
      this.streamFailureHandler?.(err, request);
    };
    pipeline(Readable.from(chunksAfter(reader, first.value, report), { objectMode: false }), destination, () => {
      /* every failure that matters was reported from the source; the rest is a client gone */
    });
  }

  private async createExpressApp(): Promise<ExpressAppLike> {
    if (!this.ownsApp) throw new Error('ExpressBackend: app was not injected but ownsApp=false');
    try {
      const moduleName = 'express';
      const mod = (await import(moduleName)) as { default?: () => ExpressAppLike } | (() => ExpressAppLike);
      // Express v4 ships `module.exports = factory`; v5 exports `{ default: factory }`.
      const factory: () => ExpressAppLike =
        typeof mod === 'function' ? (mod as () => ExpressAppLike) : (mod as { default: () => ExpressAppLike }).default;
      return factory();
    } catch (e) {
      throw new Error(
        'ExpressBackend requires the "express" package.  Install it with: '
          + 'bun add express\nOriginal error: '
          + (e instanceof Error ? e.message : String(e)),
      );
    }
  }
}
