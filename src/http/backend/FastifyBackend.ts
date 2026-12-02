import { ConfigKeys } from '../../config/ConfigKeys.js';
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

/**
 * The route-config flag a streamed route carries, so the root's
 * `preParsing` hook — which every scope inherits — leaves its deferred
 * `100 Continue` to the first read of the stream.
 */
const STREAMED_ROUTE_CONFIG_FLAG = 'actorTsStreamedBody';
import { HttpError, type HttpRequest, type HttpResponse } from '../Types.js';
import { DEFAULT_HTTP_MAX_BODY_BYTES } from '../Constants.js';
import {
  applyServerOptions,
  DEFAULT_RESPONSE_SECURITY_HEADERS,
  drainWindowOf,
  headerCapReachesHttp2Streams,
  NOT_FOUND_RESPONSE,
  PAYLOAD_TOO_LARGE_RESPONSE,
  serverOptionsReportOf,
  transportFrameCapOf,
} from './HttpServerBackend.js';
import type {
  HttpServerBackend,
  NodeHttpServerLike,
  RouteRegistration,
  ServerBinding,
  WebsocketRouteRegistration,
} from './HttpServerBackend.js';
import type { HttpServerOptions, HttpServerOptionsType, HttpTlsOptionsType } from '../HttpServerOptions.js';
import { detectRuntime } from '../../runtime/Detect.js';
import { refuseClientCertificateDemand } from '../../runtime/http/DenoHonoRunner.js';
import {
  closeIdleConnectionsWhileDraining,
  nodeTlsServerOptions,
  type NodeTlsServerFields,
} from '../../runtime/http/NodeHonoRunner.js';
import { Lazy } from '../../util/Lazy.js';
import { websocketPackageAdapter, type WebsocketPackageSocket } from '../websocket/SocketAdapter.js';
import { reportingSourceFailure } from './StreamBodyFailure.js';

// `@fastify/websocket` is an optional peer dep — lazy-import it (cached),
// so projects that never use websocket() routes don't pull it in.
const fastifyWebsocketLazy: Lazy<Promise<unknown>> = Lazy.of(async () => {
  try {
    const name = '@fastify/websocket';
    const mod = (await import(name)) as { default?: unknown };
    return mod.default ?? mod;
  } catch (e) {
    throw new Error(
      'websocket() routes on the Fastify backend require "@fastify/websocket".  '
        + 'Install it with: bun add @fastify/websocket\nOriginal error: '
        + (e instanceof Error ? e.message : String(e)),
    );
  }
});

/*
 * `fastify` is an optional peer dependency (#413), so — like every other
 * optional peer — it is described here rather than imported, even type-only:
 * an `import type` from it would be emitted into the published `.d.ts` of
 * `actor-ts/http`, where a consumer who never installed fastify resolves
 * nothing.  The slices below are what this backend touches;
 * `tests/unit/ci/OptionalPeerModuleShapes.test.ts` checks them against the
 * real module.  Fastify's own generics have drifted between majors, which was
 * reason enough to keep the instance opaque before.
 */

/** The slice of a Fastify request this backend reads. */
type FastifyRequestLike = {
  /** The `node:http` / `node:http2` request underneath. */
  readonly raw: object;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  /** The raw request target, query string included. */
  readonly url: string;
  readonly method: string;
  readonly query: unknown;
  readonly params: unknown;
  readonly body: unknown;
  /** The peer — or, with `trustProxy`, what Fastify resolved. */
  readonly ip?: string;
  readonly routeOptions: { readonly config?: unknown };
};

/** The slice of a Fastify reply this backend writes. */
interface FastifyReplyLike {
  /** The `node:http` / `node:http2` response underneath. */
  readonly raw: { readonly headersSent: boolean };
  readonly sent: boolean;
  status(code: number): FastifyReplyLike;
  header(name: string, value: unknown): FastifyReplyLike;
  send(payload?: unknown): FastifyReplyLike;
}

type FastifyRouteHandler = (req: FastifyRequestLike, reply: FastifyReplyLike) => unknown;
type FastifyContentTypeParser = (req: unknown, body: unknown, done: (err: Error | null, value?: unknown) => void) => void;

/** The slice of a Fastify instance this backend drives. */
interface FastifyInstanceLike {
  /** The `node:http` / `https` / `http2` server Fastify built. */
  readonly server: unknown;
  readonly initialConfig: { readonly bodyLimit?: number };
  route(options: { method: string; url: string; config?: object; handler: FastifyRouteHandler }): unknown;
  /** Thenable: resolves once the plugin has loaded. */
  register(plugin: unknown, options?: object): PromiseLike<unknown>;
  setNotFoundHandler(handler: FastifyRouteHandler): unknown;
  setErrorHandler(handler: (err: unknown, req: FastifyRequestLike, reply: FastifyReplyLike) => unknown): unknown;
  addHook(
    name: 'preParsing',
    hook: (req: FastifyRequestLike, reply: FastifyReplyLike, payload: unknown) => Promise<unknown>,
  ): unknown;
  addContentTypeParser(
    contentType: string | string[],
    ...parser: [FastifyContentTypeParser] | [object, FastifyContentTypeParser]
  ): unknown;
  removeContentTypeParser(contentType: string | string[]): unknown;
  removeAllContentTypeParsers(): unknown;
  listen(options: { host: string; port: number }): Promise<string>;
  close(): PromiseLike<unknown>;
}

/** `fastify`'s default export: the instance factory. */
type FastifyFactory = (options?: object) => FastifyInstanceLike;

type FastifyLike = FastifyInstanceLike;

/**
 * `fastify` is an optional peer dependency (#413): imported on first use —
 * the first `listen()`, `withPlugin()` or `ready()` — never at module load,
 * so `actor-ts/http` loads without it and only an application that picks this
 * backend has to install it.  Cached, failure included, so the install hint
 * is the same every time.
 */
const fastifyLazy: Lazy<Promise<FastifyFactory>> = Lazy.of(async () => {
  try {
    const name = 'fastify';
    const module = (await import(name)) as { default?: FastifyFactory };
    if (typeof module.default !== 'function') throw new Error('"fastify" has no default export');
    return module.default;
  } catch (e) {
    throw new Error(
      'FastifyBackend requires the "fastify" package.  Install it with: bun add fastify\nOriginal error: '
        + (e instanceof Error ? e.message : String(e)),
    );
  }
});

/**
 * True for the error Fastify raises when a body outgrows `bodyLimit`.
 *
 * Matched on `code` rather than on the class: `FastifyError` is not exported
 * as a value, and the code is the part of that contract Fastify documents.
 * @internal — exported for testing.
 */
export function isBodyTooLargeError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'FST_ERR_CTP_BODY_TOO_LARGE';
}

/**
 * Fastify-based default HTTP backend.  Leans on Fastify for fast routing,
 * body parsing (including raw-body support), and its plugin ecosystem.
 * The directives DSL compiles down to plain Fastify route registrations —
 * user code never interacts with Fastify types unless they explicitly opt
 * in via `backend.withPlugin(...)`.
 */
/**
 * The `Fastify({ … })` factory options that a resolved `HttpServerOptions`
 * asks for — `bodyLimit` for `maxContentLength`, `maxHeaderSize` for
 * `maxHeaderBytes`, `https` and `http2` for TLS — or `{}` when it asks for
 * none of them.
 *
 * Fastify takes all of them at *construction*, not at `listen()`, so this is
 * how the framework-built backend gets them: `HttpExtension` resolves the
 * server options first and constructs the backend with the answer.  A backend
 * constructed by hand and handed to `useBackend(...)` has to do the same,
 * which is why `listen` refuses a `tls` it cannot retrofit (#1522) and a body
 * or header cap it was not built with (#1488).
 *
 * `maxHeaderSize` goes into the bag Fastify hands its server factory, which
 * is `https` once TLS is on — Fastify passes only that bag on then, so the
 * same number in `http` would be inert on a TLS listener (measured on node
 * v26.10.0 and bun 1.4.2: a 4 KiB header reached the handler).  Without TLS
 * it goes into `http`.  The TLS fields map through `nodeTlsServerOptions`,
 * the spelling the Hono runner on Node and the Express backend share —
 * `requestClientCert` becomes `requestCert`, the `node:tls` name.
 *
 * Takes the {@link HttpServerOptions} union, so the builder an application
 * hands `withServerOptions(...)` goes in as it is: typed as a bare
 * `Partial<HttpServerOptionsType>`, a builder is refused by TypeScript's
 * weak-type check, and the documented `fastifyFactoryOptions(serverOptions)`
 * did not compile without a cast.
 */
export function fastifyFactoryOptions(options: HttpServerOptions): object {
  const serverOptions = options as Partial<HttpServerOptionsType>;
  const factory: Record<string, unknown> = {};
  if (serverOptions.maxContentLength !== undefined) factory.bodyLimit = serverOptions.maxContentLength;
  const headerCap = serverOptions.maxHeaderBytes !== undefined ? { maxHeaderSize: serverOptions.maxHeaderBytes } : undefined;
  const tls = serverOptions.tls;
  if (tls === undefined) return headerCap === undefined ? factory : { ...factory, http: headerCap };
  const { cert, key, ...verification } = nodeTlsServerOptions(tls);
  const https: Record<string, unknown> = { cert, key, ...headerCap, ...verification };
  // `allowHTTP1` keeps HTTP/1.1 on the same port; Fastify hands it to
  // `http2.createSecureServer`, the same shape the Hono/Node runner builds.
  return serverOptions.http2 === true
    ? { ...factory, https: { ...https, allowHTTP1: true }, http2: true }
    : { ...factory, https };
}

/** The client-verification half of `node:tls`'s server options. */
type ClientVerificationFields = Pick<NodeTlsServerFields, 'ca' | 'requestCert' | 'rejectUnauthorized'>;

/** PEM text and bytes as the bytes they are, so material read twice compares equal. */
function materialBytes(value: unknown): Uint8Array | undefined {
  if (typeof value === 'string') return new TextEncoder().encode(value);
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  return undefined;
}

/** Whether two `ca` values name the same certificates — by content, not identity. */
function sameAuthority(left: unknown, right: unknown): boolean {
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((entry, index) => sameAuthority(entry, right[index]));
  }
  const leftBytes = materialBytes(left);
  const rightBytes = materialBytes(right);
  if (leftBytes === undefined || rightBytes === undefined) return left === right;
  return leftBytes.length === rightBytes.length && leftBytes.every((byte, index) => byte === rightBytes[index]);
}

/**
 * Whether a server built with `held` verifies client certificates the way
 * `asked` says.  Without a demand on either side there is nothing to verify
 * and `ca` decides nothing about clients; with one, the demand, the rejection
 * switch and the trust anchor all have to agree — `node:tls`'s defaults
 * (`requestCert` off, `rejectUnauthorized` on) filling in what either leaves
 * unset.
 */
function verifiesClientsAlike(asked: ClientVerificationFields, held: ClientVerificationFields): boolean {
  const askedDemand = asked.requestCert ?? false;
  const heldDemand = held.requestCert ?? false;
  if (!askedDemand && !heldDemand) return true;
  return (
    askedDemand === heldDemand
    && (asked.rejectUnauthorized ?? true) === (held.rejectUnauthorized ?? true)
    && sameAuthority(asked.ca, held.ca)
  );
}

/**
 * Refuse a client-certificate demand on the runtime that would accept it and
 * enforce nothing.
 *
 * Fastify serves through `node:https`, and Deno's takes `requestCert` and
 * ignores it: measured on deno 2.6.8, the framework-built Fastify backend
 * bound under `requestClientCert` with a `ca` and answered a client that
 * presented no certificate, one signed by the configured CA and one signed by
 * an unrelated CA alike.  Fastify is the default backend, so this is the
 * listener a demand reaches when nothing else is configured.  The rule is the
 * one the Express backend and `DenoHonoRunner` apply, and it lives once, in
 * {@link refuseClientCertificateDemand}; this backend adds the runtime check,
 * since it runs everywhere, and its own reason.
 */
function refuseUnenforcedClientCertificate(tls: HttpTlsOptionsType): void {
  if (detectRuntime() !== 'deno') return;
  refuseClientCertificateDemand(
    tls,
    'FastifyBackend: tls.requestClientCert is not supported on Deno — Fastify serves through its node:https, which '
      + 'accepts requestCert and enforces nothing (deno 2.6.8 answered a client that presented no certificate), so the '
      + 'demand could only be ignored.  Terminate TLS in front of the process, or run on Node or Bun, where it is '
      + 'enforced.',
  );
}

export class FastifyBackend implements HttpServerBackend {
  readonly name = 'fastify';
  /** Honours `RouteRegistration.streamedBody` — see {@link registerStreamedRoute} (#1868). */
  readonly streamsRequestBodies = true;
  /** The options `Fastify(...)` is built with, on first use — see {@link ready}. */
  private readonly factoryOptions: object;
  /** The Fastify instance, once {@link ready} built it. */
  private built: FastifyLike | null = null;
  private building: Promise<FastifyLike> | null = null;
  /**
   * What the DSL registered before the instance existed — routes, streamed
   * scopes, the not-found handler — applied in order when {@link ready} builds
   * it, and at once after.
   */
  private readonly deferred: Array<(app: FastifyLike) => void> = [];
  /**
   * Whether `Fastify({ https })` was passed at construction — the only
   * moment Fastify accepts it.  `listen` checks it against the `tls` it is
   * handed, so a backend built without TLS never serves plain HTTP under a
   * setting that says otherwise.
   */
  private readonly terminatesTls: boolean;
  /**
   * Whether `Fastify({ http2: true })` was passed at construction, which is
   * when Fastify chooses `http2.createSecureServer` over an HTTPS server.
   * Checked like {@link terminatesTls}: an instance built with TLS alone would
   * otherwise serve HTTP/1.1 over TLS under a setting that says HTTP/2.
   */
  private readonly servesHttp2: boolean;
  /**
   * How the `https` passed at construction verifies a client certificate —
   * its `requestCert`, `rejectUnauthorized` and `ca` — or `undefined` without
   * TLS.  Checked like {@link terminatesTls}: Fastify verifies the way it was
   * built, so a hand-built bag without the demand, or without its `ca`, would
   * otherwise bind under a setting that demands a client certificate and check
   * it some other way, or not at all.
   */
  private readonly constructedClientVerification: ClientVerificationFields | undefined;
  private readonly registered: RouteRegistration[] = [];
  private readonly wsRegistered: WebsocketRouteRegistration[] = [];
  private userErrorHandler: ((err: unknown, request: HttpRequest) => Promise<HttpResponse> | HttpResponse) | null = null;
  private streamFailureHandler: ((err: unknown, request: HttpRequest | undefined) => void) | null = null;
  /** Whether a not-found handler reached Fastify; `listen` installs the default otherwise. */
  private notFoundSet = false;
  private defaultResponseHeaders: Readonly<Record<string, string>> = DEFAULT_RESPONSE_SECURITY_HEADERS;

  constructor(options: object = {}) {
    // `bodyLimit` is spelled out rather than left to Fastify's own default so
    // the cap is the framework's decision and matches what the Express and
    // Hono backends enforce (#357).  Defaults go in first, so a caller-supplied
    // `bodyLimit` — or `logger` — still wins.
    this.factoryOptions = {
      logger: false,
      bodyLimit: DEFAULT_HTTP_MAX_BODY_BYTES,
      ...options,
    };
    this.terminatesTls = 'https' in options && (options as { https?: unknown }).https !== undefined;
    this.servesHttp2 = (options as { http2?: unknown }).http2 === true;
    const https = (options as { https?: NodeTlsServerFields }).https;
    this.constructedClientVerification =
      https === undefined
        ? undefined
        : { ca: https.ca, requestCert: https.requestCert, rejectUnauthorized: https.rejectUnauthorized };
  }

  /**
   * The Fastify instance, built on first call: `fastify` is imported, the
   * instance constructed with the options this backend was given, and what the
   * DSL registered so far applied to it.  `listen()` and `withPlugin()` call it
   * themselves; call it directly to reach the instance before binding — to add
   * a hook, say.  Rejects with an install hint when `fastify` is not installed.
   */
  ready(): Promise<FastifyLike> {
    this.building ??= fastifyLazy.get().then((factory) => {
      const app = factory(this.factoryOptions);
      this.configure(app);
      this.built = app;
      for (const apply of this.deferred.splice(0)) apply(app);
      return app;
    });
    return this.building;
  }

  /** The built instance — every path that reads it runs after {@link ready}. */
  private get app(): FastifyLike {
    if (this.built === null) {
      throw new Error('FastifyBackend: the Fastify instance is built on first use — await backend.ready() before reaching it.');
    }
    return this.built;
  }

  /** Apply `registration` to the instance now, or once {@link ready} builds it. */
  private onInstance(registration: (app: FastifyLike) => void): void {
    if (this.built !== null) registration(this.built);
    else this.deferred.push(registration);
  }

  /** What every instance gets before anything is registered on it. */
  private configure(app: FastifyLike): void {
    // Route EVERY content-type through a raw-buffer parser — we want the
    // bytes to reach the DSL unparsed so user code picks the decoder via
    // pickRequestSerializer.  Fastify's built-in JSON parser would steal
    // `application/json` bodies otherwise.
    //
    // None of them names a per-parser `bodyLimit`: that would SHADOW the
    // global one for the content types it covers, which is every one of them,
    // and the cap would then depend on which parser matched.
    const rawParser = (_req: unknown, body: unknown, done: (err: Error | null, value: unknown) => void) => done(null, body);
    app.removeContentTypeParser(['application/json', 'text/plain']);
    app.addContentTypeParser('*', { parseAs: 'buffer' }, rawParser);
    app.addContentTypeParser('application/json', { parseAs: 'buffer' }, rawParser);
    app.addContentTypeParser('application/cbor', { parseAs: 'buffer' }, rawParser);
    this.installErrorHandler(app);
    // A buffered route's body is parsed right after this hook, so a deferred
    // 100 Continue goes out here (#1868); a streamed route sends its own on
    // the first read.
    app.addHook('preParsing', async (req: FastifyRequestLike, _reply: FastifyReplyLike, payload: unknown) => {
      const config = req.routeOptions.config as unknown as Record<string, unknown> | undefined;
      if (config?.[STREAMED_ROUTE_CONFIG_FLAG] !== true) sendDeferredContinue(req.raw);
      return payload as never;
    });
  }

  /** Escape hatch: register a native Fastify plugin (e.g. @fastify/cors). */
  async withPlugin(plugin: unknown, options?: object): Promise<void> {
    const app = await this.ready();
    await app.register(plugin, options);
  }

  /**
   * **Every async Fastify handler here must `return reply`.**  Fastify's
   * `wrap-thenable` inspects what an async handler resolves to: on `undefined`
   * it re-sends when `reply.sent === false`, and `reply.sent` is still false
   * right after `reply.send(stream)` because a stream is written
   * asynchronously.  So an async handler that sends a stream and returns
   * nothing gets an immediate `reply.send(undefined)` on top of it — the client
   * receives `200`, `content-length: 0` and an empty body, with no error
   * anywhere.  Returning the reply is Fastify's documented signal that the
   * response is already handed over.
   *
   * Measured, not inferred: identical on Bun 1.3 and Node 26 with Fastify
   * 5.10, and only for a body whose first chunk is not ready synchronously —
   * which is why the pre-existing `StreamBody` cases never caught it (they
   * enqueue everything up front) and why it surfaced as soon as a static file
   * became the source (#465).
   */
  registerRoute(route: RouteRegistration): void {
    // Ahead of `app.route`, which would also reject this — but with
    // `FST_ERR_DUPLICATED_ROUTE`, wording that changes with Fastify and that
    // the other two backends cannot produce.  Rejecting here makes the refusal
    // the backend's own and identical across all three (#759).
    if (this.registered.some((r) => r.method === route.method && r.pattern === route.pattern)) {
      throw new Error(`FastifyBackend: duplicate ${route.method} route for pattern "${route.pattern}".`);
    }
    this.registered.push(route);
    if (route.streamedBody !== undefined) {
      this.registerStreamedRoute(route, route.streamedBody.maxBytes);
      return;
    }
    this.onInstance((app) =>
      app.route({
        method: route.method,
        url: route.pattern,
        handler: async (req: FastifyRequestLike, reply: FastifyReplyLike) => {
          const adapted = this.adaptRequest(req);
          try {
            const out = await route.handler(adapted);
            this.writeResponse(reply, out, adapted);
          } catch (err) {
            await this.emitError(reply, adapted, err);
          }
          return reply;
        },
      }),
    );
  }

  /**
   * A `streamedBody()` route (#1868), registered in an encapsulated plugin
   * scope whose only content-type parser consumes nothing: Fastify calls the
   * handler with the request body still on the socket, and the handler reads
   * `req.raw` in paused mode.  The root's buffering parsers — and with them
   * `bodyLimit`, which only a buffering parser enforces — never see this
   * route, and no route outside the scope sees this parser.
   *
   * The scope is registered now and loaded by Fastify's boot at `listen()`,
   * like every plugin.
   */
  private registerStreamedRoute(route: RouteRegistration, maxBytes: number): void {
    this.onInstance(
      (app) =>
        void app.register(async (scope: FastifyInstanceLike) => {
          scope.removeAllContentTypeParsers();
          scope.addContentTypeParser(
            '*',
            (_request: unknown, _payload: unknown, done: (err: Error | null, body?: unknown) => void) => done(null),
          );
          scope.route({
            method: route.method,
            url: route.pattern,
            config: { [STREAMED_ROUTE_CONFIG_FLAG]: true },
            handler: async (req: FastifyRequestLike, reply: FastifyReplyLike) => {
              await this.serveStreamed(req, reply, route, maxBytes);
              return reply;
            },
          });
        }),
    );
  }

  /**
   * The handler of a streamed route: a declared length over `maxBytes` is
   * answered 413 before the route runs; otherwise the route gets the body
   * unread, and after it answered — or threw — the connection is closed
   * rather than the remainder read where `remainderForcesClose` says so.
   */
  private async serveStreamed(
    req: FastifyRequestLike,
    reply: FastifyReplyLike,
    route: RouteRegistration,
    maxBytes: number,
  ): Promise<void> {
    const raw = req.raw as unknown as NodeExchangeRequest;
    const rawReply = reply.raw as unknown as NodeExchangeResponse;
    const headers = req.headers as Record<string, string | undefined>;
    const declaredLength = declaredBodyLength(headers, raw.httpVersionMajor === 2);
    if (declaredLength !== undefined && declaredLength > maxBytes) {
      const unread: RequestBodyProgress = { state: 'unread', bytesRead: 0 };
      if (remainderForcesClose(unread, declaredLength)) closeNodeConnectionAfterResponse(raw, rawReply);
      this.writeResponse(reply, PAYLOAD_TOO_LARGE_RESPONSE);
      return;
    }
    const { body, progress } = limitedRequestBody(nodeRequestBodySource(raw), {
      maxBytes,
      declaredLength,
      onFirstPull: () => sendDeferredContinue(req.raw),
    });
    const contentLength = headers['content-length'] === undefined ? undefined : declaredLength;
    const adapted = withStreamedBody(this.adaptRequest(req), {
      body,
      ...(contentLength !== undefined ? { contentLength } : {}),
    });
    const settle = (): void => {
      if (remainderForcesClose(progress, declaredLength)) closeNodeConnectionAfterResponse(raw, rawReply);
    };
    try {
      const out = await route.handler(adapted);
      settle();
      this.writeResponse(reply, out, adapted);
    } catch (err) {
      settle();
      await this.emitError(reply, adapted, err);
    }
  }

  registerWebSocket(reg: WebsocketRouteRegistration): void {
    if (this.wsRegistered.some((r) => r.pattern === reg.pattern)) {
      throw new Error(`FastifyBackend: duplicate websocket route for pattern "${reg.pattern}".`);
    }
    this.wsRegistered.push(reg);
  }

  /** `return reply` for the reason spelled out on {@link registerRoute} — a
   *  not-found handler serving an SPA fallback is a streaming body too. */
  setNotFound(handler: (request: HttpRequest) => Promise<HttpResponse> | HttpResponse): void {
    this.notFoundSet = true;
    this.onInstance((app) =>
      app.setNotFoundHandler(async (req: FastifyRequestLike, reply: FastifyReplyLike) => {
        const adapted = this.adaptRequest(req);
        const response = await handler(adapted);
        this.writeResponse(reply, response, adapted);
        return reply;
      }),
    );
  }

  setDefaultResponseHeaders(headers: Readonly<Record<string, string>>): void {
    this.defaultResponseHeaders = headers;
  }

  setErrorHandler(handler: (err: unknown, request: HttpRequest) => Promise<HttpResponse> | HttpResponse): void {
    // Only recorded, never re-registered: the app-level hook installed in the
    // constructor reads this field on every error, so it picks the handler up
    // the moment it is set.  Recording it is what makes errors thrown by our
    // route handlers — caught in registerRoute's try/catch, which never
    // reaches Fastify core — route through it too.
    this.userErrorHandler = handler;
  }

  setStreamFailureHandler(handler: (err: unknown, request: HttpRequest | undefined) => void): void {
    this.streamFailureHandler = handler;
  }

  async listen(host: string, port: number, serverOptions?: Partial<HttpServerOptionsType>): Promise<ServerBinding> {
    // First, because no construction can make it hold: on Deno a demand for a
    // client certificate would bind and verify nothing.
    if (serverOptions?.tls !== undefined) refuseUnenforcedClientCertificate(serverOptions.tls);
    // Fastify took its TLS material at construction or not at all; a `tls`
    // arriving here on an instance built without one cannot be applied, and
    // binding plain HTTP under it would be the silent failure #1522 refuses.
    if (serverOptions?.tls !== undefined && !this.terminatesTls) {
      throw new Error(
        'FastifyBackend: HttpServerOptions.tls is set, but this backend was constructed without TLS.  '
          + 'Fastify takes its certificate at construction: pass `fastifyFactoryOptions(serverOptions)` — or '
          + '`{ https: { cert, key }, http2 }` yourself — to `new FastifyBackend(...)`, or let the framework '
          + 'build the backend (leave useBackend unset), which does exactly that.',
      );
    }
    // So was the client-certificate half: an instance built without the demand
    // bound under one and answered a client that presented no certificate, and
    // one built with the demand but without its `ca` verified against the
    // runtime's default trust store instead of the `ca` the options name.
    if (
      serverOptions?.tls !== undefined
      && !verifiesClientsAlike(nodeTlsServerOptions(serverOptions.tls), this.constructedClientVerification ?? {})
    ) {
      throw new Error(
        'FastifyBackend: HttpServerOptions.tls verifies client certificates differently from the `https` this backend '
          + 'was constructed with — requestClientCert, rejectUnauthorized and ca have to match its requestCert, '
          + 'rejectUnauthorized and ca.  Fastify takes TLS at construction: pass `fastifyFactoryOptions(serverOptions)` '
          + 'to `new FastifyBackend(...)`, or let the framework build the backend (leave useBackend unset), which does '
          + 'exactly that.',
      );
    }
    // HTTP/2 is chosen at construction too.  The validator already refuses
    // `http2` without `tls`, so this is the instance built with a certificate
    // and nothing else: it would answer HTTP/1.1 over TLS where the setting
    // says HTTP/2 — the same silent partial as above.
    if (serverOptions?.http2 === true && !this.servesHttp2) {
      throw new Error(
        'FastifyBackend: HttpServerOptions.http2 is set, but this backend was constructed without HTTP/2.  '
          + 'Fastify chooses HTTP/2 at construction: pass `fastifyFactoryOptions(serverOptions)` — or '
          + '`{ https: { cert, key }, http2: true }` yourself — to `new FastifyBackend(...)`, or let the framework '
          + 'build the backend (leave useBackend unset), which does exactly that.',
      );
    }
    // Everything below reads the instance, so it is built here at the latest.
    await this.ready();
    // The body cap is a factory option too, and a set key this instance was
    // not built with would leave two caps on one server with nothing to say
    // which holds — refused, as `tls` is.  A hand-built `new FastifyBackend()`
    // carries the built-in 1 MiB, so it binds under an unset key or an equal
    // one and nothing else (#1488).
    const bodyLimit = this.app.initialConfig.bodyLimit;
    if (serverOptions?.maxContentLength !== undefined && serverOptions.maxContentLength !== bodyLimit) {
      throw new Error(
        `FastifyBackend: the server's max-content-length is ${serverOptions.maxContentLength} bytes `
          + `(${ConfigKeys.http.server.maxContentLength}, or withMaxContentLength in code), but this backend was `
          + `constructed with bodyLimit ${bodyLimit}.  Fastify takes its body limit at construction: pass `
          + '`fastifyFactoryOptions(serverOptions)` — or `{ bodyLimit }` yourself — to `new FastifyBackend(...)`, '
          + 'or let the framework build the backend (leave useBackend unset), which does exactly that.',
      );
    }
    // The header cap the same way, checked against what the server holds
    // rather than what the options said: a TLS instance built with the cap in
    // the `http` bag reads as capped and holds nothing, and its server says so
    // (`maxHeaderSize` undefined).  So does Deno's `node:http` shim, which
    // ignores the option — Fastify on Deno is not a supported pair, and there a
    // set key refuses rather than binds uncapped.
    const heldHeaderCap = (this.app.server as { maxHeaderSize?: number }).maxHeaderSize;
    if (serverOptions?.maxHeaderBytes !== undefined && serverOptions.maxHeaderBytes !== heldHeaderCap) {
      throw new Error(
        `FastifyBackend: the server's max-header-bytes is ${serverOptions.maxHeaderBytes} bytes `
          + `(${ConfigKeys.http.server.maxHeaderBytes}, or withMaxHeaderBytes in code), but the server this backend `
          + `built holds ${heldHeaderCap === undefined ? 'no header cap of its own' : `maxHeaderSize ${heldHeaderCap}`}.  `
          + 'Fastify takes it at construction: pass `fastifyFactoryOptions(serverOptions)` to `new FastifyBackend(...)` '
          + '— it puts maxHeaderSize in the `https` bag when TLS is on, the only one Fastify reads then — or let the '
          + 'framework build the backend (leave useBackend unset), which does exactly that.',
      );
    }
    if (this.wsRegistered.length > 0) {
      const plugin = await fastifyWebsocketLazy.get();
      // Await the register so the plugin's onRoute hook is installed
      // before we add the ws routes below.  (Awaiting does NOT lock the
      // route tree — routes can still be added after.)
      // `options` is forwarded to the underlying `ws` server; `maxPayload`
      // caps the transport frame size so an oversized frame is rejected at the
      // protocol level rather than buffered up to the `ws` 100 MiB default
      // first (security audit WS-3).  It is the widest frame any registered
      // route admits rather than the framework default, so the cap an
      // application configured — per route or in HOCON — is the one the
      // transport enforces (#373); the plugin is registered once for the whole
      // instance, so every route shares that single limit.
      await this.app.register(plugin, { options: { maxPayload: transportFrameCapOf(this.wsRegistered) } });
      for (const reg of this.wsRegistered) this.attachWebsocketRoute(reg);
    }
    // No not-found hook set: the framework's own 404 goes through the same
    // writer, so it carries the default headers — Fastify's would carry none
    // and echo the request path into its body (#1059).
    if (!this.notFoundSet) this.setNotFound(() => NOT_FOUND_RESPONSE);
    deferContinueUntilBodyRead(this.app.server as unknown as ContinueServer);
    const address = await this.app.listen({ host, port });
    // Fastify overrides two of the four on its own — `keepAliveTimeout` to
    // 72 s and `requestTimeout` to 0 (no bound) — so this is the write that
    // makes a configured policy the one that governs rather than Fastify's
    // opinion.  It runs after `listen` because these are re-read per
    // connection.  The body and header caps took at construction, and the
    // checks above made sure they are the ones asked for.  What took goes back
    // on the binding, for `bind()` to warn from — the header cap as held for
    // HTTP/1.1 only on an HTTP/2 listener whose runtime does not cap an
    // HTTP/2 stream's header list with it, which Node's does not.
    const headerCapOnEveryProtocol = !this.servesHttp2 || headerCapReachesHttp2Streams();
    const serverOptionsReport = serverOptionsReportOf(
      applyServerOptions(this.app.server as NodeHttpServerLike | undefined, serverOptions),
      serverOptions,
      headerCapOnEveryProtocol
        ? { maxHeaderBytes: true }
        : { maxHeaderBytes: false, heldForOneProtocol: { maxHeaderBytes: 'HTTP/1.1' } },
    );
    // Fastify returns "http://<host>:<port>".
    const match = /:(\d+)$/.exec(address);
    const actualPort = match ? parseInt(match[1]!, 10) : port;
    return {
      host,
      port: actualPort,
      serverOptionsReport,
      unbind: async (gracePeriodMs?: number) => {
        // `app.close()` waits for every in-flight request — and every
        // long-lived WebSocket connection — to drain.  Long-lived
        // sockets never drain on their own, so a server with even one
        // active WS client would hang `close()` forever (process
        // refuses to exit on Ctrl+C).  We give in-flight work a
        // bounded grace window, then force-close anything still
        // hanging on:
        //
        //   1. `server.closeAllConnections()` kills regular HTTP
        //      sockets (Node 18.2+ / Bun).  It does NOT touch
        //      sockets already upgraded to WebSocket — Node
        //      releases ownership of those at upgrade time.
        //   2. For Websockets we walk `fastify.websocketServer.clients`
        //      (populated by `@fastify/websocket`) and `terminate()`
        //      each one.  `terminate()` destroys the underlying TCP
        //      socket without sending a close frame — appropriate
        //      for shutdown where we're going down anyway.
        //
        // Both probes are best-effort: if no WS plugin is registered
        // `websocketServer` is undefined, and on Bun
        // `closeAllConnections` may also be unavailable.  After
        // forcing, `app.close()` resolves quickly and we return.
        const grace = drainWindowOf(gracePeriodMs);
        const server = (this.app as { server?: { closeAllConnections?: () => void; closeIdleConnections?: () => void } }).server;
        const wss = (this.app as { websocketServer?: { clients?: Iterable<{ terminate?: () => void }> } }).websocketServer;
        const closing = this.app.close();
        if (grace > 0) {
          let timer: ReturnType<typeof setTimeout> | null = null;
          const stopSweep = server
            ? closeIdleConnectionsWhileDraining(server)
            : () => {
                /* no server to sweep */
              };
          await Promise.race([
            closing,
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, grace);
              (timer as { unref?: () => void }).unref?.();
            }),
          ]);
          stopSweep();
          if (timer) clearTimeout(timer);
        }
        try {
          server?.closeAllConnections?.();
        } catch {
          /* best-effort */
        }
        if (wss?.clients) {
          for (const client of wss.clients) {
            try {
              client.terminate?.();
            } catch {
              /* best-effort */
            }
          }
        }
        // The listening socket is already closed (close() stops accepting
        // immediately); we've force-terminated remaining connections.  Wait
        // for `close()` to settle, but bound it — on Bun `close()` can hang
        // after WebSocket upgrades even once every socket is gone, which
        // would otherwise make `unbind()` (and shutdown) never resolve.
        await Promise.race([
          closing,
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 1000);
            (timer as { unref?: () => void }).unref?.();
          }),
        ]);
      },
    };
  }

  /**
   * The Fastify instance — built by {@link ready}, or by `listen()`; reached
   * before either, it throws rather than build one synchronously, since
   * `fastify` is imported on demand.
   */
  get fastify(): FastifyLike {
    return this.app;
  }

  private attachWebsocketRoute(reg: WebsocketRouteRegistration): void {
    // Use the `.get(url, { websocket: true }, handler)` shorthand: it is
    // the form @fastify/websocket wires reliably across runtimes (the
    // route-object `wsHandler` variant is not picked up on Bun).  The
    // handler receives the ws socket + request; preValidation replying
    // cancels the upgrade (auth-at-upgrade).
    (
      this.app as unknown as {
        get: (url: string, opts: unknown, handler: (socket: WebsocketPackageSocket, req: FastifyRequestLike) => void) => unknown;
      }
    ).get(
      reg.pattern,
      {
        websocket: true,
        preValidation: async (req: FastifyRequestLike, reply: FastifyReplyLike) => {
          const response = await reg.authorize(this.adaptRequest(req));
          if (response) this.writeResponse(reply, response);
        },
      },
      (socket: WebsocketPackageSocket, req: FastifyRequestLike) => {
        const adapted = this.adaptRequest(req);
        reg.onConnection(
          adapted,
          websocketPackageAdapter(socket, {
            remoteAddress: adapted.remoteAddress,
            preAttachBuffer: reg.preAttachBuffer,
          }),
        );
      },
    );
  }

  /* -------------------------------- Helpers ------------------------------- */

  /**
   * Install the app-level error hook once, at construction.
   *
   * Unconditional — not only when the application calls `withErrorHandler` —
   * because a body over `bodyLimit` never reaches a route and so is only
   * answerable here, and Fastify's own answer for it is a JSON envelope no
   * other backend emits (#357).  Normalising it needs the hook to be in place
   * even for an application that installed no error handler at all.
   *
   * Everything else without a user handler is handed straight back to Fastify:
   * re-sending the error object is the documented way to reach the default
   * serialiser, so a framework error that carries its own status keeps it
   * instead of being flattened into our generic 500 — which is what a server
   * that never asked for an error handler already got, since before this the
   * hook was only installed when one was set.
   */
  private installErrorHandler(app: FastifyLike): void {
    app.setErrorHandler(async (err: unknown, req: FastifyRequestLike, reply: FastifyReplyLike) => {
      if (isBodyTooLargeError(err)) {
        this.writeResponse(reply, PAYLOAD_TOO_LARGE_RESPONSE);
        return reply;
      }
      if (!this.userErrorHandler) {
        reply.send(err as Error);
        return reply;
      }
      // A user error handler may return any body shape, streams included, so
      // this path needs the same `return reply` as registerRoute.
      await this.emitError(reply, this.adaptRequest(req), err);
      return reply;
    });
  }

  private adaptRequest(req: FastifyRequestLike): HttpRequest {
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers[key] = value;
      else if (Array.isArray(value)) headers[key] = value.join(',');
    }
    const body = this.asBytes(req.body);
    // Fastify exposes the connecting peer as `req.ip` — that's the
    // canonical accessor that also respects the `trustProxy` config
    // when operators have wired it up.  Fall back to the raw socket
    // peer if `req.ip` isn't populated (e.g. inside a unit-test mock).
    // The cast is necessary because `FastifyRequestLike.ip` is typed as
    // `string` but can be missing in non-standard test doubles.
    const remoteAddress =
      (req as unknown as { ip?: string; socket?: { remoteAddress?: string } }).ip
      ?? (req as unknown as { socket?: { remoteAddress?: string } }).socket?.remoteAddress;
    // `req.url` is Fastify's RAW request target — query string included.
    // `HttpRequest.path` is contractually the bare pathname (see
    // `src/http/Types.ts`), which is what Express and Hono already report,
    // so split at the first `?`.  A pathname can never contain a literal
    // one (it is percent-encoded as `%3F`), and the parameters are in
    // `query` anyway.  Leaving the query in `path` made every consumer that
    // appends to it — the static-file directory redirect, the DevTools shell
    // redirect, the directory-listing heading — build a target with the
    // suffix landing inside the query instead of on the path.
    const queryStart = req.url.indexOf('?');
    const pathname = queryStart === -1 ? req.url : req.url.slice(0, queryStart);
    return {
      method: req.method as HttpRequest['method'],
      path: pathname,
      headers,
      query: (req.query as Record<string, string | string[] | undefined>) ?? {},
      params: (req.params as Record<string, string>) ?? {},
      body,
      ...(remoteAddress ? { remoteAddress } : {}),
    };
  }

  private asBytes(raw: unknown): Uint8Array | null {
    if (raw === null || raw === undefined) return null;
    if (raw instanceof Uint8Array) return raw;
    if (typeof raw === 'string') return new TextEncoder().encode(raw);
    if (typeof Buffer !== 'undefined' && raw instanceof Buffer) {
      return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    }
    return null;
  }

  /**
   * Write the server-wide defaults first — `reply.header` replaces, so
   * anything the response carries itself overwrites them.  Fastify lower-cases
   * header names, so the precedence holds regardless of the caller's spelling.
   */
  private applyDefaultResponseHeaders(reply: FastifyReplyLike): void {
    for (const [key, value] of Object.entries(this.defaultResponseHeaders)) reply.header(key, value);
  }

  private writeResponse(reply: FastifyReplyLike, response: HttpResponse, request?: HttpRequest): void {
    reply.status(response.status);
    this.applyDefaultResponseHeaders(reply);
    if (response.headers) for (const [key, value] of Object.entries(response.headers)) reply.header(key, value);
    if (response.contentType) reply.header('content-type', response.contentType);
    if (response.body === undefined || response.body === null) {
      reply.send();
      return;
    }
    if (typeof response.body === 'string') {
      if (!response.contentType && !response.headers?.['content-type']) reply.header('content-type', 'text/plain; charset=utf-8');
      reply.send(response.body);
      return;
    }
    if (response.body instanceof Uint8Array) {
      if (!response.contentType) reply.header('content-type', 'application/octet-stream');
      reply.send(Buffer.from(response.body));
      return;
    }
    if (typeof ReadableStream !== 'undefined' && response.body instanceof ReadableStream) {
      if (!response.contentType && !response.headers?.['content-type']) reply.header('content-type', 'application/octet-stream');
      reply.send(this.reportingCommittedFailure(reply, response.body, request));
      return;
    }
    // Plain object → JSON.
    if (!response.contentType) reply.header('content-type', 'application/json; charset=utf-8');
    reply.send(JSON.stringify(response.body));
  }

  /**
   * The stream body Fastify is handed, observed for a source failure after
   * the response was committed (#1829).
   *
   * Fastify decides on `res.headersSent` itself (`sendWebStream`'s
   * `onReadError`): before the first chunk is written a failure goes to the
   * app-level error hook, and so to `withErrorHandler`, like any other; after
   * it Fastify destroys the socket and logs through its own logger, which an
   * application usually has off.  Reporting on the same test keeps the two
   * paths disjoint — a failure reaches the error handler or the
   * stream-failure handler, never both.
   */
  private reportingCommittedFailure(
    reply: FastifyReplyLike,
    body: ReadableStream<Uint8Array>,
    request: HttpRequest | undefined,
  ): ReadableStream<Uint8Array> {
    return reportingSourceFailure(body.getReader(), (err) => {
      if (reply.raw.headersSent) this.streamFailureHandler?.(err, request);
    });
  }

  /**
   * Route a thrown error through the user's error handler when one is set
   * (falling back to the default mapping if that handler itself throws),
   * otherwise the default mapping.  Unifies the per-route catch with
   * Fastify's framework-level hook so both honour `withErrorHandler` —
   * matching how the Express and Hono backends already behave.
   */
  private async emitError(reply: FastifyReplyLike, request: HttpRequest, err: unknown): Promise<void> {
    if (this.userErrorHandler) {
      try {
        this.writeResponse(reply, await this.userErrorHandler(err, request), request);
        return;
      } catch (inner) {
        this.writeError(reply, inner);
        return;
      }
    }
    this.writeError(reply, err);
  }

  private writeError(reply: FastifyReplyLike, err: unknown): void {
    this.applyDefaultResponseHeaders(reply);
    if (err instanceof HttpError) {
      reply.status(err.status);
      if (err.headers) for (const [k, v] of Object.entries(err.headers)) reply.header(k, v);
      reply.send({ error: err.message, ...err.extra });
      return;
    }
    // No `message` field: an unhandled throw is not a client's business, and
    // its text routinely carries file paths, SQL fragments or driver internals.
    // Matches `defaultErrorResponse` in Route.ts, which the WebSocket-reject
    // and `fallback()` paths already use.  To surface or log the detail,
    // install `withErrorHandler` on the server builder.  The request id the
    // error log line names goes out with it (#1064).
    for (const [k, v] of Object.entries(requestIdHeadersOfError(err))) reply.header(k, v);
    reply.status(500).send({ error: 'Internal Server Error' });
  }
}
