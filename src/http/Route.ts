import { match } from 'ts-pattern';
import type { ActorSystem } from '../ActorSystem.js';
import { Config, isPlainObject, type ConfigObject } from '../config/Config.js';
import { ConfigKeys } from '../config/ConfigKeys.js';
import { validateAgainstSchema, type InferSchemaOutput, type StandardSchemaV1 } from './StandardSchema.js';
import { HttpError, type HttpMethod, type HttpRequest, type HttpResponse, Status } from './Types.js';
import type { WebsocketSocketAdapter } from './websocket/SocketAdapter.js';
import type { ResolvedWebsocketPolicy } from './websocket/WebsocketPolicy.js';
import { expandCors, resolveCorsPolicy } from './middleware/Cors.js';
import type { CorsOptionsType } from './middleware/CorsOptions.js';
// A cycle — `Timeout.ts` imports `configAwareMiddleware` from here — and a
// harmless one: neither module touches the other's bindings while it loads.
import { requestDeadlineOf } from './middleware/Timeout.js';
import { stripSurrounding } from '../util/StripCharacters.js';
import { isStreamedBodyRoute, resolveStreamedBody, type ResolvedStreamedBody, type StreamedBodyRoute } from './StreamedBody.js';
import type { StreamedBodyOptionsType } from './StreamedBodyOptions.js';
import { toStreamedRequest } from './StreamedRequestBody.js';

/**
 * A compiled HTTP route — the Route-DSL reduces to a list of these
 * (plus {@link CompiledWebsocketRoute}s), which the HTTP backend
 * registers in its native routing table.
 */
export type CompiledRoute = {
  readonly kind: 'http';
  readonly method: HttpMethod;
  readonly pattern: string;
  readonly handler: (request: HttpRequest) => Promise<HttpResponse> | HttpResponse;
  /** The longest `requestTimeout()` deadline wrapping the handler — see {@link EndpointDeadline}. */
  readonly requestDeadlineMs?: number;
  /**
   * Present on a `streamedBody()` route (#1868): the backend hands the handler
   * the body unread, held to this limit, instead of buffering it under the
   * server-wide cap.  Middleware wrapping keeps it — every fold spreads the
   * endpoint.
   */
  readonly streamedBody?: ResolvedStreamedBody;
};

/**
 * What every compiled endpoint records of the `requestTimeout()` around it
 * (#1487): the longest deadline among the ones that wrap it, in milliseconds,
 * or absent where none does.
 *
 * The longest and not the shortest, because the question is how long a
 * request on this endpoint can go without a byte before the framework
 * answers it — and nested deadlines each answer at their own, so the outer
 * one can be the last to.  `HttpExtension.bind` takes the longest over the
 * whole server: the Hono backend under Bun derives its idle timeout from it,
 * since Bun closes a connection whose handler has written nothing for that
 * long, and a `503` the server did not know was coming would not reach the
 * client.
 */
type EndpointDeadline = { readonly requestDeadlineMs?: number };

/**
 * Framework-owned entry point for one accepted WebSocket connection.
 * The backend never sees actors — it only hands us the upgrade request
 * and a normalised socket; the closure (built by the `websocket()`
 * directive) owns the codec, target ref and per-route policy.
 */
export type WebsocketConnectHandler = (system: ActorSystem, request: HttpRequest, socket: WebsocketSocketAdapter) => void;

/**
 * Resolve a WebSocket route's policy against a system's configuration —
 * route options > HOCON > built-in defaults.
 *
 * Carried on the route rather than hidden inside `connect` because the
 * *transport* needs the answer at bind time, one process-wide moment before
 * any connection exists, while `connect` only ever runs per connection.
 * `HttpExtension.bind` is where both the routes and the `ActorSystem` are in
 * scope, so that is the one place able to call this (#373).  Resolution is
 * memoised per route, so calling it at bind time and again on the first
 * connection yields the same object.
 */
export type WebsocketPolicyResolver = (system: ActorSystem) => ResolvedWebsocketPolicy;

/**
 * A compiled WebSocket route.  Occupies the `GET` verb at its pattern
 * (that's how the HTTP upgrade arrives).  `authorize` folds any
 * enclosing `withMiddleware(...)` — it runs once, against the upgrade
 * request, and returns `null` to accept or an {@link HttpResponse} to
 * reject the upgrade with a plain HTTP response.
 */
export type CompiledWebsocketRoute = {
  readonly kind: 'websocket';
  readonly method: 'GET';
  readonly pattern: string;
  readonly connect: WebsocketConnectHandler;
  readonly resolvePolicy: WebsocketPolicyResolver;
  readonly authorize: (request: HttpRequest) => Promise<HttpResponse | null>;
  /** The longest `requestTimeout()` deadline wrapping the upgrade check — see {@link EndpointDeadline}. */
  readonly requestDeadlineMs?: number;
};

/**
 * A compiled fallback — answers any request that matched no other route.
 * Wired to the backend's not-found hook at bind time (exactly one per
 * server), so unlike {@link CompiledRoute} it carries no method or pattern.
 */
export type CompiledFallback = {
  readonly kind: 'fallback';
  readonly handler: (request: HttpRequest) => Promise<HttpResponse> | HttpResponse;
  /** The longest `requestTimeout()` deadline wrapping the handler — see {@link EndpointDeadline}. */
  readonly requestDeadlineMs?: number;
};

/** A compiled endpoint: a plain HTTP route, a WebSocket route, or the fallback. */
export type CompiledEndpoint = CompiledRoute | CompiledWebsocketRoute | CompiledFallback;

/**
 * Per-request hook that runs around a handler.  Receives the request
 * and a `next()` thunk; either short-circuit by returning your own
 * response, or call `next()` and pass its result through (optionally
 * wrapped, decorated, or re-thrown).
 *
 * `next()` optionally takes a **replacement request** — pass one to
 * enrich what the handler (and any inner middleware) sees, e.g. to inject
 * a generated request id or a verified CSRF token as a header.  Omit the
 * argument to forward the request unchanged; the two forms are otherwise
 * identical, so existing `next()` call sites keep working.
 *
 * Examples (all shipped in `src/http/middleware/`):
 *   - `BearerTokenAuth({ tokens })` — checks `Authorization: Bearer`,
 *     short-circuits with 401 on mismatch.
 *   - `IpAllowlist({ allow })` — checks `remoteAddress` (or, with
 *     `trustedProxies` set, the client address resolved from the
 *     forwarded chain) against a CIDR list, short-circuits with 403
 *     if not allowed.
 *
 * Throwing `HttpError(status, message)` is the idiomatic short-circuit:
 * the global error handler catches it and emits the right response.
 */
export type Middleware = (
  request: HttpRequest,
  next: (request?: HttpRequest) => Promise<HttpResponse>,
) => Promise<HttpResponse> | HttpResponse;

/**
 * Node type emitted by DSL builders like `path(...)`, `get(...)`.  Internal
 * representation is a tree that knows how to flatten into CompiledRoutes.
 */
export type Route =
  | {
      readonly kind: 'terminal';
      readonly method: HttpMethod;
      readonly handler: (request: HttpRequest) => Promise<HttpResponse> | HttpResponse;
      /** A `streamedBody()` route's own options, resolved against HOCON when the tree compiles. */
      readonly streamedBody?: Partial<StreamedBodyOptionsType>;
    }
  | { readonly kind: 'path'; readonly segment: string; readonly child: Route }
  | { readonly kind: 'concat'; readonly routes: ReadonlyArray<Route> }
  | { readonly kind: 'middleware'; readonly middleware: Middleware; readonly child: Route }
  | {
      readonly kind: 'websocket';
      readonly connect: WebsocketConnectHandler;
      readonly resolvePolicy: WebsocketPolicyResolver;
      readonly authorize?: (request: HttpRequest) => HttpResponse | null;
    }
  | { readonly kind: 'fallback'; readonly handler: (request: HttpRequest) => Promise<HttpResponse> | HttpResponse }
  | { readonly kind: 'cors'; readonly options: Partial<CorsOptionsType>; readonly child: Route };

/** Compose several sibling routes (OR semantics — first matching wins). */
export function concat(...routes: Route[]): Route {
  return { kind: 'concat', routes };
}

/** Scope all child routes under a static path segment. */
export function path(segment: string, child: Route): Route {
  return { kind: 'path', segment: normalizeSegment(segment), child };
}

/** Scope under a path prefix that may capture dynamic segments. */
export function pathPrefix(segment: string, child: Route): Route {
  return { kind: 'path', segment: normalizeSegment(segment), child };
}

/**
 * Wrap every handler in `child`'s subtree with the given `Middleware`.
 * The middleware runs **before** the handler; it can short-circuit
 * (return without calling `next()`) or transform the response.
 *
 * Nesting composes outside-in: `withMiddleware(a, withMiddleware(b,
 * get(h)))` runs `a` first, then if it calls `next()`, `b` runs, and
 * if `b` calls `next()`, the handler `h` runs.
 *
 *     const protectedRoutes = withMiddleware(
 *       BearerTokenAuth({ tokens: [process.env.MGMT_TOKEN!] }),
 *       withMiddleware(
 *         IpAllowlist({ allow: ['10.0.0.0/8'] }),
 *         path('cluster', concat(
 *           path('down', post(handleDown)),
 *           path('leave', post(handleLeave)),
 *         )),
 *       ),
 *     );
 */
export function withMiddleware(middleware: Middleware, child: Route): Route {
  return { kind: 'middleware', middleware, child };
}

/* -------------------------- Config-aware middleware -------------------------- */

/**
 * Key of the hook a config-aware middleware carries (#1462, #1463).
 *
 * A middleware is built before any `ActorSystem` exists, so a factory like
 * `hsts()` has no configuration to merge — and unlike `cors()`, which is a
 * route node, a plain {@link Middleware} never saw the `config` that
 * {@link compile} threads down the tree.  The hook closes that gap without
 * changing what a middleware *is*: the value stays an ordinary
 * `(request, next)` function, and carries beside it the way to rebuild itself
 * once the configuration is known.
 *
 * Module-private for the reason {@link WEBSOCKET_ACCEPT} is: nothing outside
 * this file can name it, so nothing outside the framework can attach one.
 */
const MIDDLEWARE_RESOLUTION = Symbol('actor-ts.middleware-resolution');

/** What {@link compile} reads off a config-aware middleware. */
interface MiddlewareResolution {
  /** The HOCON block the middleware reads, e.g. `actor-ts.http.hsts`. */
  readonly block: string;
  /** The middleware with `config` merged in — route options > HOCON > built-in defaults. */
  resolve(config: Config | undefined): Middleware;
}

type ConfigAwareMiddleware = Middleware & { readonly [MIDDLEWARE_RESOLUTION]?: MiddlewareResolution };

/**
 * A middleware that finishes resolving against the system's configuration
 * when its route tree is compiled — `hsts()` against `actor-ts.http.hsts`,
 * `requestTimeout()` against `actor-ts.http.request-timeout`.
 *
 * `resolve` is the whole middleware: given the configuration (or `undefined`
 * when there is none), it merges, validates and returns the middleware that
 * runs.  {@link compile} calls it once per `withMiddleware` node, which is
 * where an invalid merge surfaces — from `bind()`, before the server listens.
 *
 * Called directly rather than through a compiled tree, the value resolves
 * with no configuration on its first request, which is what the factories did
 * at construction before the hook existed.  That is also what a middleware
 * wrapped in user code gets: `(request, next) => hsts()(request, next)` is a
 * new function without the hook, so compile cannot see what it wraps — which
 * is why {@link compileServerRoutes} reports a configured block that nothing
 * in the tree read.
 *
 * The hook is a non-enumerable property, so `Object.assign` and a spread do
 * not copy it — a wrapper built that way keeps its own behaviour instead of
 * being replaced by the middleware it copied from.
 */
export function configAwareMiddleware(block: string, resolve: (config: Config | undefined) => Middleware): Middleware {
  let standalone: Middleware | undefined;
  const middleware: Middleware = (request, next) => {
    standalone ??= resolve(undefined);
    return standalone(request, next);
  };
  const resolution: MiddlewareResolution = { block, resolve };
  Object.defineProperty(middleware, MIDDLEWARE_RESOLUTION, { value: resolution });
  return middleware;
}

/**
 * `middleware` with the configuration merged in, when it carries the hook;
 * itself otherwise.  The block of every hook resolved is recorded in
 * `resolvedBlocks` — what {@link compileServerRoutes} reports against.
 */
function resolveMiddleware(middleware: Middleware, config: Config | undefined, resolvedBlocks: Set<string>): Middleware {
  const resolution = (middleware as ConfigAwareMiddleware)[MIDDLEWARE_RESOLUTION];
  if (resolution === undefined) return middleware;
  resolvedBlocks.add(resolution.block);
  return resolution.resolve(config);
}

/** A block a framework middleware reads through the hook, and how bind() names it when nothing did. */
type ConfigAwareMiddlewareBlock = {
  readonly block: string;
  /** The factory a route tree places, as a reader would recognise it. */
  readonly middleware: string;
  /** What else could look like it should have read the block, and does not. */
  readonly note: string;
};

/**
 * Every block a config-aware framework middleware reads.  Listed here rather
 * than collected from the hooks, because the case worth reporting is the one
 * where no hook for the block is in the tree at all.
 */
const CONFIG_AWARE_MIDDLEWARE_BLOCKS: readonly ConfigAwareMiddlewareBlock[] = [
  {
    block: ConfigKeys.http.hsts.root,
    middleware: 'hsts()',
    note: 'The hsts field of securityHeaders(...) and of withSecurityHeaders(...) is code-only and never reads it.',
  },
  {
    block: ConfigKeys.http.requestTimeout.root,
    middleware: 'requestTimeout()',
    note:
      `It bounds a handler's answer; ${ConfigKeys.http.server.requestTimeout}, which bounds receiving the request, is a different key. `
      + `The Hono backend under Bun still derives its idle timeout from it while ${ConfigKeys.http.server.idleTimeout} is unset.`,
  },
  {
    block: ConfigKeys.http.jwt.root,
    middleware: 'JwtAuth()',
    note: 'No other middleware reads it: BearerTokenAuth and BasicAuth take their credentials in code.',
  },
];

/** A route tree compiled for one server, and the configuration nothing in it read. */
export type CompiledServerRoutes = {
  readonly endpoints: CompiledEndpoint[];
  /**
   * One message per block of {@link CONFIG_AWARE_MIDDLEWARE_BLOCKS} that the
   * deployment changed from what `reference.conf` ships while no middleware in
   * the tree resolved it.  `HttpExtension.bind` logs each as a warning.
   */
  readonly unreadConfiguration: readonly string[];
};

/**
 * {@link compile} for `HttpExtension.bind`: the same endpoints, plus a report
 * of every configured middleware block the tree left unread.
 *
 * The hook a config-aware middleware carries is lost to a function of the
 * caller's own around it — `(request, next) => hsts()(request, next)` — and
 * nothing about the wrapper shows that it holds one.  What does show is the
 * consequence: a block the deployment configured that no middleware read.
 * "Configured" means different from `reference.conf`, which ships the
 * built-in defaults, so a block set to exactly those loses nothing and is not
 * reported.  A report rather than an error: a tree with no `hsts()` at all is
 * also a server that legitimately sends no HSTS — an internal listener, or the
 * DevTools server, which binds through the same path.
 */
export function compileServerRoutes(route: Route, config: Config): CompiledServerRoutes {
  const resolvedBlocks = new Set<string>();
  const endpoints = compileNode(route, [], config, resolvedBlocks);
  const unreadConfiguration = CONFIG_AWARE_MIDDLEWARE_BLOCKS.filter(
    ({ block }) => !resolvedBlocks.has(block) && configuresBlock(config, block),
  ).map(
    ({ block, middleware, note }) =>
      `${block} is configured, but no ${middleware} in this route tree read it, so no middleware on this server applies it. `
      + `A ${middleware} wrapped in a function of your own is out of compile()'s sight and runs on its code options `
      + `and the built-in defaults: hand it to withMiddleware(...) as it is. ${note}`,
  );
  return { endpoints, unreadConfiguration };
}

/** Whether `config` sets `block` to anything but what `reference.conf` ships. */
function configuresBlock(config: Config, block: string): boolean {
  if (!config.hasPath(block)) return false;
  const reference = Config.loadReference();
  if (!reference.hasPath(block)) return true;
  // `getObject` refuses a scalar where the reference ships a block, and only
  // somebody's configuration can have put one there.
  let configured: ConfigObject;
  try {
    configured = config.getObject(block);
  } catch {
    return true;
  }
  return !sameConfigValue(configured, reference.getObject(block));
}

function sameConfigValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left)
      && Array.isArray(right)
      && left.length === right.length
      && left.every((item, index) => sameConfigValue(item, right[index]))
    );
  }
  if (!isPlainObject(left) || !isPlainObject(right)) return false;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length
    && keys.every((key) => Object.hasOwn(right, key) && sameConfigValue(left[key], right[key]))
  );
}

/**
 * Handler for {@link handleErrors}.  Receives the thrown value (an
 * {@link HttpError} or anything else) plus the request; return an
 * {@link HttpResponse} to handle it, or `null`/`undefined` to decline —
 * declining re-throws so an outer `handleErrors` (or, failing that, the
 * backend's default mapping) takes over.
 */
export type ExceptionHandler = (
  err: unknown,
  request: HttpRequest,
) => Promise<HttpResponse | null | undefined> | HttpResponse | null | undefined;

/**
 * Scope an exception handler over `child`'s subtree — the akka-http
 * `ExceptionHandler` analogue, implemented as sugar over a `middleware`
 * node so it inherits handler-wrapping (and the WebSocket authorize fold)
 * for free.
 *
 * The handler sees the ORIGINAL thrown value — e.g. the `HttpError`
 * instance with its `status` / `extra` / `headers` — because DSL-level
 * wrappers run strictly before any backend's default error mapping.
 * Handlers nest outside-in like {@link withMiddleware}: the innermost
 * `handleErrors` gets first refusal, and returning `null` delegates
 * outward.  Placed around a `withMiddleware(...)` node it also catches
 * that middleware's throws (e.g. an auth 401).
 *
 *     handleErrors(
 *       (err) => err instanceof NotFoundError ? complete(Status.NotFound, ...) : null,
 *       path('users', concat(...)),
 *     )
 */
export function handleErrors(handler: ExceptionHandler, child: Route): Route {
  const middleware: Middleware = async (request, next) => {
    try {
      return await next();
    } catch (err) {
      const recovered = await handler(err, request);
      if (recovered !== null && recovered !== undefined) return recovered;
      throw err; // declined → escalate to the next enclosing handler / default
    }
  };
  return { kind: 'middleware', middleware, child };
}

/**
 * Answer any request that matched no other route — the server-global
 * not-found handler expressed in the DSL.  Wired to the backend's
 * not-found hook at bind time, so it is method-agnostic (it also answers
 * unmatched OPTIONS/HEAD) and MUST sit at the root of the tree: a fallback
 * scoped under `path()` / `pathPrefix()` is rejected at compile time,
 * because a server has exactly one not-found handler.  At most one
 * `fallback()` per server.  It still composes with
 * `withMiddleware()` / `handleErrors()`, which wrap its handler like any
 * other, so a fallback can carry security headers or its own recovery.
 *
 *     concat(
 *       path('api', apiRoutes),
 *       fallback((request) => completeJson(Status.NotFound, { error: 'no route', path: request.path })),
 *     )
 */
export function fallback(handler: (request: HttpRequest) => Promise<HttpResponse> | HttpResponse): Route {
  return { kind: 'fallback', handler };
}

function normalizeSegment(s: string): string {
  return stripSurrounding(s, '/');
}

/* -------------------------- Method combinators ---------------------------- */

/** A handler that receives the request with its body already read — every route's, unless it opts out. */
type BufferedHandler = (request: HttpRequest) => Promise<HttpResponse> | HttpResponse;

function methodRoute(method: HttpMethod, handler: BufferedHandler): Route {
  return { kind: 'terminal', method, handler };
}

/**
 * A method route whose handler is either a plain one or a `streamedBody()`
 * route (#1868).  The streamed one compiles to a terminal like any other: its
 * handler is wrapped to build the `StreamedHttpRequest` out of the request the
 * innermost middleware passed on, and its options ride along to be resolved
 * once the tree compiles.
 */
function bodyMethodRoute(method: HttpMethod, handler: BufferedHandler | StreamedBodyRoute): Route {
  if (!isStreamedBodyRoute(handler)) return methodRoute(method, handler);
  const streamed = handler.handler;
  return {
    kind: 'terminal',
    method,
    handler: (request) => streamed(toStreamedRequest(request)),
    streamedBody: handler.options,
  };
}

export const get = (h: BufferedHandler): Route => methodRoute('GET', h);
/** A POST route — a plain handler, or `streamedBody(…)` for a body read as a stream. */
export const post = (h: BufferedHandler | StreamedBodyRoute): Route => bodyMethodRoute('POST', h);
/** A PUT route — a plain handler, or `streamedBody(…)` for a body read as a stream. */
export const put = (h: BufferedHandler | StreamedBodyRoute): Route => bodyMethodRoute('PUT', h);
/** A DELETE route — a plain handler, or `streamedBody(…)` for a body read as a stream. */
export const del = (h: BufferedHandler | StreamedBodyRoute): Route => bodyMethodRoute('DELETE', h);
/** A PATCH route — a plain handler, or `streamedBody(…)` for a body read as a stream. */
export const patch = (h: BufferedHandler | StreamedBodyRoute): Route => bodyMethodRoute('PATCH', h);
export const head = (h: BufferedHandler): Route => methodRoute('HEAD', h);
export const options = (h: BufferedHandler): Route => methodRoute('OPTIONS', h);

/* ------------------------- Convenience responses -------------------------- */

/** Shorthand for `{ status, body }`.  `body` may be a string, object, or bytes. */
export function complete(status: number, body?: HttpResponse['body'], headers?: Record<string, string>): HttpResponse {
  return { status, body: body ?? null, headers };
}

/** JSON response with `application/json`.  Shortcut for the 99% case. */
export function completeJson(status: number, body: unknown, headers?: Record<string, string>): HttpResponse {
  return { status, body: body as object, headers, contentType: 'application/json; charset=utf-8' };
}

/** Plain-text response. */
export function completeText(status: number, body: string, headers?: Record<string, string>): HttpResponse {
  return { status, body, headers, contentType: 'text/plain; charset=utf-8' };
}

/**
 * Characters that must never reach a `location` header.  Two distinct
 * reasons, both measured on Bun and Node:
 *
 *   - CR / LF / NUL are already refused by both runtimes at header-write
 *     time, so checking here only trades an opaque 500 (`TypeError` /
 *     `ERR_INVALID_CHAR`) for a 400 that names the reason.
 *   - TAB is **accepted** by both — and browsers strip TAB, CR and LF from
 *     a URL before parsing it.  So a target that hides a TAB inside
 *     `javascript:` survives the wire intact and arrives at the browser as
 *     a working scheme.  That is why this runs before the scheme check,
 *     which searches the raw string and would never see it.
 *
 * VT and DEL land in between (Node refuses them, `fetch` Headers accept
 * them), so the class spans all of C0 plus DEL instead of enumerating a
 * split that is a runtime detail.
 *
 * C1 (U+0080–U+009F) is in the class as well (#1057).  Both runtimes accept
 * it in a header value and write it as a raw Latin-1 byte, and it falls
 * between the two checks otherwise: `trimStart()` in the same-origin check
 * strips ECMAScript whitespace, which C1 is not, so `\u0085//evil.example`
 * was neither trimmed into a protocol-relative target nor refused.  Whether
 * a browser or an intermediary strips that byte before parsing was not
 * measured; the boundary is drawn so the answer does not matter.
 */
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f-\x9f]/;

/** A scheme per RFC 3986 §3.1 — its presence means the target is absolute. */
const SCHEME_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/** Guard shared by both redirect helpers — an origin-agnostic wire check. */
function assertHeaderSafeTarget(url: string): void {
  if (CONTROL_CHARACTERS.test(url)) {
    throw new HttpError(Status.BadRequest, 'redirect target contains control characters');
  }
}

/**
 * Reject a redirect target that would take the browser off this origin.
 *
 * Classification mirrors what a browser does *before* parsing: leading
 * whitespace is ignored and backslashes read as slashes, so `/\evil.example`
 * and `\\evil.example` are protocol-relative exactly like `//evil.example`.
 * The normalised form is only used to decide — the caller's original string
 * is what gets emitted.
 *
 * The messages deliberately do not echo the offending target: reflecting
 * attacker-supplied input back into a response is the family of bug this
 * check exists to prevent.
 */
function assertSameOriginTarget(url: string): void {
  const candidate = url.trimStart().replaceAll('\\', '/');
  if (candidate.startsWith('//')) {
    throw new HttpError(
      Status.BadRequest,
      'redirect target is protocol-relative and leaves this origin — use redirectExternal() if that is intended',
    );
  }
  if (SCHEME_PREFIX.test(candidate)) {
    throw new HttpError(
      Status.BadRequest,
      'redirect target is an absolute URL and leaves this origin — use redirectExternal() if that is intended',
    );
  }
}

/**
 * Redirect to a **same-origin** target — helper around `Status.Found`.
 *
 * Only relative references pass (`/dashboard`, `../up`, `?q=1`, `#top`);
 * an absolute URL, a protocol-relative `//host` target, or a control
 * character throws `HttpError(400)`.  That default is the point: the
 * target is very often a request parameter, and the `?next=` pattern with
 * no validation is the textbook open redirect — a phishing link bounces a
 * freshly authenticated victim to a look-alike host (#125).  A framework
 * cannot force handlers to validate, so the helper they already reach for
 * validates instead.
 *
 * Use {@link redirectExternal} when leaving the origin is the intent.
 */
export function redirect(url: string, status: number = Status.Found): HttpResponse {
  // An empty `location` sends the browser back to the URL it asked for — a
  // loop, never what a caller meant, so it is refused like any bad target
  // (#1056).
  if (url.trim() === '') throw new HttpError(Status.BadRequest, 'redirect target is empty');
  assertHeaderSafeTarget(url);
  assertSameOriginTarget(url);
  return { status, headers: { location: url }, body: null };
}

/**
 * Marks a response {@link redirectExternal} built — the per-route opt-in the
 * server's off-origin redirect guard honours (#1056).  A symbol key survives
 * the object spread every decorating middleware performs, as the WebSocket
 * accept mark does, and module-private so no handler can claim it for a
 * response built by hand.
 */
const EXTERNAL_REDIRECT = Symbol('actor-ts.external-redirect');

/** A response carrying the external-redirect mark. */
type ExternalRedirectResponse = HttpResponse & { readonly [EXTERNAL_REDIRECT]: true };

/** Whether `response` was built by {@link redirectExternal}.  @internal */
export function isExplicitExternalRedirect(response: HttpResponse): boolean {
  return (response as Partial<ExternalRedirectResponse>)[EXTERNAL_REDIRECT] === true;
}

/** The statuses whose `location` a browser follows. */
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/** The `location` a redirect status carries, matched case-insensitively, or `undefined`.  @internal */
export function redirectLocationOf(status: number, headers: Readonly<Record<string, string>> | undefined): string | undefined {
  if (!REDIRECT_STATUSES.has(status) || headers === undefined) return undefined;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === 'location') return value;
  }
  return undefined;
}

/**
 * The origin a `location` sends a browser to, as the browser reads it: leading
 * whitespace ignored, backslashes read as slashes, relative references
 * resolved against `requestHost`.  `null` for a target no browser would land
 * on this origin with — a control character, a non-HTTP scheme, a value no
 * URL parser accepts.  @internal
 */
export function redirectTargetOrigin(
  location: string,
  requestHost: string,
): { readonly host: string; readonly origin: string } | null {
  if (CONTROL_CHARACTERS.test(location)) return null;
  const candidate = location.trimStart().replaceAll('\\', '/');
  let target: URL;
  try {
    target = new URL(candidate, `http://${requestHost}`);
  } catch {
    return null;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return null;
  return { host: target.host.toLowerCase(), origin: target.origin };
}

/**
 * Redirect to a target that may leave this origin — the audited opt-in to
 * {@link redirect}'s same-origin rule.
 *
 * Being a separate function is the whole design: `grep redirectExternal`
 * enumerates every deliberate off-origin hop in a codebase, which a
 * boolean tucked into a third argument never could.  Pass a constant or a
 * value you allowlisted yourself — **never** a raw request parameter,
 * which is precisely the open redirect {@link redirect} refuses.
 *
 * Control characters are still rejected: those are a header-injection
 * vector, not a question of origin.
 */
export function redirectExternal(url: string, status: number = Status.Found): HttpResponse {
  assertHeaderSafeTarget(url);
  const response: ExternalRedirectResponse = { status, headers: { location: url }, body: null, [EXTERNAL_REDIRECT]: true };
  return response;
}

/** Rejection — throw to short-circuit to a 4xx/5xx. */
export function reject(status: number, message: string, extra?: Record<string, unknown>): never {
  throw new HttpError(status, message, extra);
}

/**
 * The framework's default error→response mapping: an {@link HttpError}
 * becomes its status + `{ error, ...extra }` JSON (carrying any custom
 * `headers`); anything else becomes a generic 500 that deliberately does
 * NOT echo the thrown message.  Kept in one place so the WebSocket
 * upgrade-reject path and the `fallback()` wrapper map errors identically.
 */
export function defaultErrorResponse(err: unknown): HttpResponse {
  if (err instanceof HttpError) {
    return { status: err.status, headers: err.headers, body: { error: err.message, ...(err.extra ?? {}) } };
  }
  return { status: Status.InternalServerError, body: { error: 'Internal Server Error' } };
}

/* ------------------------------- Compilation ----------------------------- */

/**
 * Marks a response as *the* "proceed with the upgrade" sentinel.  A symbol
 * key is what makes the mark survive the object spread every decorating
 * middleware performs (`{ ...response, headers: merged }` copies own
 * enumerable symbol properties), so acceptance can be read structurally
 * rather than by reference identity.
 *
 * Module-private and unforgeable on purpose: nothing outside this file can
 * name the symbol, so no handler or middleware can mint a response that
 * claims to be an accepted upgrade (#757).
 */
const WEBSOCKET_ACCEPT = Symbol('actor-ts.websocket-accept');

/** A response carrying the accept mark — the shape {@link isWebsocketAccept} reads. */
type WebsocketAcceptResponse = HttpResponse & { readonly [WEBSOCKET_ACCEPT]: true };

/**
 * Sentinel returned by a WS route's inner `authorize` to mean "proceed with
 * the upgrade".  Middleware that calls `next()` and returns the result —
 * untouched, or decorated with headers via the usual spread — accepts;
 * anything else rejects the upgrade with that response.
 *
 * Frozen so the mark cannot be deleted in place; the spread that copies it
 * onto a decorated response produces an ordinary mutable object, which is
 * fine — forging one still requires the symbol.
 */
const WEBSOCKET_ACCEPT_SENTINEL: WebsocketAcceptResponse = Object.freeze({
  status: 101,
  body: null,
  [WEBSOCKET_ACCEPT]: true as const,
});

/**
 * Read acceptance off a middleware's return value.
 *
 * Both halves are required.  The mark alone would accept a response that a
 * middleware spread the sentinel into and then *overrode* the status on —
 * a deliberate answer, not a pass-through — and `status === 101` alone
 * would accept any response a handler happened to build with that status.
 * Requiring both means only a response descended from this file's sentinel,
 * with the protocol-switch status intact, counts as "proceed"; everything
 * else stays a rejection, which keeps the fail-closed direction the
 * identity check had.
 */
function isWebsocketAccept(response: HttpResponse): boolean {
  return (
    (response as Partial<WebsocketAcceptResponse>)[WEBSOCKET_ACCEPT] === true
    && response.status === WEBSOCKET_ACCEPT_SENTINEL.status
  );
}

/**
 * Flatten a Route tree into the list of concrete endpoint registrations.
 *
 * `config` is the seam that lets a route *directive* read the system's
 * configuration (#878).  A route tree is built before any `ActorSystem`
 * exists, so a directive that wants a HOCON default has nowhere to read one
 * — the websocket node solved that for itself by deferring behind a
 * {@link WebsocketPolicyResolver} the backend calls with the system in hand,
 * but a directive whose whole job finishes at compile time (`cors()`
 * synthesises routes) has no later moment to defer to.  Compile time is that
 * moment, and `HttpExtension.bind` is where both the tree and the system are
 * in scope, so it passes `system.config` down.
 *
 * A plain middleware reaches it the same way once it carries the hook
 * {@link configAwareMiddleware} attaches: the `middleware` arm resolves it
 * against `config` before folding it in (#1462, #1463).
 *
 * Optional, and stays optional: `compile` is a public export, and a caller
 * compiling a tree without a system gets the pre-#878 behaviour — built-in
 * defaults and whatever the route named in code.  `bind()` compiles through
 * {@link compileServerRoutes} instead, which also reports the configuration
 * the tree left unread.
 */
export function compile(route: Route, prefix: string[] = [], config?: Config): CompiledEndpoint[] {
  return compileNode(route, prefix, config, new Set());
}

/** {@link compile}'s recursion, carrying the blocks the middleware it resolved read. */
function compileNode(
  route: Route,
  prefix: string[],
  config: Config | undefined,
  resolvedBlocks: Set<string>,
): CompiledEndpoint[] {
  return match(route)
    .with({ kind: 'terminal' }, (r): CompiledEndpoint[] => [
      {
        kind: 'http',
        method: r.method,
        pattern: buildPattern(prefix),
        handler: r.handler,
        ...(r.streamedBody === undefined ? {} : { streamedBody: resolveStreamedBody(r.streamedBody, config) }),
      },
    ])
    .with({ kind: 'websocket' }, (r): CompiledEndpoint[] => {
      // Innermost gate: a route-level upgrade check (the CSWSH Origin
      // allowlist from `websocket({ allowedOrigins })`) if the node
      // carries one, else accept unconditionally.  Enclosing
      // withMiddleware() nodes fold their checks around this below.
      const gate = r.authorize;
      return [
        {
          kind: 'websocket',
          method: 'GET',
          pattern: buildPattern(prefix),
          connect: r.connect,
          resolvePolicy: r.resolvePolicy,
          authorize: gate
            ? async (request): Promise<HttpResponse | null> => gate(request)
            : async (): Promise<HttpResponse | null> => null,
        },
      ];
    })
    .with({ kind: 'path' }, (r) => compileNode(r.child, [...prefix, r.segment], config, resolvedBlocks))
    .with({ kind: 'concat' }, (r) => r.routes.flatMap((child) => compileNode(child, prefix, config, resolvedBlocks)))
    .with({ kind: 'fallback' }, (r): CompiledEndpoint[] => {
      if (prefix.length > 0) {
        throw new Error(
          'fallback() must sit at the root of the route tree — the not-found '
            + 'handler is server-global, so a fallback scoped under path()/'
            + 'pathPrefix() is not supported.',
        );
      }
      return [{ kind: 'fallback', handler: r.handler }];
    })
    .with({ kind: 'middleware' }, (r): CompiledEndpoint[] => {
      // A config-aware middleware is resolved here, once per node and before
      // its subtree compiles, so one merged-and-validated value serves all
      // three fold sites below — and an invalid merge fails the compile, which
      // inside bind() means before the server listens (#1462, #1463).
      const middleware = resolveMiddleware(r.middleware, config, resolvedBlocks);
      // Read off the resolved value, which is the only one that knows it.
      const deadline = longerDeadline(requestDeadlineOf(middleware));
      // Compile the subtree, then fold the middleware in.  For HTTP
      // children it wraps the handler (nested middlewares stack
      // outside-in).  For WebSocket children it folds into `authorize`:
      // the middleware runs once, against the upgrade request.
      return compileNode(r.child, prefix, config, resolvedBlocks).map((c): CompiledEndpoint => {
        if (c.kind === 'http') {
          return { ...c, ...deadline(c), handler: wrapHandler(middleware, c.handler) };
        }
        if (c.kind === 'fallback') {
          // A fallback under middleware: wrap its handler the same way
          // (the fallback stays root-scoped — middleware doesn't add a
          // path prefix, so the compile-time root guard still holds).
          return { ...c, ...deadline(c), handler: wrapHandler(middleware, c.handler) };
        }
        const inner = c.authorize;
        const authorize = async (request: HttpRequest): Promise<HttpResponse | null> => {
          try {
            const response = await middleware(
              request,
              async (override?: HttpRequest) => (await inner(override ?? request)) ?? WEBSOCKET_ACCEPT_SENTINEL,
            );
            // Structural: the middleware returned something descended from
            // the sentinel → accept.  That covers both passing it through
            // untouched and decorating it (`securityHeaders()`, `hsts()`,
            // `requestId()`, … all spread, which carries the mark), which a
            // reference-identity check refused (#757).  Any other response
            // — a short-circuit, or a replacement built from scratch — is
            // the middleware answering the request itself → reject the
            // upgrade with it.
            //
            // Headers a decorator added to the sentinel are dropped on the
            // accept path: `null` means "proceed" and the backend writes the
            // handshake response itself, so there is nowhere to put them.
            // Nothing is lost that reached the wire before — the decorated
            // sentinel used to be a *rejection*.
            return isWebsocketAccept(response) ? null : response;
          } catch (err) {
            // A deliberate HttpError is the middleware refusing the upgrade
            // with its own status — answered here, as it always was.  Any
            // other throw is a failure, and it is rethrown so that
            // `HttpExtension` logs it before answering the redacted 500:
            // there is no logger in scope here, and answering it here left
            // the error text nowhere at all (#1065), the hole #130 closed
            // for `fallback()`.
            if (err instanceof HttpError) return defaultErrorResponse(err);
            throw err;
          }
        };
        return { ...c, ...deadline(c), authorize };
      });
    })
    .with({ kind: 'cors' }, (r) =>
      expandCors(compileNode(r.child, prefix, config, resolvedBlocks), resolveCorsPolicy(r.options, config)),
    )
    .exhaustive();
}

/**
 * The {@link EndpointDeadline} an endpoint carries once `middlewareDeadlineMs`
 * wraps it: the longer of that and what it already records.  Nothing when the
 * middleware holds no deadline, so the endpoint keeps what it has — an absent
 * field stays absent rather than becoming an own `undefined`.
 */
function longerDeadline(middlewareDeadlineMs: number | undefined): (endpoint: EndpointDeadline) => EndpointDeadline {
  if (middlewareDeadlineMs === undefined) return () => ({});
  return (endpoint) => ({ requestDeadlineMs: Math.max(endpoint.requestDeadlineMs ?? 0, middlewareDeadlineMs) });
}

function wrapHandler(
  middleware: Middleware,
  handler: (request: HttpRequest) => Promise<HttpResponse> | HttpResponse,
): (request: HttpRequest) => Promise<HttpResponse> {
  return async (request: HttpRequest): Promise<HttpResponse> => {
    // `next(override?)` lets a middleware replace the request the handler
    // (and any inner middleware) sees — the override threads through the
    // stacked wraps because each wrap's `handler` is the next-inner one.
    const next = async (override?: HttpRequest): Promise<HttpResponse> => Promise.resolve(handler(override ?? request));
    return Promise.resolve(middleware(request, next));
  };
}

function buildPattern(segments: string[]): string {
  const cleaned = segments
    .flatMap((s) => s.split('/'))
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (cleaned.length === 0) return '/';
  return '/' + cleaned.join('/');
}

/* ------------------------ Parameter convenience ---------------------------- */

/**
 * Extract a query parameter as a string, or undefined.  Array-valued params
 * (e.g. `?x=1&x=2`) return the first value.
 *
 * Only the request's own parameters answer.  The query is a record of the
 * names the client sent, so a name it did not send is absent, never a member
 * the record inherits, such as `constructor` or `toString`.
 *
 * **Given a schema, the value is validated and coerced** (#693): the schema
 * sees what the one-argument form returns — the first value, or `undefined`
 * when the parameter is absent, so optionality is the schema's to state — and
 * the answer is its output, e.g. a number from `z.coerce.number().int()`.  A
 * rejection is a 400 whose issues start with the parameter's name.
 */
export function queryParam<S extends StandardSchemaV1>(
  request: HttpRequest,
  name: string,
  schema: S,
): Promise<InferSchemaOutput<S>>;
export function queryParam(request: HttpRequest, name: string): string | undefined;
export function queryParam(request: HttpRequest, name: string, schema?: StandardSchemaV1): unknown {
  const raw = rawQueryParam(request, name);
  if (schema === undefined) return raw;
  return validateAgainstSchema(schema, raw, `query parameter "${name}"`, [name]);
}

function rawQueryParam(request: HttpRequest, name: string): string | undefined {
  if (!Object.hasOwn(request.query, name)) return undefined;
  const value = request.query[name];
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return value[0];
  return value;
}

/**
 * Extract a path parameter (guaranteed present by the pattern).  Only the
 * request's own parameters answer, as for {@link queryParam}: a name the
 * pattern never bound is missing, whatever the record inherits.
 *
 * **Given a schema, the value is validated and coerced** (#693), as for
 * {@link queryParam}: `await pathParam(request, 'id', z.uuid())`.  A missing
 * parameter is still the route's bug — a 500, before any schema runs — and a
 * rejected one is the client's 400.
 */
export function pathParam<S extends StandardSchemaV1>(
  request: HttpRequest,
  name: string,
  schema: S,
): Promise<InferSchemaOutput<S>>;
export function pathParam(request: HttpRequest, name: string): string;
export function pathParam(request: HttpRequest, name: string, schema?: StandardSchemaV1): unknown {
  if (schema === undefined) return requiredPathParam(request, name);
  // Inside the async function, so the schema form rejects on a missing
  // parameter too, instead of throwing past the caller's `await`.
  return (async () => validateAgainstSchema(schema, requiredPathParam(request, name), `path parameter "${name}"`, [name]))();
}

function requiredPathParam(request: HttpRequest, name: string): string {
  const value = Object.hasOwn(request.params, name) ? request.params[name] : undefined;
  if (value === undefined) throw new HttpError(500, `Missing path parameter "${name}"`);
  return value;
}
