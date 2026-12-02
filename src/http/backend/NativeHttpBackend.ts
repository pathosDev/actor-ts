import type { IncomingMessage, Server } from 'node:http';
import { createServer, ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import { detectRuntime, type RuntimeKind } from '../../runtime/Detect.js';
import { BunHonoRunner } from '../../runtime/http/BunHonoRunner.js';
import { DenoHonoRunner, refuseClientCertificateDemand } from '../../runtime/http/DenoHonoRunner.js';
import type { FetchHandler, HonoServerHandle, HonoServerRunner } from '../../runtime/http/HonoServerRunner.js';
import { closeIdleConnectionsWhileDraining, nodeTlsServerOptions } from '../../runtime/http/NodeHonoRunner.js';
import { MAX_TIMER_DELAY_MS } from '../../util/Constants.js';
import { Lazy } from '../../util/Lazy.js';
import { DEFAULT_HTTP_MAX_BODY_BYTES, STREAMED_BODY_DRAIN_LIMIT_BYTES, STREAMED_BODY_LINGER_MS } from '../Constants.js';
import type { HttpServerOptionsType, HttpTlsOptionsType } from '../HttpServerOptions.js';
import { requestIdHeadersOfError } from '../middleware/RequestId.js';
import { withStreamedBody } from '../StreamedRequestBody.js';
import { HttpError, type HttpRequest, type HttpResponse } from '../Types.js';
import {
  bufferWebsocketEvents,
  websocketPackageAdapter,
  WebsocketReadyState,
  type WebsocketPackageSocket,
  type WebsocketSocketAdapter,
} from '../websocket/SocketAdapter.js';
import {
  applyServerOptions,
  bodyCapOf,
  contentLengthExceeds,
  DEFAULT_RESPONSE_SECURITY_HEADERS,
  drainWindowOf,
  headerCapReachesHttp2Streams,
  NOT_FOUND_RESPONSE,
  PAYLOAD_TOO_LARGE_RESPONSE,
  refuseIdleTimeoutOff,
  refuseIdleTimeoutPastCeiling,
  responseStatusOrServerError,
  serverOptionsReportOf,
  transportFrameCapOf,
  type HttpServerBackend,
  type NodeHttpServerLike,
  type RouteRegistration,
  type ServerBinding,
  type ServerListenOptions,
  type ServerOptionsReport,
  type WebsocketRouteRegistration,
} from './HttpServerBackend.js';
import {
  DEFAULT_NATIVE_HTTP_LISTENER,
  NativeHttpBackendOptionsValidator,
  type NativeHttpListener,
} from './NativeHttpBackendOptions.js';
import type { NativeHttpBackendOptions, NativeHttpBackendOptionsType } from './NativeHttpBackendOptions.js';
import { NativeRouter } from './NativeRouter.js';
import {
  closeNodeConnectionAfterResponse,
  type ContinueServer,
  declaredBodyLength,
  deferContinueUntilBodyRead,
  denoSendsItsOwnContinue,
  limitedRequestBody,
  type NodeExchangeRequest,
  type NodeExchangeResponse,
  nodeRequestBodySource,
  releasedAfterBody,
  remainderForcesClose,
  type RequestBodyProgress,
  type RequestBodySource,
  sendDeferredContinue,
  webRequestBodySource,
  type WebRequestBodySource,
} from './RequestBodyStream.js';
import { readFirstChunk, reportingSourceFailure } from './StreamBodyFailure.js';

/* ================================ the exchange ================================ */

/**
 * One request as the pipeline sees it, whichever server received it — the
 * seam between {@link NativeHttpBackend}'s one request pipeline and its
 * listeners.  Every listener builds one from what its runtime hands over and
 * turns the {@link NativeAnswer} back into what its runtime writes.
 */
type NativeExchange = {
  /** Upper-case, as received. */
  readonly method: string;
  /** The request target: the path and the query, still encoded. */
  readonly target: string;
  /** Lower-case names; a repeated header joined with `,`, as the other backends hand it over. */
  readonly headers: Readonly<Record<string, string>>;
  readonly remoteAddress?: string;
  /** Whether the request arrived over HTTP/2, where a body without `Content-Length` ends with its stream. */
  readonly http2: boolean;
  /** Aborted when the client goes away — what releases a stream body whose first chunk is still outstanding. */
  readonly signal?: AbortSignal;
  /**
   * The request body, one chunk at a time off the connection.  `streamed` says
   * which route asked: a `streamedBody()` handler's, which the Deno listener
   * settles after the response (see {@link settlingDenoBody}), or a buffered
   * read.  Called at most once per request.
   */
  body(streamed: boolean): RequestBodySource;
  /**
   * Take the body without reading it, so the listener can settle the
   * connection after a refusal — the Deno listener's need, which every other
   * listener does without.
   */
  claimBody?(): void;
  /** Send a `100 Continue` held back until the body is first read (#1868); absent where the runtime answers it itself. */
  continueBody?(): void;
};

/** A response body as the pipeline hands it to a listener. */
type NativeAnswerBody = string | Uint8Array | ReadableStream<Uint8Array> | null;

/** What the pipeline answers an exchange with. */
type NativeAnswer = {
  readonly status: number;
  readonly headers: Headers;
  readonly body: NativeAnswerBody;
  /**
   * The connection has to close after this response rather than let the
   * runtime read the rest of the request off it — `remainderForcesClose` said
   * so for a streamed body, or a buffered read was abandoned at the cap.
   */
  readonly closeConnection: boolean;
};

/** Where the pipeline stands on one exchange — shared by the route path and the error path. */
type ExchangeState = {
  readonly exchange: NativeExchange;
  readonly path: string;
  readonly query: Readonly<Record<string, string | string[] | undefined>>;
  readonly params: Readonly<Record<string, string>>;
  /** The buffered body once read, so the error path adapts the request without reading it twice. */
  body: Uint8Array | null;
  closeConnection: boolean;
};

/** A body that arrived — or was absent — without ever crossing the cap. */
type WithinCapRead = { readonly kind: 'within-cap'; readonly body: Uint8Array | null };
/** A body abandoned mid-flight because it crossed the cap. */
type OverCapRead = { readonly kind: 'over-cap' };
/** Outcome of one capped request-body read. */
type CappedBodyRead = WithinCapRead | OverCapRead;

/** What the in-process dispatch of {@link NativeHttpBackend.listenInProcess} is handed. */
export type InProcessRequest = {
  readonly method: string;
  /** Path and query, encoded, as a request line carries them. */
  readonly target: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
  readonly remoteAddress?: string;
};

/** What the in-process dispatch answers: the response as a client would have read it. */
export type InProcessResponse = {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Uint8Array;
};

/**
 * @internal — what {@link NativeHttpBackend.listenInProcess} hands back: a
 * binding without a socket, plus the door requests come in through.
 */
export interface InProcessListener extends ServerBinding {
  dispatch(request: InProcessRequest): Promise<InProcessResponse>;
}

/* ================================== helpers ================================== */

/** Split a request target into its path and its parsed query; an absolute-form target keeps only its path. */
function splitTarget(target: string): { readonly path: string; readonly query: Record<string, string | string[] | undefined> } {
  let relative = target;
  if (!relative.startsWith('/')) {
    const schemeEnd = relative.indexOf('://');
    if (schemeEnd !== -1) {
      const pathStart = relative.slice(schemeEnd + 3).search(/[/?]/);
      relative = pathStart === -1 ? '/' : relative.slice(schemeEnd + 3 + pathStart);
    }
  }
  const queryStart = relative.indexOf('?');
  const path = queryStart === -1 ? relative : relative.slice(0, queryStart);
  return { path: path === '' ? '/' : path, query: queryOf(queryStart === -1 ? '' : relative.slice(queryStart + 1)) };
}

/**
 * The query parameters as every backend hands them over: one value as a
 * string, a repeated parameter as the array of its values.  Each one is
 * defined rather than assigned, so a parameter named `__proto__` is an own
 * parameter like any other instead of a prototype write.
 */
function queryOf(raw: string): Record<string, string | string[] | undefined> {
  const query: Record<string, string | string[] | undefined> = {};
  if (raw === '') return query;
  const values = new Map<string, string[]>();
  for (const [key, value] of new URLSearchParams(raw)) {
    const list = values.get(key);
    if (list === undefined) values.set(key, [value]);
    else list.push(value);
  }
  for (const [key, list] of values) {
    Object.defineProperty(query, key, {
      value: list.length === 1 ? list[0] : list,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return query;
}

/** A Web `Headers` as the lower-case record a request carries. */
function headersOfFetch(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

/** `node:http`'s header object as the record a request carries — HTTP/2 pseudo-headers left out, repeats joined with `,`. */
function headersOfNode(headers: Readonly<Record<string, string | string[] | undefined>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (key.startsWith(':')) continue;
    if (typeof value === 'string') out[key] = value;
    else if (Array.isArray(value)) out[key] = value.join(',');
  }
  return out;
}

/** The request target of an absolute URL — what `Bun.serve` and `Deno.serve` hand over in `request.url`. */
function targetOfUrl(url: string): string {
  const schemeEnd = url.indexOf('://');
  if (schemeEnd === -1) return url;
  const pathStart = url.slice(schemeEnd + 3).search(/[/?]/);
  if (pathStart === -1) return '/';
  const target = url.slice(schemeEnd + 3 + pathStart);
  return target.startsWith('?') ? `/${target}` : target;
}

/**
 * The Web-Fetch body stream of a request, or `null` when there is none to
 * read.  `bodyUsed` and `locked` are probed so a body something else took is
 * read as ended rather than thrown on.
 */
function bodyStreamOf(request: Request): ReadableStream<Uint8Array> | null {
  if (request.bodyUsed) return null;
  const body = request.body;
  if (body === null || body.locked) return null;
  return body;
}

/** Whether a fetch request asks to become a WebSocket (RFC 6455 §4.1): a GET carrying `Upgrade: websocket`. */
function asksForWebsocket(method: string, headers: Readonly<Record<string, string>>): boolean {
  return method === 'GET' && (headers['upgrade'] ?? '').toLowerCase() === 'websocket';
}

/** Join the chunks a capped read collected into one contiguous body. */
function concatenateChunks(chunks: ReadonlyArray<Uint8Array>, totalBytes: number): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/** A body source over bytes already in memory — the in-process dispatch's. */
function memoryBodySource(body: Uint8Array | undefined): RequestBodySource {
  let pending: Uint8Array | null = body !== undefined && body.byteLength > 0 ? body : null;
  return {
    read: async () => {
      const chunk = pending;
      pending = null;
      return chunk;
    },
    stop: () => {
      pending = null;
    },
  };
}

/** Read a whole stream into one byte array — the in-process dispatch's response body. */
async function bytesOf(body: NativeAnswerBody): Promise<Uint8Array> {
  if (body === null) return new Uint8Array(0);
  if (typeof body === 'string') return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  return concatenateChunks(chunks, total);
}

/** `ws` is an optional peer dependency — lazy-imported, once, by the `node` listener's WebSocket routes. */
interface WebsocketServerLike {
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, callback: (ws: WebsocketPackageSocket) => void): void;
  emit(event: 'connection', ws: WebsocketPackageSocket, request: IncomingMessage): boolean;
  readonly clients?: Iterable<{ terminate?: () => void }>;
}
type WebsocketServerConstructor = new (options: { noServer: boolean; maxPayload?: number }) => WebsocketServerLike;

const websocketServerConstructorLazy: Lazy<Promise<WebsocketServerConstructor>> = Lazy.of(async () => {
  try {
    const name = 'ws';
    const module = (await import(name)) as {
      WebSocketServer?: WebsocketServerConstructor;
      default?: { WebSocketServer?: WebsocketServerConstructor };
    };
    const Constructor = module.WebSocketServer ?? module.default?.WebSocketServer;
    if (!Constructor) throw new Error('ws: WebSocketServer not exported');
    return Constructor;
  } catch (e) {
    throw new Error(
      'websocket() routes on the native backend\'s node listener require the "ws" package.  '
        + 'Install it with: bun add ws\nOriginal error: '
        + (e instanceof Error ? e.message : String(e)),
    );
  }
});

/** The slice of Bun's `ServerWebSocket` the native backend drives. */
type BunServerWebsocket = {
  send(data: string | Uint8Array): unknown;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  ping?(): unknown;
  getBufferedAmount?(): number;
  readonly readyState: number;
  readonly data: BunWebsocketConnection;
};

/** What a Bun upgrade carries as `ws.data`: the connection's own handlers. */
type BunWebsocketConnection = {
  open(socket: BunServerWebsocket): void;
  message(data: string | Uint8Array | ArrayBuffer): void;
  close(code: number | undefined, reason: string | undefined): void;
  pong(): void;
};

/** The slice of the `server` argument `Bun.serve` hands its fetch handler. */
type BunServerLike = {
  upgrade(request: Request, options: { data: BunWebsocketConnection }): boolean;
  requestIP?(request: Request): { address?: string } | null;
};

/** The slice of `Deno.serve`'s handler info. */
type DenoServeInfo = { readonly remoteAddr?: { readonly hostname?: string } };

/** The slice of the `Deno` global the WebSocket upgrade needs. */
type DenoUpgradeGlobal = {
  upgradeWebSocket(request: Request): { socket: WebSocket; response: Response };
};

/** A `node:http` / `node:http2` compatibility request as the `node` listener reads it. */
type NodeRequest = NodeExchangeRequest & {
  readonly method?: string;
  readonly url?: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly socket?: NodeExchangeRequest['socket'] & { readonly remoteAddress?: string };
};

/** A `node:http` / `node:http2` compatibility response as the `node` listener writes it. */
type NodeResponse = NodeExchangeResponse & {
  statusCode: number;
  readonly writableFinished?: boolean;
  readonly destroyed?: boolean;
  setHeader(name: string, value: string | string[]): unknown;
  write(chunk: Uint8Array): boolean;
  end(chunk?: string | Uint8Array): unknown;
  destroy(error?: Error): unknown;
  once(event: 'finish' | 'close' | 'drain', listener: () => void): unknown;
  off(event: 'close' | 'drain', listener: () => void): unknown;
};

/**
 * Which listener `choice` means here: `node:http` when asked for, and on Node,
 * where it is the runtime's own; `Bun.serve` or `Deno.serve` otherwise.
 */
function listenerKindOf(choice: NativeHttpListener, runtime: RuntimeKind): 'bun' | 'deno' | 'node' {
  if (choice === 'node' || runtime === 'node') return 'node';
  return runtime;
}

/**
 * The server the `node` listener binds: `node:http` in the clear,
 * `node:https` under `tls`, `node:http2.createSecureServer({ allowHTTP1 })`
 * under `tls` + `http2` — the one shape that negotiates `h2` through ALPN and
 * keeps HTTP/1.1 on the same port, as the Hono runner on Node builds it.  The
 * header cap goes in at construction, the only moment it can (#1488).
 */
async function nodeServerFor(
  tls: HttpTlsOptionsType | undefined,
  http2: boolean,
  headerCap: number | undefined,
  listener: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<Server> {
  const tuning = headerCap !== undefined ? { maxHeaderSize: headerCap } : {};
  if (tls === undefined) return createServer(tuning, listener);
  const secure = { ...tuning, ...nodeTlsServerOptions(tls) };
  if (http2) {
    const module = await import('node:http2');
    if (typeof module.createSecureServer !== 'function') {
      throw new Error(
        "NativeHttpBackend: HttpServerOptions.http2 needs node:http2.createSecureServer, which this runtime's node "
          + 'listener does not implement.  Use the runtime listener, or leave http2 off.',
      );
    }
    return module.createSecureServer({ ...secure, allowHTTP1: true } as object, listener as never) as unknown as Server;
  }
  const { createServer: createHttpsServer } = await import('node:https');
  return createHttpsServer(secure as object, listener) as unknown as Server;
}

/* =================================== backend =================================== */

/**
 * The built-in HTTP backend (#413): the routing DSL served on the runtime's own
 * HTTP server, with no npm package underneath — the framework's default.
 *
 * **One request pipeline, two listeners.**  Routing, the body cap, streamed
 * request bodies, `100 Continue`, the default response headers, the error
 * mapping and stream response bodies are written once, over a
 * {@link NativeExchange}, and reuse the shared pieces the other backends hold
 * to the same contract (`RequestBodyStream`, `StreamBodyFailure`,
 * `HttpServerBackend`).  The listener only translates:
 *
 * - **`node`** (the default) — `node:http` / `node:https` / `node:http2` on
 *   every runtime.  The server is the backend's, so `applyServerOptions`
 *   installs the header deadline, the request timeout, keep-alive, the
 *   connection cap and the HTTP/2 bounds on it exactly as on the Fastify and
 *   Express backends — the same server the Fastify default listened on, so
 *   making this backend the default takes no bound away (#413).
 * - **`runtime`** — `Bun.serve` on Bun and `Deno.serve` on Deno, through the
 *   same runners the Hono backend serves on, so the idle-timeout derivation
 *   (#1487), the body-size raise (#1868), the TLS mapping and the
 *   listener-shape rules (#1486) are the ones that backend already holds.  On
 *   Node it is `node:http`, the runtime's own, and the same as `node`.
 *
 * **What each listener holds is reported, never assumed.**  `Bun.serve` and
 * `Deno.serve` expose no header deadline, request timeout or connection cap,
 * so on the `runtime` listener the binding reports those not in effect and
 * `bind()` warns, as for the Hono backend there — which is why it is opt-in.
 * Refusals are the shared ones: an idle timeout past `Bun.serve`'s ceiling or
 * `0` under it, a client-certificate demand on Deno.
 */
export class NativeHttpBackend implements HttpServerBackend {
  readonly name = 'native';
  /** Honours `RouteRegistration.streamedBody` on every listener (#1868). */
  readonly streamsRequestBodies = true;

  private readonly routes = new NativeRouter<RouteRegistration>();
  private readonly websocketRoutes = new NativeRouter<WebsocketRouteRegistration>();
  private readonly registeredRoutes: RouteRegistration[] = [];
  private readonly registeredWebsockets: WebsocketRouteRegistration[] = [];
  private notFoundHandler: (request: HttpRequest) => Promise<HttpResponse> | HttpResponse = () => NOT_FOUND_RESPONSE;
  private errorHandler: ((err: unknown, request: HttpRequest) => Promise<HttpResponse> | HttpResponse) | null = null;
  private streamFailureHandler: ((err: unknown, request: HttpRequest | undefined) => void) | null = null;
  private defaultResponseHeaders: Readonly<Record<string, string>> = DEFAULT_RESPONSE_SECURITY_HEADERS;
  /** What `withMaxBodyBytes` said, kept apart from the default — see `bodyCapOf`. */
  private readonly maxBodyBytes: number | undefined;
  private readonly listenerChoice: NativeHttpListener;
  /** The cap every buffered read holds, decided at `listen()`. */
  private bodyCapBytes = DEFAULT_HTTP_MAX_BODY_BYTES;
  private listening = false;
  /** The `ws` server of the `node` listener's WebSocket routes, once built — kept for the transport-cap readback a test does. */
  private websocketServer: WebsocketServerLike | null = null;

  constructor(options: NativeHttpBackendOptions = {}) {
    const resolvedOptions = options as Partial<NativeHttpBackendOptionsType>;
    new NativeHttpBackendOptionsValidator().validate(resolvedOptions);
    this.maxBodyBytes = resolvedOptions.maxBodyBytes;
    this.listenerChoice = resolvedOptions.listener ?? DEFAULT_NATIVE_HTTP_LISTENER;
  }

  registerRoute(route: RouteRegistration): void {
    if (!this.routes.add(route.method, route.pattern, route)) {
      throw new Error(`NativeHttpBackend: duplicate ${route.method} route for pattern "${route.pattern}".`);
    }
    this.registeredRoutes.push(route);
  }

  registerWebSocket(registration: WebsocketRouteRegistration): void {
    if (!this.websocketRoutes.add('GET', registration.pattern, registration)) {
      throw new Error(`NativeHttpBackend: duplicate websocket route for pattern "${registration.pattern}".`);
    }
    this.registeredWebsockets.push(registration);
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

  async listen(host: string, port: number, serverOptions?: ServerListenOptions): Promise<ServerBinding> {
    this.claimListen();
    this.bodyCapBytes = bodyCapOf('NativeHttpBackend', this.maxBodyBytes, serverOptions?.maxContentLength);
    const kind = listenerKindOf(this.listenerChoice, detectRuntime());
    if (kind === 'node') return this.listenOnNode(host, port, serverOptions);
    return this.listenOnRuntime(kind, host, port, serverOptions);
  }

  /**
   * @internal — `RouteTestKit`'s `listen()` (#668): everything {@link listen}
   * puts in place, and then no socket.  A request reaches the same pipeline a
   * bound server runs — router, body cap, response writer, error mapping — so
   * a test drives what a client would get.  A WebSocket route runs only its
   * `authorize` and answers `101` when it lets the upgrade through: nothing
   * in-process can carry the frames after that.
   */
  async listenInProcess(host: string, port: number, serverOptions?: Partial<HttpServerOptionsType>): Promise<InProcessListener> {
    this.claimListen();
    this.bodyCapBytes = bodyCapOf('NativeHttpBackend', this.maxBodyBytes, serverOptions?.maxContentLength);
    return {
      host,
      port,
      dispatch: (request) => this.dispatchInProcess(request),
      unbind: async () => {
        /* no socket to close */
      },
    };
  }

  /* ============================ the pipeline ============================ */

  /** A backend binds once: its route table is the one the first `listen()` served. */
  private claimListen(): void {
    if (this.listening) throw new Error('NativeHttpBackend: listen() was already called on this backend — build one per server.');
    this.listening = true;
  }

  /** Answer one exchange: the route it matches, or the not-found handler, through the error mapping. */
  private async answer(exchange: NativeExchange): Promise<NativeAnswer> {
    const { path, query } = splitTarget(exchange.target);
    const found =
      this.routes.match(exchange.method, path)
      // Fastify and Express answer HEAD from a GET route; with no HEAD route
      // of its own this does too, and the listener strips the body.
      ?? (exchange.method === 'HEAD' ? this.routes.match('GET', path) : undefined);
    const state: ExchangeState = { exchange, path, query, params: found?.params ?? {}, body: null, closeConnection: false };
    try {
      const route = found?.value;
      if (route?.streamedBody !== undefined) return await this.serveStreamed(state, route, route.streamedBody.maxBytes);
      return await this.serveBuffered(state, route?.handler ?? this.notFoundHandler);
    } catch (err) {
      return this.answerError(err, state);
    }
  }

  /**
   * A buffered route, or the not-found handler: the body read whole under the
   * cap, then the handler.  A declared `Content-Length` over the cap is refused
   * before a byte is read; a body that announced nothing is counted as it
   * arrives and abandoned at the cap (#357).
   */
  private async serveBuffered(
    state: ExchangeState,
    handler: (request: HttpRequest) => Promise<HttpResponse> | HttpResponse,
  ): Promise<NativeAnswer> {
    const { exchange } = state;
    const declared = exchange.headers['content-length'];
    if (contentLengthExceeds(declared, this.bodyCapBytes)) {
      const unread: RequestBodyProgress = { state: 'unread', bytesRead: 0 };
      state.closeConnection = remainderForcesClose(unread, declaredBodyLength(exchange.headers, exchange.http2));
      exchange.claimBody?.();
      return this.render(PAYLOAD_TOO_LARGE_RESPONSE, state);
    }
    const read = await this.readBodyWithinCap(state);
    if (read.kind === 'over-cap') {
      state.closeConnection = true;
      return this.render(PAYLOAD_TOO_LARGE_RESPONSE, state);
    }
    state.body = read.body;
    const request = this.requestOf(state);
    return this.render(await handler(request), state, request);
  }

  /**
   * Read the request body chunk by chunk, giving up the moment it crosses the
   * cap — the bytes past it are never received, let alone allocated.  A GET,
   * HEAD or OPTIONS is not read at all, as on every other backend.
   */
  private async readBodyWithinCap(state: ExchangeState): Promise<CappedBodyRead> {
    const { exchange } = state;
    if (exchange.method === 'GET' || exchange.method === 'HEAD' || exchange.method === 'OPTIONS')
      return { kind: 'within-cap', body: null };
    // The body is about to be read: a deferred 100 Continue goes out now (#1868).
    exchange.continueBody?.();
    const source = exchange.body(false);
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      for (;;) {
        const chunk = await source.read();
        if (chunk === null) break;
        totalBytes += chunk.byteLength;
        if (totalBytes > this.bodyCapBytes) {
          source.stop();
          return { kind: 'over-cap' };
        }
        if (chunk.byteLength > 0) chunks.push(chunk);
      }
    } catch (err) {
      // The client went away mid-body: nothing is left to read on this connection.
      state.closeConnection = true;
      source.stop();
      throw err;
    }
    return { kind: 'within-cap', body: totalBytes > 0 ? concatenateChunks(chunks, totalBytes) : null };
  }

  /**
   * A `streamedBody()` route (#1868): the handler runs before a byte of the
   * body is read and gets it as a pull-driven stream held to `maxBytes`.  A
   * declared length over it is answered 413 before the handler runs; after the
   * response — or the throw — the connection closes rather than read an unread
   * remainder it cannot bound, where `remainderForcesClose` says so.
   */
  private async serveStreamed(state: ExchangeState, route: RouteRegistration, maxBytes: number): Promise<NativeAnswer> {
    const { exchange } = state;
    const declaredLength = declaredBodyLength(exchange.headers, exchange.http2);
    if (declaredLength !== undefined && declaredLength > maxBytes) {
      const unread: RequestBodyProgress = { state: 'unread', bytesRead: 0 };
      state.closeConnection = remainderForcesClose(unread, declaredLength);
      exchange.claimBody?.();
      return this.render(PAYLOAD_TOO_LARGE_RESPONSE, state);
    }
    const { body, progress } = limitedRequestBody(exchange.body(true), {
      maxBytes,
      declaredLength,
      ...(exchange.continueBody !== undefined ? { onFirstPull: exchange.continueBody } : {}),
    });
    const contentLength = exchange.headers['content-length'] === undefined ? undefined : declaredLength;
    const request = withStreamedBody(this.requestOf(state), { body, ...(contentLength !== undefined ? { contentLength } : {}) });
    try {
      const out = await route.handler(request);
      state.closeConnection = remainderForcesClose(progress, declaredLength);
      return await this.render(out, state, request);
    } catch (err) {
      // The error path answers this one; it closes too if the body says so.
      state.closeConnection = remainderForcesClose(progress, declaredLength);
      throw err;
    }
  }

  /** The user's error handler, else the default mapping — the body already read, never read again. */
  private async answerError(err: unknown, state: ExchangeState): Promise<NativeAnswer> {
    const request = this.requestOf(state);
    if (this.errorHandler) {
      try {
        // Awaited inside the `try`: a stream body the error handler returns
        // can fail before its first byte too, and the default mapping answers then.
        return await this.render(await this.errorHandler(err, request), state, request);
      } catch (inner) {
        err = inner;
      }
    }
    const headers = new Headers();
    for (const [key, value] of Object.entries(this.defaultResponseHeaders)) headers.set(key, value);
    headers.set('content-type', 'application/json; charset=utf-8');
    if (err instanceof HttpError) {
      if (err.headers) for (const [key, value] of Object.entries(err.headers)) headers.set(key, value);
      return this.answerOf(
        state,
        responseStatusOrServerError(err.status),
        headers,
        JSON.stringify({ error: err.message, ...err.extra }),
      );
    }
    // No `message` field — see the note on FastifyBackend.writeError.
    for (const [key, value] of Object.entries(requestIdHeadersOfError(err))) headers.set(key, value);
    return this.answerOf(state, 500, headers, JSON.stringify({ error: 'Internal Server Error' }));
  }

  private requestOf(state: ExchangeState): HttpRequest {
    const { exchange } = state;
    return {
      method: exchange.method as HttpRequest['method'],
      path: state.path,
      headers: exchange.headers,
      query: state.query,
      params: state.params,
      body: state.body,
      ...(exchange.remoteAddress ? { remoteAddress: exchange.remoteAddress } : {}),
    };
  }

  /**
   * Render an `HttpResponse`: the server-wide default headers first, so the
   * response's own replace them (`Headers.set` is case-insensitive, #1058), and
   * a body of the shape the listener writes.  Synchronous for every body but a
   * `ReadableStream`, whose first chunk is read before anything is committed —
   * a source that fails there rejects, and the error handler answers while a
   * status can still be chosen (#979, #1830).  After it, a failure is reported
   * once to the stream-failure handler and the body is truncated (#1829).
   */
  private render(response: HttpResponse, state: ExchangeState, request?: HttpRequest): NativeAnswer | Promise<NativeAnswer> {
    const status = responseStatusOrServerError(response.status);
    const headers = new Headers();
    for (const [key, value] of Object.entries(this.defaultResponseHeaders)) headers.set(key, value);
    if (response.headers) for (const [key, value] of Object.entries(response.headers)) headers.set(key, value);
    if (response.contentType) headers.set('content-type', response.contentType);

    const body = response.body;
    if (body === undefined || body === null) return this.answerOf(state, status, headers, null);
    if (typeof body === 'string') {
      if (!headers.has('content-type')) headers.set('content-type', 'text/plain; charset=utf-8');
      return this.answerOf(state, status, headers, body);
    }
    if (body instanceof Uint8Array) {
      if (!headers.has('content-type')) headers.set('content-type', 'application/octet-stream');
      return this.answerOf(state, status, headers, body);
    }
    if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
      if (!headers.has('content-type')) headers.set('content-type', 'application/octet-stream');
      return this.renderStream(body as ReadableStream<Uint8Array>, status, headers, state, request);
    }
    if (!headers.has('content-type')) headers.set('content-type', 'application/json; charset=utf-8');
    return this.answerOf(state, status, headers, JSON.stringify(body));
  }

  private async renderStream(
    body: ReadableStream<Uint8Array>,
    status: number,
    headers: Headers,
    state: ExchangeState,
    request: HttpRequest | undefined,
  ): Promise<NativeAnswer> {
    const reader = body.getReader();
    if (state.exchange.method === 'HEAD') {
      await reader.cancel().catch(() => undefined);
      return this.answerOf(state, status, headers, null);
    }
    const first = await readFirstChunk(reader, state.exchange.signal);
    if (first.done) return this.answerOf(state, status, headers, null);
    const report = (err: unknown): void => {
      this.streamFailureHandler?.(err, request);
    };
    return this.answerOf(state, status, headers, reportingSourceFailure(reader, report, first.value));
  }

  /** An answer with the body a HEAD request must not carry dropped. */
  private answerOf(state: ExchangeState, status: number, headers: Headers, body: NativeAnswerBody): NativeAnswer {
    return { status, headers, body: state.exchange.method === 'HEAD' ? null : body, closeConnection: state.closeConnection };
  }

  /** A WebSocket route's `authorize`, a throw read as a 500 — the guard must never reject into the listener. */
  private async authorizeUpgrade(registration: WebsocketRouteRegistration, request: HttpRequest): Promise<HttpResponse | null> {
    try {
      return await registration.authorize(request);
    } catch {
      return { status: 500, body: 'Internal Server Error' };
    }
  }

  /** The state of an upgrade request, which has no body — what `authorize` and `onConnection` see. */
  private upgradeStateOf(exchange: NativeExchange, params: Readonly<Record<string, string>>): ExchangeState {
    const { path, query } = splitTarget(exchange.target);
    return { exchange, path, query, params, body: null, closeConnection: false };
  }

  /* ============================== in-process ============================== */

  private async dispatchInProcess(request: InProcessRequest): Promise<InProcessResponse> {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(request.headers)) headers[key.toLowerCase()] = value;
    if (request.body !== undefined && headers['content-length'] === undefined)
      headers['content-length'] = String(request.body.byteLength);
    const exchange: NativeExchange = {
      method: request.method.toUpperCase(),
      target: request.target,
      headers,
      remoteAddress: request.remoteAddress ?? '127.0.0.1',
      http2: false,
      body: () => memoryBodySource(request.body),
    };
    if (asksForWebsocket(exchange.method, headers)) {
      const { path } = splitTarget(exchange.target);
      const found = this.websocketRoutes.match('GET', path);
      if (found !== undefined) {
        const state = this.upgradeStateOf(exchange, found.params);
        const refusal = await this.authorizeUpgrade(found.value, this.requestOf(state));
        if (refusal === null) return { status: 101, headers: new Headers(), body: new Uint8Array(0) };
        const answer = await this.render(refusal, state);
        return { status: answer.status, headers: answer.headers, body: await bytesOf(answer.body) };
      }
    }
    const answer = await this.answer(exchange);
    return { status: answer.status, headers: answer.headers, body: await bytesOf(answer.body) };
  }

  /* ========================= the runtime listener ========================= */

  /**
   * `Bun.serve` / `Deno.serve`, through the runner the Hono backend uses on the
   * same runtime: the fetch handler is this backend's, everything about the
   * socket is the runner's.
   */
  private async listenOnRuntime(
    kind: 'bun' | 'deno',
    host: string,
    port: number,
    serverOptions: ServerListenOptions | undefined,
  ): Promise<ServerBinding> {
    const runner: HonoServerRunner = kind === 'bun' ? new BunHonoRunner() : new DenoHonoRunner();
    refuseIdleTimeoutPastCeiling(runner, serverOptions?.idleTimeoutMs, 'the native backend');
    refuseIdleTimeoutOff(runner, serverOptions?.idleTimeoutMs, 'the native backend');
    const frameCap = transportFrameCapOf(this.registeredWebsockets);
    const fetch: FetchHandler = (request: Request, runtimeExtra?: unknown) =>
      this.serveFetch(kind, request, runtimeExtra) as Promise<Response>;
    const server: HonoServerHandle = await runner.serve({
      host,
      port,
      fetch,
      ...(kind === 'bun' && this.registeredWebsockets.length > 0
        ? { serveOptions: { websocket: bunWebsocketHandlers(frameCap) } }
        : {}),
      // `Deno.serve` prints "Listening on …" to stdout unless told otherwise; a
      // library has no business writing there — the bind line is the log's.
      ...(kind === 'deno'
        ? {
            serveOptions: {
              onListen: () => {
                /* silent */
              },
            },
          }
        : {}),
      tls: serverOptions?.tls,
      http2: serverOptions?.http2,
      maxHeaderBytes: serverOptions?.maxHeaderBytes,
      idleTimeoutMs: serverOptions?.idleTimeoutMs,
      requestDeadlineMs: serverOptions?.requestDeadlineMs,
      maxRequestBodyBytes: Math.max(
        this.bodyCapBytes,
        ...this.registeredRoutes.map((route) => route.streamedBody?.maxBytes ?? 0),
      ),
    });
    // `Bun.serve` and `Deno.serve` hand back no `node:http` server, so the
    // policy has nowhere to be written: every bound `applyServerOptions` owns
    // comes back not in effect, the runner adds what it built in, and `bind()`
    // names each set field that holds nothing — the Hono backend's report on
    // the same runtime, word for word.
    const applied = server.appliedServeOptions;
    const serverOptionsReport: ServerOptionsReport = serverOptionsReportOf(
      applyServerOptions(undefined, serverOptions),
      serverOptions,
      {
        maxHeaderBytes: applied?.maxHeaderBytes === true,
        idleTimeoutMs: applied?.idleTimeoutMs === true,
        ...(applied?.idleTimeoutHeldAtCeilingMs !== undefined
          ? { idleTimeoutHeldAtCeilingMs: applied.idleTimeoutHeldAtCeilingMs }
          : {}),
        ...(applied?.idleTimeoutEarliestCutMs !== undefined
          ? { idleTimeoutEarliestCutMs: applied.idleTimeoutEarliestCutMs }
          : {}),
      },
    );
    let running: HonoServerHandle | null = server;
    return {
      host: server.host,
      port: server.port,
      serverOptionsReport,
      unbind: async (gracePeriodMs?: number) => {
        const stopping = running;
        if (stopping === null) return;
        running = null;
        const grace = drainWindowOf(gracePeriodMs);
        if (grace > 0) {
          // A graceful stop raced against the window; after it the rest is forced (#997).
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            stopping.stop(true),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, Math.min(grace, MAX_TIMER_DELAY_MS));
              (timer as { unref?: () => void }).unref?.();
            }),
          ]);
          clearTimeout(timer);
        }
        await stopping.stop(false);
      },
    };
  }

  /** The fetch handler of the runtime listener — `undefined` once Bun took the request over as a WebSocket. */
  private async serveFetch(kind: 'bun' | 'deno', request: Request, runtimeExtra: unknown): Promise<Response | undefined> {
    const headers = headersOfFetch(request.headers);
    const method = request.method.toUpperCase();
    let denoBody: WebRequestBodySource | undefined;
    const claimDenoBody = (): WebRequestBodySource => {
      denoBody ??= webRequestBodySource(() => bodyStreamOf(request), { deferRelease: true });
      return denoBody;
    };
    const exchange: NativeExchange = {
      method,
      target: targetOfUrl(request.url),
      headers,
      ...remoteAddressOfFetch(kind, request, runtimeExtra),
      http2: false,
      signal: request.signal,
      body: (streamed) => (kind === 'deno' && streamed ? claimDenoBody() : webRequestBodySource(() => bodyStreamOf(request))),
      ...(kind === 'deno'
        ? {
            claimBody: () => {
              claimDenoBody();
            },
          }
        : {}),
    };
    if (this.registeredWebsockets.length > 0 && asksForWebsocket(method, headers)) {
      const { path } = splitTarget(exchange.target);
      const found = this.websocketRoutes.match('GET', path);
      if (found !== undefined) return this.upgradeFetch(kind, exchange, found.value, found.params, request, runtimeExtra);
    }
    const answer = await this.answer(exchange);
    // Bun closes on `Connection: close` instead of reading the rest of the body (measured, #1868).
    if (answer.closeConnection && kind === 'bun') answer.headers.set('connection', 'close');
    const response = new Response(answer.body as BodyInit | null, { status: answer.status, headers: answer.headers });
    if (denoBody !== undefined) return settlingDenoBody(denoBody, answer.closeConnection, headers, response);
    return response;
  }

  /**
   * Upgrade on the runtime listener: `authorize` first — a non-null answer is
   * written and nothing upgrades — then Bun's `server.upgrade()` with the
   * connection's handlers as its `data`, or `Deno.upgradeWebSocket`.
   */
  private async upgradeFetch(
    kind: 'bun' | 'deno',
    exchange: NativeExchange,
    registration: WebsocketRouteRegistration,
    params: Readonly<Record<string, string>>,
    request: Request,
    runtimeExtra: unknown,
  ): Promise<Response | undefined> {
    const state = this.upgradeStateOf(exchange, params);
    const adapted = this.requestOf(state);
    const refusal = await this.authorizeUpgrade(registration, adapted);
    if (refusal !== null) {
      const answer = await this.render(refusal, state);
      return new Response(answer.body as BodyInit | null, { status: answer.status, headers: answer.headers });
    }
    if (kind === 'bun') {
      const server = runtimeExtra as BunServerLike;
      if (server.upgrade(request, { data: bunConnectionOf(registration, adapted) })) return undefined;
      return new Response('Upgrade Required', { status: 426, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    let upgraded: { socket: WebSocket; response: Response };
    try {
      upgraded = (globalThis as unknown as { Deno: DenoUpgradeGlobal }).Deno.upgradeWebSocket(request);
    } catch {
      return new Response('Bad Request', { status: 400, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    wireDenoWebsocket(upgraded.socket, registration, adapted);
    return upgraded.response;
  }

  /* =========================== the node listener =========================== */

  /**
   * `node:http` / `node:https` / `node:http2`, built and listened on here, so
   * every bound the Fastify and Express backends install is installed on it
   * the same way, and what took goes back on the binding.
   */
  private async listenOnNode(host: string, port: number, serverOptions: ServerListenOptions | undefined): Promise<ServerBinding> {
    const runtime = detectRuntime();
    // Deno's node:https accepts `requestCert` and enforces nothing; refused
    // there rather than bound under a demand nobody checks (#1522).
    if (serverOptions?.tls !== undefined && runtime === 'deno') {
      refuseClientCertificateDemand(
        serverOptions.tls,
        'NativeHttpBackend: tls.requestClientCert is not supported by the node listener on Deno — its node:https '
          + 'accepts requestCert and enforces nothing, so the demand could only be ignored.  Terminate TLS in front of '
          + 'the process, or run on Node or Bun, where it is enforced.',
      );
    }
    const http2 = serverOptions?.http2 === true;
    const headerCap = serverOptions?.maxHeaderBytes;
    const wss =
      this.registeredWebsockets.length > 0
        ? new (await websocketServerConstructorLazy.get())({
            noServer: true,
            maxPayload: transportFrameCapOf(this.registeredWebsockets),
          })
        : null;
    this.websocketServer = wss;
    const server = await nodeServerFor(serverOptions?.tls, http2, headerCap, (request, response) => {
      this.serveNode(request as unknown as NodeRequest, response as unknown as NodeResponse);
    });
    deferContinueUntilBodyRead(server as unknown as ContinueServer);
    // The forced half of `unbind()` destroys these itself: `closeAllConnections()`
    // leaves a connection with a request in flight open on Bun, and an HTTP/2
    // server has no such method at all (#997).
    const connections = new Set<Socket>();
    server.on('connection', (socket: Socket) => {
      connections.add(socket);
      socket.once('close', () => connections.delete(socket));
    });
    if (wss !== null) {
      server.on('upgrade', (request: IncomingMessage, socket: Duplex, head: Buffer) =>
        this.upgradeNode(wss, request, socket, head),
      );
    }
    const actualPort = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        const address = server.address();
        resolve(address !== null && typeof address === 'object' ? address.port : port);
      });
    });
    // The header cap is read back, because a runtime may accept the option and
    // ignore it (Deno's shim reads it back as `undefined`), and on an HTTP/2
    // listener under Node it holds for HTTP/1.1 only — as on the Fastify backend.
    const headerCapHeld = headerCap !== undefined && (server as { maxHeaderSize?: number }).maxHeaderSize === headerCap;
    const headerCapOnEveryProtocol = !http2 || headerCapReachesHttp2Streams();
    const serverOptionsReport = serverOptionsReportOf(
      applyServerOptions(server as unknown as NodeHttpServerLike, serverOptions),
      serverOptions,
      headerCapHeld && !headerCapOnEveryProtocol
        ? { maxHeaderBytes: false, heldForOneProtocol: { maxHeaderBytes: 'HTTP/1.1' } }
        : { maxHeaderBytes: headerCapHeld },
    );
    let running: Server | null = server;
    return {
      host,
      port: actualPort,
      serverOptionsReport,
      unbind: async (gracePeriodMs?: number) => {
        const closing = running;
        if (closing === null) return;
        running = null;
        // Live WebSockets first: `close()` would otherwise wait on them for ever.
        for (const client of wss?.clients ?? []) {
          try {
            client.terminate?.();
          } catch {
            /* already gone */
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
          const stopSweep =
            grace > 0
              ? closeIdleConnectionsWhileDraining(closing)
              : () => {
                  /* forced at once */
                };
          // Deliberately not unreferenced: it must fire for `unbind()` to settle,
          // and it clears itself once `close()` or the window wins.
          const hard = setTimeout(
            () => {
              stopSweep();
              try {
                (closing as { closeAllConnections?: () => void }).closeAllConnections?.();
              } catch {
                /* best-effort */
              }
              for (const socket of connections) socket.destroy();
              finish();
            },
            Math.min(grace, MAX_TIMER_DELAY_MS),
          );
          closing.close(() => {
            clearTimeout(hard);
            stopSweep();
            finish();
          });
        });
      },
    };
  }

  /** The `node` listener's request handler. */
  private serveNode(request: NodeRequest, response: NodeResponse): void {
    const aborter = new AbortController();
    response.once('close', () => {
      if (response.writableFinished !== true) aborter.abort();
    });
    const exchange = nodeExchangeOf(request, aborter.signal);
    this.answer(exchange)
      .then((answer) => writeNodeAnswer(request, response, answer))
      .catch(() => {
        try {
          response.destroy();
        } catch {
          /* already gone */
        }
      });
  }

  /**
   * The `node` listener's `'upgrade'`: a handshake at a WebSocket route runs
   * `authorize` and then hands the socket to `ws`; anything else is answered as
   * the ordinary request it also is — the GET route at that path, or the
   * not-found handler — through a `ServerResponse` bound to the socket.
   */
  private upgradeNode(wss: WebsocketServerLike, request: IncomingMessage, socket: Duplex, head: Buffer): void {
    // Before anything else: a peer that vanishes mid-handshake must never
    // surface as an unhandled 'error', which would end the process.
    socket.on('error', () => {
      /* ignored */
    });
    const response = new ServerResponse(request);
    let settled = false;
    const release = (): void => {
      if (settled) return;
      settled = true;
      try {
        response.detachSocket(socket as Socket);
      } catch {
        /* the runtime already did */
      }
      try {
        socket.destroy();
      } catch {
        /* already gone */
      }
    };
    response.on('finish', release);
    response.on('close', release);
    try {
      response.assignSocket(socket as Socket);
    } catch {
      release();
      return;
    }
    const exchange = nodeExchangeOf(request as unknown as NodeRequest, undefined);
    const { path } = splitTarget(exchange.target);
    const found = exchange.method === 'GET' ? this.websocketRoutes.match('GET', path) : undefined;
    const writeAnswer = (answer: NativeAnswer): Promise<void> =>
      writeNodeAnswer(request as unknown as NodeRequest, response as unknown as NodeResponse, answer);
    if (found === undefined) {
      // The socket was taken from the HTTP parser, so no body can be read from it.
      const bodiless: NativeExchange = { ...exchange, body: () => memoryBodySource(undefined) };
      this.answer(bodiless).then(writeAnswer).catch(release);
      return;
    }
    const state = this.upgradeStateOf(exchange, found.params);
    const adapted = this.requestOf(state);
    void (async () => {
      const refusal = await this.authorizeUpgrade(found.value, adapted);
      if (settled) return;
      if (refusal !== null) {
        await writeAnswer(await this.render(refusal, state));
        return;
      }
      settled = true;
      response.detachSocket(socket as Socket);
      wss.handleUpgrade(request, socket, head, (ws) => {
        // Keeps `wss.clients` populated, which `unbind()` terminates.
        wss.emit('connection', ws, request);
        found.value.onConnection(
          adapted,
          websocketPackageAdapter(ws, {
            remoteAddress: adapted.remoteAddress,
            preAttachBuffer: found.value.preAttachBuffer,
          }),
        );
      });
    })().catch(release);
  }
}

/* ============================ listener translations ============================ */

/** The peer address the runtime reports: Bun through `server.requestIP`, Deno through the handler info. */
function remoteAddressOfFetch(kind: 'bun' | 'deno', request: Request, runtimeExtra: unknown): { remoteAddress?: string } {
  let address: string | undefined;
  if (kind === 'bun') {
    try {
      address = (runtimeExtra as BunServerLike | undefined)?.requestIP?.(request)?.address;
    } catch {
      /* the runtime refused the request shape */
    }
  } else {
    address = (runtimeExtra as DenoServeInfo | undefined)?.remoteAddr?.hostname;
  }
  return address ? { remoteAddress: address } : {};
}

/** The exchange of a `node:http` / `node:http2` request. */
function nodeExchangeOf(request: NodeRequest, signal: AbortSignal | undefined): NativeExchange {
  const remoteAddress = request.socket?.remoteAddress;
  return {
    method: (request.method ?? 'GET').toUpperCase(),
    target: request.url ?? '/',
    headers: headersOfNode(request.headers),
    ...(remoteAddress ? { remoteAddress } : {}),
    http2: request.httpVersionMajor === 2,
    ...(signal !== undefined ? { signal } : {}),
    body: () => nodeRequestBodySource(request),
    continueBody: () => sendDeferredContinue(request),
  };
}

/**
 * Write an answer to a `node:http` / `node:http2` response.  A connection that
 * must not be read further closes lingeringly first (#1868); a stream body is
 * written chunk by chunk under the response's backpressure, truncated by
 * destroying the response when its source fails, and its source cancelled when
 * the client goes away.
 */
async function writeNodeAnswer(request: NodeRequest, response: NodeResponse, answer: NativeAnswer): Promise<void> {
  if (answer.closeConnection) closeNodeConnectionAfterResponse(request, response);
  response.statusCode = answer.status;
  const cookies = answer.headers.getSetCookie();
  answer.headers.forEach((value, key) => {
    if (key !== 'set-cookie') response.setHeader(key, value);
  });
  if (cookies.length > 0) response.setHeader('set-cookie', cookies);
  const body = answer.body;
  if (body === null || typeof body === 'string' || body instanceof Uint8Array) {
    response.end(body ?? undefined);
    return;
  }
  const reader = body.getReader();
  const cancel = (): void => {
    reader.cancel().catch(() => undefined);
  };
  response.once('close', cancel);
  try {
    for (;;) {
      let next: Awaited<ReturnType<typeof reader.read>>;
      try {
        next = await reader.read();
      } catch {
        // Reported by the source wrapper already; the status is out, so truncate.
        response.destroy();
        return;
      }
      if (next.done) {
        if (response.destroyed !== true) response.end();
        return;
      }
      if (response.destroyed === true) return;
      if (!response.write(next.value)) await drainOrClose(response);
    }
  } finally {
    response.off('close', cancel);
  }
}

/** Settle once the response can take more, or is gone. */
function drainOrClose(response: NodeResponse): Promise<void> {
  return new Promise<void>((resolve) => {
    const done = (): void => {
      response.off('drain', done);
      response.off('close', done);
      resolve();
    };
    response.once('drain', done);
    response.once('close', done);
  });
}

/** `Bun.serve`'s `websocket` bag: every connection's handlers travel on `ws.data`, the frame cap on the bag. */
function bunWebsocketHandlers(maxPayloadLength: number): object {
  return {
    // Past the cap Bun drops the connection while the frame arrives, rather
    // than buffer its 16 MiB default first (#586).
    maxPayloadLength,
    open: (ws: BunServerWebsocket) => ws.data.open(ws),
    message: (ws: BunServerWebsocket, message: string | Uint8Array | ArrayBuffer) => ws.data.message(message),
    close: (ws: BunServerWebsocket, code?: number, reason?: string) => ws.data.close(code, reason),
    // Bun reports a pong only to the server-level handler (#651).
    pong: (ws: BunServerWebsocket) => ws.data.pong(),
  };
}

/** One Bun connection: the adapter the route's `onConnection` gets, and the handlers `ws.data` carries to it. */
function bunConnectionOf(registration: WebsocketRouteRegistration, adapted: HttpRequest): BunWebsocketConnection {
  let socket: BunServerWebsocket | null = null;
  // Bounded on the route's own numbers (#717): nothing drains this until the
  // connection actor attaches.
  const events = bufferWebsocketEvents(registration.preAttachBuffer, () => {
    try {
      socket?.close(1013, 'connection setup buffer overflow');
    } catch {
      /* already closing */
    }
  });
  const adapter: WebsocketSocketAdapter = {
    send: (data) => {
      socket?.send(data);
    },
    close: (code, reason) => socket?.close(code, reason),
    terminate: () => socket?.terminate?.(),
    ping: () => {
      socket?.ping?.();
    },
    setListeners: (listeners) => events.attach(listeners),
    get readyState() {
      return (socket?.readyState ?? WebsocketReadyState.OPEN) as 0 | 1 | 2 | 3;
    },
    bufferedAmount: () => socket?.getBufferedAmount?.() ?? 0,
    ...(adapted.remoteAddress !== undefined ? { remoteAddress: adapted.remoteAddress } : {}),
  };
  return {
    open: (ws) => {
      socket = ws;
      registration.onConnection(adapted, adapter);
    },
    message: (data) =>
      events.onMessage(typeof data === 'string' ? data : data instanceof Uint8Array ? data : new Uint8Array(data)),
    close: (code, reason) => events.onClose(code ?? 1005, reason ?? ''),
    pong: () => events.onPong(),
  };
}

/**
 * One Deno connection.  Deno's socket is the standard `WebSocket`: no hard
 * close, no ping and no runtime frame cap — `Deno.upgradeWebSocket` takes no
 * payload limit, so an oversize frame is buffered before the route's
 * `maxFrameBytes` refuses it, as on the Hono backend there (#586).
 */
function wireDenoWebsocket(socket: WebSocket, registration: WebsocketRouteRegistration, adapted: HttpRequest): void {
  socket.binaryType = 'arraybuffer';
  const events = bufferWebsocketEvents(registration.preAttachBuffer, () => {
    try {
      socket.close(1013, 'connection setup buffer overflow');
    } catch {
      /* already closing */
    }
  });
  const adapter: WebsocketSocketAdapter = {
    send: (data) => socket.send(data as string | ArrayBufferView<ArrayBuffer>),
    close: (code, reason) => socket.close(code, reason),
    setListeners: (listeners) => events.attach(listeners),
    get readyState() {
      return socket.readyState as 0 | 1 | 2 | 3;
    },
    bufferedAmount: () => socket.bufferedAmount,
    ...(adapted.remoteAddress !== undefined ? { remoteAddress: adapted.remoteAddress } : {}),
  };
  socket.onopen = () => registration.onConnection(adapted, adapter);
  socket.onmessage = (event: MessageEvent) => {
    const data: unknown = event.data;
    events.onMessage(typeof data === 'string' ? data : new Uint8Array(data as ArrayBuffer));
  };
  socket.onclose = (event: CloseEvent) => events.onClose(event.code, event.reason);
  socket.onerror = () => events.onError(new Error('websocket error'));
}

/**
 * Settle a streamed request's body under Deno once `response` is out (#1878) —
 * the Hono backend's `settlingDenoBody`, for the same runtime and the same
 * reasons: Deno 2.9 reads an unread remainder to its end unless the body's
 * reader is held past the response and cancelled after it, and a small
 * remainder has to be drained here, since that Deno does not drain one itself.
 */
async function settlingDenoBody(
  body: WebRequestBodySource,
  closeConnection: boolean,
  headers: Readonly<Record<string, string>>,
  response: Response,
): Promise<Response> {
  if (!closeConnection) {
    const awaitingContinue = headers['expect']?.toLowerCase() === '100-continue' && !denoSendsItsOwnContinue();
    if (awaitingContinue && !body.taken) return response;
    if (await body.drain(STREAMED_BODY_DRAIN_LIMIT_BYTES, STREAMED_BODY_LINGER_MS)) {
      body.release();
      return response;
    }
  }
  body.hold();
  if (!body.taken) return response;
  return releasedAfterBody(response, () => body.release());
}
