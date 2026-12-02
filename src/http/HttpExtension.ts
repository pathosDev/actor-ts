import { readFileSync } from 'node:fs';
import { match } from 'ts-pattern';
import type { ActorSystem } from '../ActorSystem.js';
import { Config, ConfigError } from '../config/Config.js';
import { ConfigKeys } from '../config/ConfigKeys.js';
import { rejectRetiredLeaves, type RetiredLeaves } from '../config/RetiredKeys.js';
import { CoordinatedShutdownId, Phases } from '../CoordinatedShutdown.js';
import { extensionId, type Extension, type ExtensionId } from '../Extension.js';
import type { Logger } from '../Logger.js';
import { mergeOptions, stripUndefined } from '../util/OptionsMerge.js';
import { randomUuid } from '../util/RandomString.js';
import type { HttpServerBackend, ListenerProtocol, ServerBinding, ServerOptionsReport } from './backend/HttpServerBackend.js';
import type { NativeHttpBackendOptionsType } from './backend/NativeHttpBackendOptions.js';
import { DEFAULT_HTTP_SHUTDOWN_GRACE_PERIOD_MS } from './Constants.js';
import { MAX_TIMER_DELAY_MS } from '../util/Constants.js';
import { HttpClient } from './HttpClient.js';
import type { HttpClientOptions, HttpClientOptionsType, HttpRedirectMode } from './HttpClientOptions.js';
import {
  DEFAULT_HTTP_SERVER_HEADER_TIMEOUT_MS,
  DEFAULT_HTTP_SERVER_HTTP2,
  DEFAULT_HTTP_SERVER_REQUEST_TIMEOUT_MS,
  HttpServerOptionsValidator,
} from './HttpServerOptions.js';
import type { HttpServerOptions, HttpServerOptionsType, HttpTlsOptionsType } from './HttpServerOptions.js';
import { rememberRequestIdOfError, requestIdOf, requestIdOfError, type RequestIdCorrelation } from './middleware/RequestId.js';
import { DEFAULT_REQUEST_ID_HEADER } from './middleware/RequestIdOptions.js';
import { resolveSecurityHeaders } from './middleware/SecurityHeaders.js';
import type { SecurityHeadersOptions } from './middleware/SecurityHeadersOptions.js';
import { configuredRequestDeadlineMs } from './middleware/Timeout.js';
import {
  compileServerRoutes,
  defaultErrorResponse,
  isExplicitExternalRedirect,
  redirectLocationOf,
  redirectTargetOrigin,
  type Route,
} from './Route.js';
import { FALLBACK_ROUTE_LABEL, instrumentRequest } from './HttpInstrumentation.js';
import { HttpError, Status, type HttpRequest, type HttpResponse } from './Types.js';
import { ConnectionTracker, trackSocket } from './websocket/ConnectionWiring.js';

export interface ServerBuilder {
  /** Override the default native backend (or use Fastify / Express / Hono). */
  useBackend(backend: HttpServerBackend): ServerBuilder;
  /**
   * Security response headers for **this whole server**, stamped by the
   * backend onto every response it writes — including the error, not-found
   * and WebSocket upgrade-reject paths that never flow back through a
   * middleware, and the throw short-circuits that skip one.
   *
   * Left alone, a server sends `X-Content-Type-Options: nosniff` and nothing
   * else: it is the only header of the bundle that cannot change how an
   * existing application is embedded, framed or referred to.  Passing
   * options opts into the **full** {@link securityHeaders} bundle — its own
   * defaults included, so `X-Frame-Options: DENY` and
   * `Cross-Origin-Resource-Policy: same-origin` come along and will break
   * iframes and cross-origin embedding if that is how the app is used.
   * `false` turns the mechanism off entirely.
   *
   * A response's own header always wins, whatever is configured here.
   * Requires a backend that supports `setDefaultResponseHeaders` (all
   * shipped backends do).
   */
  withSecurityHeaders(options: SecurityHeadersOptions | false): ServerBuilder;
  /**
   * Last-resort handler for errors that escape every route-level
   * `handleErrors(...)`, plus backend-internal errors (body-parse
   * failures, etc.).  Overrides the framework's default 500 mapping; if
   * it throws, the default mapping still applies.  Requires a backend
   * that supports `setErrorHandler` (all shipped backends do).
   */
  withErrorHandler(handler: (err: unknown, request: HttpRequest) => Promise<HttpResponse> | HttpResponse): ServerBuilder;
  /**
   * Origins a redirect from **this whole server** may send the browser to
   * (#1056).  A 301/302/303/307/308 whose `location` resolves to another
   * origin than the request's is refused with the generic 500 — whether
   * `redirect()` built it, a handler wrote the header itself, or an
   * `HttpError` carries it — unless `redirectExternal()` built that response
   * (the per-route opt-in) or its origin is named here.
   *
   * Each entry is an origin, `scheme://host[:port]` with no path, compared
   * exactly: `https://pay.example` does not admit `http://pay.example`.
   * `['*']` is the explicit opt-out and admits every target.  Throws an
   * `Error` on an entry that is not an http(s) origin.
   */
  withAllowedRedirectOrigins(origins: ReadonlyArray<string>): ServerBuilder;
  /**
   * Connection-level bounds for **this whole server** — the idle window of a
   * keep-alive connection and of an HTTP/2 session, the header and request
   * receive deadlines, a ceiling on concurrent connections, and caps on a
   * request's body and header block.  They belong to the listening socket
   * rather than to a route, so they are resolved once here and handed to the
   * backend — before it is built, for the caps a server takes at construction.
   *
   * This is the explicit layer over `actor-ts.http.server`: a field named here
   * wins, a field left unset falls through to HOCON and then to the built-in
   * default.  Four ship no built-in default at all — leaving `idleTimeoutMs`,
   * `maxConnections`, `maxContentLength` and `maxHeaderBytes` unset keeps
   * whatever the backend chose, which is not a number any layer could name.
   *
   * Not every backend can honour every field: `applyServerOptions` in
   * `backend/HttpServerBackend.ts` carries the per-runtime table.  The Hono
   * backend reaches all of them on Node, `idleTimeoutMs` alone under Bun, and
   * none under Deno, whose `Deno.serve` exposes no knob for any.
   *
   * Under Bun, `idleTimeoutMs` is `Bun.serve`'s own `idleTimeout` and means
   * something wider than a keep-alive window: **whole-connection inactivity**,
   * so a handler that writes nothing for that long, a long poll or a sparse SSE
   * stream is cut too.  It is rounded up to whole seconds and checked on a 4 s
   * sweep that can close a connection up to one sweep early, and a value past
   * 255 s fails `bind()`.  Unset, it is not Bun's own 10 s but one derived from
   * the server's longest request deadline — 36 s for the built-in 30 s — so a
   * `requestTimeout()` 503 is written before the connection is cut (#1487).
   *
   * What a backend could not hold is not silent: it reports what it installed,
   * the binding `bind()` returns carries that report as `serverOptionsReport`,
   * and a field set here or in HOCON that the report says holds nothing is
   * named in one warning at `bind()`, after the bound line.
   */
  withServerOptions(options: HttpServerOptions): ServerBuilder;
  /** Register the full route tree and bind.  Returns the ServerBinding. */
  bind(routes: Route): Promise<ServerBinding>;
}

/**
 * System-wide HTTP extension — entry point for the routing DSL and the
 * shared HttpClient.  Every ActorSystem gets one HttpClient and a factory
 * for HTTP servers.  The default server backend is the built-in native one;
 * swap it per server via `builder.useBackend(new FastifyBackend())`.
 */
export class HttpExtension implements Extension {
  /**
   * Shared HTTP client — uses the global fetch, on the limits from
   * `actor-ts.http.client` (30 s deadline, 8 MiB response ceiling by
   * default).  For different limits use {@link newClient} rather than
   * mutating this one: it is shared by every actor in the system, so raising a
   * bound for one integration would raise it for all of them.
   */
  readonly client: HttpClient;

  /**
   * Fire-and-forget request via the shared client.
   *
   * Assigned here rather than as a field initializer because it reads
   * {@link client}, which now reads config and so cannot be built before the
   * constructor has its system.  Class fields initialize *before* a parameter
   * property is assigned, so a `client` field initializer that reached for
   * `this.system` would find `undefined`.
   */
  readonly singleRequest: HttpClient['singleRequest'];

  constructor(private readonly system: ActorSystem) {
    this.client = this.newClient();
    this.singleRequest = this.client.singleRequest.bind(this.client);
  }

  /**
   * A client of your own, layered over the `actor-ts.http.client` defaults.
   *
   * The seam exists because the limits are per-client and deliberately strict:
   * an integration that legitimately downloads a large export, or that talks
   * to an endpoint slower than the default deadline, needs its own bounds
   * without loosening the ones every other caller inherits.  Per-request
   * overrides (`maxResponseBytes`, `timeoutMs`) cover the one-off case; this
   * covers a whole integration; HOCON covers the fleet.
   *
   * Precedence is the project's usual explicit > HOCON > built-in, so an
   * operator can raise the floor for a deployment without a code change, and
   * an integration that names a bound still wins over them.
   */
  newClient(options?: HttpClientOptions): HttpClient {
    return new HttpClient(
      mergeOptions<HttpClientOptionsType>(
        {},
        readHttpClientOptionsFromConfig(this.system.config),
        (options ?? {}) as Partial<HttpClientOptionsType>,
      ),
    );
  }

  /** Start building a new server scope.  Call `bind(routes)` to start it. */
  newServerAt(host: string, port: number): ServerBuilder {
    let backend: HttpServerBackend | null = null;
    let errorHandler: ((err: unknown, request: HttpRequest) => Promise<HttpResponse> | HttpResponse) | null = null;
    // `undefined` is "never configured" and must stay distinguishable from
    // `false`: the backends ship with their own default header set, so an
    // untouched builder has to leave it alone rather than overwrite it.
    let securityHeadersOptions: SecurityHeadersOptions | false | undefined;
    let serverOptions: HttpServerOptions | undefined;
    let redirectPolicy: RedirectPolicy = SAME_ORIGIN_ONLY;
    const system = this.system;
    return {
      useBackend(b: HttpServerBackend): ServerBuilder {
        backend = b;
        return this;
      },
      withServerOptions(options: HttpServerOptions): ServerBuilder {
        serverOptions = options;
        return this;
      },
      withSecurityHeaders(options: SecurityHeadersOptions | false): ServerBuilder {
        securityHeadersOptions = options;
        return this;
      },
      withErrorHandler(handler: (err: unknown, request: HttpRequest) => Promise<HttpResponse> | HttpResponse): ServerBuilder {
        errorHandler = handler;
        return this;
      },
      withAllowedRedirectOrigins(origins: ReadonlyArray<string>): ServerBuilder {
        redirectPolicy = redirectPolicyOf(origins);
        return this;
      },
      async bind(routes: Route): Promise<ServerBinding> {
        // Resolved first, and once: this is the only place the explicit layer
        // and a system to read config from are both in scope.  It has to
        // precede the backend, not merely `listen()`, because Fastify takes
        // TLS and HTTP/2 as *factory* options — a backend built here without
        // them could not be retrofitted at `listen()` (#1522).  Validating
        // here also moves an OptionsError from a malformed policy to bind()
        // rather than to the first connection that trips the bound, which is
        // where a configuration error belongs.  The two layers are kept apart
        // as well as merged: what the deployment set in each is what the
        // warning about an inert bound names, after `listen()`.
        const explicitServerOptions = (serverOptions ?? {}) as Partial<HttpServerOptionsType>;
        const configuredServerOptions = readHttpServerOptionsFromConfig(system.config);
        const resolvedServerOptions = mergeOptions<HttpServerOptionsType>(
          {
            headerTimeoutMs: DEFAULT_HTTP_SERVER_HEADER_TIMEOUT_MS,
            requestTimeoutMs: DEFAULT_HTTP_SERVER_REQUEST_TIMEOUT_MS,
            http2: DEFAULT_HTTP_SERVER_HTTP2,
          },
          configuredServerOptions,
          explicitServerOptions,
        );
        new HttpServerOptionsValidator().validate(resolvedServerOptions);
        // The native backend is the built-in default for an unset key (#413).
        // The config is not consulted at all when `useBackend` named one, so an
        // unknown name in a file the explicit layer overrides is never an error.
        const active: HttpServerBackend =
          backend
          ?? (await createHttpBackend(
            readHttpBackendFromConfig(system.config) ?? 'native',
            resolvedServerOptions,
            system.config,
          ));
        // The one place a route tree and an ActorSystem are both in scope, so
        // the one place a directive with a HOCON layer can be resolved (#878),
        // and a config-aware middleware with it (#1462).
        const { endpoints: compiled, unreadConfiguration } = compileServerRoutes(routes, system.config);
        const httpRoutes = compiled.filter((r) => r.kind === 'http');
        const wsRoutes = compiled.filter((r) => r.kind === 'websocket');
        const fallbacks = compiled.filter((r) => r.kind === 'fallback');

        const streamedRoutes = httpRoutes.filter((r) => r.streamedBody !== undefined);
        if (streamedRoutes.length > 0 && active.streamsRequestBodies !== true) {
          throw new Error(
            `HTTP backend "${active.name}" does not support streamedBody() routes (${streamedRoutes.map((r) => `${r.method} ${r.pattern}`).join(', ')}).`,
          );
        }

        if (wsRoutes.length > 0 && typeof active.registerWebSocket !== 'function') {
          throw new Error(`HTTP backend "${active.name}" does not support websocket() routes.`);
        }

        // Reject duplicate / conflicting patterns up front — clearer than
        // the backend's own boot-time error, and it catches the WS-vs-GET
        // collision (a WS route occupies the GET verb at its pattern).
        //
        // The HTTP-vs-HTTP pass belongs here, and not only in the backends,
        // because only Fastify's router rejects a repeated method+pattern
        // today: Express and Hono replay their registrations in insertion
        // order and answer with the first that matches, so `concat()`
        // argument order would quietly decide which of an auth-guarded route
        // and an unguarded twin is reachable — a security boundary nobody
        // reads argument order as.  Deciding it here makes the answer the
        // same on every backend (#759).
        const wsPatterns = new Set<string>();
        for (const route of wsRoutes) {
          if (wsPatterns.has(route.pattern)) {
            throw new Error(`Duplicate websocket() route for pattern "${route.pattern}".`);
          }
          wsPatterns.add(route.pattern);
        }
        const httpEndpoints = new Set<string>();
        for (const route of httpRoutes) {
          if (route.method === 'GET' && wsPatterns.has(route.pattern)) {
            throw new Error(`Route conflict: GET ${route.pattern} collides with a websocket() route on the same path.`);
          }
          const endpoint = `${route.method} ${route.pattern}`;
          if (httpEndpoints.has(endpoint)) {
            throw new Error(
              `Route conflict: ${endpoint} is declared more than once — a duplicate `
                + 'would resolve by declaration order, so one route would silently '
                + 'shadow the other.',
            );
          }
          httpEndpoints.add(endpoint);
        }

        // Wrap each HTTP route's handler with a request log + timing.
        // Done at the DSL level so backends don't need a Logger
        // reference — every backend gets the same per-request debug
        // line uniformly.
        for (const route of httpRoutes) {
          active.registerRoute({
            method: route.method,
            pattern: route.pattern,
            ...(route.streamedBody === undefined ? {} : { streamedBody: route.streamedBody }),
            handler: async (request: HttpRequest): Promise<HttpResponse> => {
              const start = Date.now();
              system.log.debug(`[http] ${request.method} ${request.path}`);
              try {
                // A refused redirect is the answer the client gets, so it is
                // decided inside the instrumented call and is what the
                // route's metrics and span record (#656).
                const out = await instrumentRequest(system, request, route.pattern, () =>
                  answerGuarded(system.log, request, redirectPolicy, () => route.handler(request)),
                );
                system.log.debug(`[http] ${request.method} ${request.path} → ${out.status} (${Date.now() - start} ms)`);
                return out;
              } catch (err) {
                // Records the id against `err` too: rethrown untouched, so an
                // error handler gets the value the handler threw, and the
                // backend's generic 500 writes the id its line names (#1064).
                logRouteFailure(system.log, request, err, Date.now() - start);
                throw err;
              }
            },
          });
        }

        // WebSocket routes: every accepted socket flows through the
        // shared ConnectionTracker so unbind() can close it — otherwise
        // a long-lived socket keeps the server's close() pending forever.
        //
        // The policy is resolved here rather than left to the first
        // connection because this is the only place that holds both the
        // routes and the system whose config they resolve against, and the
        // backend needs `maxFrameBytes` one moment earlier than that — at
        // listen(), to size the runtime's own payload limit (#373).
        // Resolution is memoised per route, so the connections still see the
        // very same policy object.  It also moves an `OptionsError` from a
        // malformed policy to bind() instead of the first upgrade, which is
        // where a configuration error belongs.
        const tracker = new ConnectionTracker();
        for (const route of wsRoutes) {
          const policy = route.resolvePolicy(system);
          active.registerWebSocket!({
            pattern: route.pattern,
            maxFrameBytes: policy.maxFrameBytes,
            preAttachBuffer: {
              maxFrames: policy.maxPreAttachFrames,
              maxBytes: policy.maxPreAttachBytes,
            },
            // A throw out of the upgrade's middleware gets the line an HTTP
            // route's throw gets, and the 500 names its request id (#1065).
            // The compiled fold answers a deliberate HttpError itself and
            // rethrows the rest to here, the one place holding the logger;
            // the backend never sees a rejection.
            authorize: async (request: HttpRequest): Promise<HttpResponse | null> => {
              const start = system.clock.now();
              try {
                return await route.authorize(request);
              } catch (err) {
                const correlation = logRouteFailure(system.log, request, err, system.clock.now() - start);
                return correlation === undefined ? defaultErrorResponse(err) : internalServerErrorWith(correlation);
              }
            },
            onConnection: (request, socket) => {
              system.log.debug(`[ws] upgrade ${request.path}`);
              route.connect(system, request, trackSocket(tracker, socket));
            },
          });
        }

        // Fallback (not-found) route — at most one, wired to the backend's
        // method-agnostic not-found hook.  Wrap it like the per-route
        // handlers (debug log + default error mapping on throw).
        if (fallbacks.length > 1) {
          throw new Error('Multiple fallback() routes registered — a server has exactly one not-found handler.');
        }
        if (fallbacks.length === 1) {
          if (typeof active.setNotFound !== 'function') {
            throw new Error(`HTTP backend "${active.name}" does not support fallback() routes (no setNotFound hook).`);
          }
          const fb = fallbacks[0]!;
          active.setNotFound(async (request: HttpRequest): Promise<HttpResponse> => {
            const start = Date.now();
            system.log.debug(`[http] (fallback) ${request.method} ${request.path}`);
            try {
              return await instrumentRequest(system, request, FALLBACK_ROUTE_LABEL, () =>
                answerGuarded(system.log, request, redirectPolicy, async () => fb.handler(request)),
              );
            } catch (err) {
              // This branch answers with `defaultErrorResponse` instead of
              // re-throwing, so nothing downstream ever sees the error — the
              // log below is the only place it can survive at all.
              const correlation = logRouteFailure(system.log, request, err, Date.now() - start);
              return correlation === undefined ? defaultErrorResponse(err) : internalServerErrorWith(correlation);
            }
          });
        }

        // Server-wide response headers.  Only pushed when the builder was
        // actually configured — see the declaration of the local above.
        if (securityHeadersOptions !== undefined) {
          if (typeof active.setDefaultResponseHeaders !== 'function') {
            throw new Error(
              `HTTP backend "${active.name}" does not support withSecurityHeaders (no setDefaultResponseHeaders hook).`,
            );
          }
          active.setDefaultResponseHeaders(
            securityHeadersOptions === false ? {} : resolveSecurityHeaders(securityHeadersOptions),
          );
        }

        // Server-wide error handler.  Backends consult it before their
        // default mapping and fall back to that mapping if it throws.
        if (errorHandler) {
          if (typeof active.setErrorHandler !== 'function') {
            throw new Error(`HTTP backend "${active.name}" does not support withErrorHandler (no setErrorHandler hook).`);
          }
          active.setErrorHandler(errorHandler);
        }
        // A stream body that fails once its response is committed can no
        // longer be answered by anyone; the log line is all that is left of it.
        active.setStreamFailureHandler?.((err, request) => {
          const where = request ? `${request.method} ${request.path}` : 'a response';
          system.log.error(
            `[http] ${where}: the response body stream failed after the response was committed; the connection was closed`,
            err,
          );
        });

        // The longest a handler on this server may take before the framework
        // answers it 503: the configured deadline, raised to the longest
        // requestTimeout() compiled into the routes, so it holds for every
        // route and not only for those at the configured value.  Handed over
        // beside the policy rather than as a field of it — no layer can set
        // it — for the Hono backend under Bun, whose idle timeout cuts a
        // silent handler and is derived from this when unset (#1487).
        const requestDeadlineMs = compiled.reduce(
          (longest, endpoint) => Math.max(longest, endpoint.requestDeadlineMs ?? 0),
          configuredRequestDeadlineMs(system.config),
        );
        const raw = await active.listen(host, port, { ...resolvedServerOptions, requestDeadlineMs });
        // Wrap `unbind` so it's idempotent — both the auto-registered
        // CoordinatedShutdown task and any manual caller can invoke it
        // safely; subsequent calls return the in-flight/resolved promise
        // from the first.  On unbind we also close then hard-terminate
        // live WebSocket sockets so the backend's close() can complete.
        let unbindOnce: Promise<void> | null = null;
        const shutdownTaskName = `http-unbind-${raw.host}:${raw.port}`;
        // Read once at bind time, not per unbind: the shutdown path is the
        // caller that never passes one, and it must not depend on config
        // being reachable while the system is already tearing down.
        // An unset key — a config built without the reference layer — drains
        // for the built-in window, never for none (#997).
        const configuredGracePeriodMs =
          readHttpShutdownGracePeriodFromConfig(system.config) ?? DEFAULT_HTTP_SHUTDOWN_GRACE_PERIOD_MS;
        const drainTaskName = `http-drain-${raw.host}:${raw.port}`;
        const binding: ServerBinding = {
          host: raw.host,
          port: raw.port,
          serverOptionsReport: raw.serverOptionsReport,
          unbind(gracePeriodMs?: number): Promise<void> {
            // A grace past what a host timer holds would end the drain after
            // about 1 ms and force-close every connection (#1764).
            if (gracePeriodMs !== undefined && gracePeriodMs > MAX_TIMER_DELAY_MS) {
              return Promise.reject(
                new RangeError(
                  `unbind(gracePeriodMs): ${gracePeriodMs} ms is more than MAX_TIMER_DELAY_MS `
                    + `(${MAX_TIMER_DELAY_MS} ms), which a host timer cannot hold`,
                ),
              );
            }
            if (!unbindOnce) {
              unbindOnce = (async () => {
                const backendUnbind = raw.unbind(gracePeriodMs ?? configuredGracePeriodMs);
                tracker.closeAll(1001, 'server shutting down');
                tracker.terminateAll();
                await backendUnbind;
                // The tasks are named after the address, so leaving them
                // behind made re-binding that address impossible: the
                // next `bind()` collided with a task for a server that
                // no longer exists.
                const shutdown = system.extension(CoordinatedShutdownId);
                shutdown.removeTask(Phases.ServiceUnbind, shutdownTaskName);
                shutdown.removeTask(Phases.ServiceRequestsDone, drainTaskName);
              })();
            }
            return unbindOnce;
          },
        };
        // Auto-register with CoordinatedShutdown so an operator-triggered
        // shutdown (SIGTERM, cluster-leave, etc.) closes the server before the
        // rest of the pipeline tears down the system, in the two phases that
        // exist for it (#997): `service-unbind` stops accepting — the task
        // starts the unbind and returns, so the phase does not hold the
        // pipeline for the drain — and `service-requests-done` waits for the
        // requests in flight, up to the grace period.  Readiness has gone
        // 503 a phase earlier (see HealthCheckExtension).  Opt out with
        // `actor-ts.coordinated-shutdown.auto-register-tasks`.
        const shutdown = system.extension(CoordinatedShutdownId);
        shutdown.addFrameworkTask(Phases.ServiceUnbind, shutdownTaskName, () => {
          // The rejection is reported by the drain task, which awaits the
          // same promise.
          binding.unbind().catch(() => {
            /* reported in service-requests-done */
          });
        });
        shutdown.addFrameworkTask(Phases.ServiceRequestsDone, drainTaskName, () => binding.unbind());
        // And with the system, whatever form its end takes (#1897).  The two
        // tasks above run only inside the pipeline, which a plain
        // `terminate()` does not start unless run-by-actor-system-terminate
        // says so — and then the listener outlived its system: it went on
        // answering with handlers whose actors were gone, and its socket held
        // the process open.  A termination prelude runs after a bare
        // `terminate()` and at the end of the pipeline alike, before the
        // actors stop, so an in-flight request still finds them inside the
        // grace period.  `unbind` is idempotent: under the pipeline this
        // joins the unbind its tasks already started.
        system._beforeTerminate(() => binding.unbind());
        system.log.info(`HTTP server bound on ${binding.host}:${binding.port} (${active.name})`);
        system.log.debug(`[http] ${httpRoutes.length} route(s) + ${wsRoutes.length} websocket route(s) registered`);
        // After the bound line, so the warning names the port actually taken.
        for (const warning of unreadConfiguration) system.log.warn(`[http] ${binding.host}:${binding.port}: ${warning}`);
        // The same place and prefix for the other kind of "configured but not
        // in effect", so an operator reading a bind sees one shape for both.
        const inertServerOptions = inertServerOptionsWarning(
          active.name,
          raw.serverOptionsReport,
          explicitServerOptions,
          configuredServerOptions,
        );
        if (inertServerOptions !== undefined) {
          system.log.warn(`[http] ${binding.host}:${binding.port}: ${inertServerOptions}`);
        }
        const idleTimeoutShortOfDeadline = idleTimeoutHeldAtCeilingWarning(
          active.name,
          raw.serverOptionsReport,
          requestDeadlineMs,
        );
        if (idleTimeoutShortOfDeadline !== undefined) {
          system.log.warn(`[http] ${binding.host}:${binding.port}: ${idleTimeoutShortOfDeadline}`);
        }
        const idleTimeoutCutsBeforeDeadline = idleTimeoutEarliestCutWarning(
          active.name,
          raw.serverOptionsReport,
          resolvedServerOptions.idleTimeoutMs,
          requestDeadlineMs,
        );
        if (idleTimeoutCutsBeforeDeadline !== undefined) {
          system.log.warn(`[http] ${binding.host}:${binding.port}: ${idleTimeoutCutsBeforeDeadline}`);
        }
        return binding;
      },
    };
  }
}

/**
 * Record a throw that escaped every `handleErrors(...)`, on the way to the
 * response the client will actually get.
 *
 * The level split is the point.  An `HttpError` is a response the handler
 * *chose* — a 404, a 401 — and its message is mapped straight into the body,
 * so it is ordinary traffic and belongs on the same debug line as a success.
 * Anything else becomes the generic 500 that deliberately withholds the
 * thrown text (#130), because that text routinely carries file paths, SQL
 * fragments or driver internals.  Redaction only works if the detail
 * survives on the server, and at `debug` it did not: nothing runs at debug
 * in production, so a redacted 500 was the sole trace of the failure
 * anywhere.  Hence `error`, and the error value itself — the `Logger`
 * contract passes it through to the sink, which is what preserves a stack.
 *
 * Every such line names a request id, and the generic 500 carries the same
 * one, so the caller holds the key to the log line (#1064).  It is the id
 * the innermost `requestId()` middleware assigned, when one ran — that is
 * the id the failing handler saw, and with `trustIncoming: false` not the
 * one the caller sent.  Failing that, the caller's own `x-request-id`, which
 * `requestIdOf` bounds to a well-formed id first: a raw client string on a
 * log line can forge records with an embedded newline.  Failing that, a
 * fresh one.  The id is recorded against the thrown value, so an error
 * handler further out reads the same one with `requestIdOfError`.
 *
 * Returns that id for a non-`HttpError` throw, and `undefined` for an
 * `HttpError`, whose response is the handler's own.
 */
function logRouteFailure(log: Logger, request: HttpRequest, err: unknown, elapsedMs: number): RequestIdCorrelation | undefined {
  if (err instanceof HttpError) {
    log.debug(`[http] ${request.method} ${request.path} → ${err.status} (${elapsedMs} ms)`);
    return undefined;
  }
  const correlation = requestIdOfError(err) ?? {
    headerName: DEFAULT_REQUEST_ID_HEADER,
    id: requestIdOf(request) ?? randomUuid(),
  };
  rememberRequestIdOfError(err, correlation);
  log.error(
    `[http] ${request.method} ${request.path} → 500 after ${elapsedMs} ms [${correlation.headerName}=${correlation.id}]`,
    err,
  );
  return correlation;
}

/** Which off-origin redirect targets a server admits (#1056). */
type RedirectPolicy = {
  /** `withAllowedRedirectOrigins(['*'])` — the explicit opt-out. */
  readonly allowAny: boolean;
  /** Exact `URL.origin` strings a redirect may leave for. */
  readonly origins: ReadonlySet<string>;
};

/** The default: a redirect stays on the request's origin unless `redirectExternal()` built it. */
const SAME_ORIGIN_ONLY: RedirectPolicy = { allowAny: false, origins: new Set() };

/**
 * Validate and normalise `withAllowedRedirectOrigins` input.  An entry has to
 * be an http(s) origin and nothing more: a path in it would suggest a prefix
 * rule the exact origin comparison does not implement.
 */
function redirectPolicyOf(origins: ReadonlyArray<string>): RedirectPolicy {
  if (origins.includes('*')) return { allowAny: true, origins: new Set() };
  const normalised = new Set<string>();
  for (const entry of origins) {
    let parsed: URL | null = null;
    try {
      parsed = new URL(entry);
    } catch {
      /* reported below */
    }
    if (
      parsed === null
      || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      || parsed.origin !== entry.replace(/\/$/, '').toLowerCase()
    ) {
      throw new Error(
        `withAllowedRedirectOrigins: "${entry}" is not an origin — give scheme://host[:port] with no path, `
          + 'for example "https://payments.example", or "*" to admit every target.',
      );
    }
    normalised.add(parsed.origin);
  }
  return { allowAny: false, origins: normalised };
}

/**
 * `handle`'s answer, with an off-origin redirect — returned or thrown as an
 * `HttpError` — replaced by the generic 500 {@link refusesRedirect} logs.
 * Any other throw propagates unchanged.
 */
async function answerGuarded(
  log: Logger,
  request: HttpRequest,
  policy: RedirectPolicy,
  handle: () => Promise<HttpResponse> | HttpResponse,
): Promise<HttpResponse> {
  try {
    const answer = await handle();
    return refusesRedirect(log, request, answer, policy) ? redirectRefusedResponse() : answer;
  } catch (err) {
    if (err instanceof HttpError && refusesRedirect(log, request, err, policy)) return redirectRefusedResponse();
    throw err;
  }
}

/**
 * Whether the server refuses `response` as an off-origin redirect (#1056),
 * logging the refusal if so.
 *
 * Runs on what the route tree produced, so a `location` written by hand
 * (`complete(Status.Found, null, { location })`), one a thrown `HttpError`
 * carries, and a `fallback()` answer are checked alike — `redirect()` alone
 * guarded only the targets it built.  A target leaves the origin when the
 * browser would resolve it to another host than the request's; a scheme
 * change on the same host is not an open redirect and passes.  A target no
 * browser could land on this origin with (`javascript:`, a control
 * character, an unparsable value) counts as leaving it.
 *
 * The line names the request and the status, never the target: the target
 * is very often attacker-supplied, and a log line is no place to paste it.
 */
function refusesRedirect(
  log: Logger,
  request: HttpRequest,
  response: Pick<HttpResponse, 'status' | 'headers'>,
  policy: RedirectPolicy,
): boolean {
  const location = redirectLocationOf(response.status, response.headers);
  if (location === undefined || policy.allowAny) return false;
  if (isExplicitExternalRedirect(response as HttpResponse)) return false;
  const requestHost = (request.headers['host'] ?? request.headers[':authority'] ?? UNKNOWN_REQUEST_HOST).toLowerCase();
  const target = redirectTargetOrigin(location, requestHost);
  if (target !== null && (target.host === requestHost || policy.origins.has(target.origin))) return false;
  log.error(
    `[http] ${request.method} ${request.path} → 500: refused a ${response.status} off-origin redirect `
      + '— build it with redirectExternal() or name its origin in withAllowedRedirectOrigins(...) if it is intended',
  );
  return true;
}

/**
 * Stands in for a request that names no host (HTTP/1.0).  A relative target
 * still resolves against it and passes; an absolute one can never match it.
 */
const UNKNOWN_REQUEST_HOST = 'request-host.invalid';

/** The generic 500 a refused redirect turns into — it carries no `location`. */
function redirectRefusedResponse(): HttpResponse {
  return { status: Status.InternalServerError, body: { error: 'Internal Server Error' } };
}

/** The generic 500 of {@link defaultErrorResponse}, carrying the id its log line names. */
function internalServerErrorWith(correlation: RequestIdCorrelation): HttpResponse {
  return {
    status: Status.InternalServerError,
    headers: { [correlation.headerName]: correlation.id },
    body: { error: 'Internal Server Error' },
  };
}

/** A field of a {@link ServerOptionsReport} that is also a field of the policy — one an operator can set. */
type ReportedServerOption = keyof ServerOptionsReport & keyof HttpServerOptionsType;

/**
 * The fields a {@link ServerOptionsReport} speaks for, each beside the HOCON
 * leaf an operator would search for — the name the warning gives them, since
 * it is the one spelling that is the same whichever layer set the value.
 */
const SERVER_OPTION_LEAVES: ReadonlyArray<readonly [ReportedServerOption, string]> = [
  ['idleTimeoutMs', ConfigKeys.http.server.idleTimeout],
  ['headerTimeoutMs', ConfigKeys.http.server.headerTimeout],
  ['requestTimeoutMs', ConfigKeys.http.server.requestTimeout],
  ['maxConnections', ConfigKeys.http.server.maxConnections],
  ['maxContentLength', ConfigKeys.http.server.maxContentLength],
  ['maxHeaderBytes', ConfigKeys.http.server.maxHeaderBytes],
];

/**
 * The one warning `bind()` logs for connection bounds the deployment set and
 * the backend reports holding nothing, or `undefined` when there are none.
 *
 * It exists because the alternative was silence: `max-connections` set for the
 * Hono backend under Bun — where `Bun.serve` hands back no server to install it
 * on — bound a server that took every connection, and nothing said so.
 *
 * **Set** means what the deployment chose, decided per field by the layer that
 * wins it.  A field named in `withServerOptions` is set, except an `Infinity`
 * cap, which is the code-side spelling of leaving the cap unset.  Below that, a
 * HOCON leaf is set when its value differs from what `reference.conf` ships —
 * the rule the unread-middleware warning applies, for the same reason:
 * `header-timeout` and `request-timeout` ship a value, so every resolved policy
 * carries them, and a value equal to the shipped one configures exactly what
 * leaving it out does.  Warned about, they would fire on every Hono-on-Bun bind
 * over a choice nobody made, and an operator who writes the shipped number by
 * hand gets the same server and the same silence as one who does not.
 *
 * **One warning per bind, naming every leaf**, rather than one per leaf: it is
 * one fact about one server — this backend cannot hold these here — and the
 * remedy is the same for all of them.
 *
 * **A bound that holds for one protocol is named apart** from one that holds
 * nothing.  On an HTTP/2 listener some bounds reach only one of the two
 * protocols it speaks — `idle-timeout` and `request-timeout` only HTTP/2 under
 * Bun, `max-header-bytes` only HTTP/1.1 under Node — and the report lists them
 * in {@link ServerOptionsReport.heldForOneProtocol}.  "Bounds nothing" would be
 * the opposite overclaim there, so the warning says which protocol is bounded
 * and which is not, still in the one warning.
 *
 * A backend that reports nothing is not warned about: an absent report means
 * the backend did not say, and guessing on its behalf would turn every backend
 * written outside this repository into a source of false alarms.
 */
function inertServerOptionsWarning(
  backendName: string,
  report: ServerOptionsReport | undefined,
  explicit: Partial<HttpServerOptionsType>,
  configured: Partial<HttpServerOptionsType>,
): string | undefined {
  if (report === undefined) return undefined;
  const notInEffect = SERVER_OPTION_LEAVES.filter(([field]) => !report[field]);
  if (notInEffect.length === 0) return undefined;
  const shipped = readHttpServerOptionsFromConfig(Config.loadReference());
  const setByDeployment = (field: ReportedServerOption): boolean => {
    const inCode = explicit[field];
    if (inCode !== undefined) return !(field === 'maxConnections' && inCode === Infinity);
    return configured[field] !== undefined && configured[field] !== shipped[field];
  };
  const set = notInEffect.filter(([field]) => setByDeployment(field));
  if (set.length === 0) return undefined;
  const heldFor: Readonly<Partial<Record<string, ListenerProtocol>>> = report.heldForOneProtocol ?? {};
  const leavesHeldFor = (protocol: ListenerProtocol | undefined): string[] =>
    set.filter(([field]) => heldFor[field] === protocol).map(([, leaf]) => leaf);
  const inert = leavesHeldFor(undefined);
  const http2Only = leavesHeldFor('HTTP/2');
  const http1Only = leavesHeldFor('HTTP/1.1');
  const sentences: string[] = [];
  if (inert.length > 0) {
    const one = inert.length === 1;
    sentences.push(
      `${namedLeaves(inert)} ${one ? 'is' : 'are'} set, but the "${backendName}" backend reports ${one ? 'it' : 'them'} `
        + `not in effect on this server, so ${one ? 'it bounds' : 'they bound'} nothing here.`,
    );
  }
  if (http2Only.length > 0) {
    const one = http2Only.length === 1;
    sentences.push(
      `${namedLeaves(http2Only)} ${one ? 'is' : 'are'} set, but the "${backendName}" backend holds ${one ? 'it' : 'them'} `
        + `for HTTP/2 only on this server: a connection that negotiates HTTP/1.1 on the same port is not bounded by ${one ? 'it' : 'them'}.`,
    );
  }
  if (http1Only.length > 0) {
    const one = http1Only.length === 1;
    sentences.push(
      `${namedLeaves(http1Only)} ${one ? 'is' : 'are'} set, but the "${backendName}" backend holds ${one ? 'it' : 'them'} `
        + `for HTTP/1.1 only on this server: a request that arrives over HTTP/2 on the same port is not bounded by ${one ? 'it' : 'them'}.`,
    );
  }
  sentences.push(
    `The ${ConfigKeys.http.server.root} table in the configuration reference says which backend and runtime can hold each.`,
  );
  return sentences.join(' ');
}

/** `a`, `a and b`, `a, b and c`. */
function namedLeaves(leaves: ReadonlyArray<string>): string {
  return leaves.length === 1 ? leaves[0]! : `${leaves.slice(0, -1).join(', ')} and ${leaves[leaves.length - 1]}`;
}

/**
 * The warning `bind()` logs when the backend chose the idle timeout itself and
 * could not choose one long enough for this server's request deadline, or
 * `undefined` — the usual case, including every backend that never chooses.
 *
 * The Hono backend under Bun is the one that chooses (#1487): `Bun.serve`
 * closes a connection whose handler has written nothing for its idle timeout,
 * so with `idle-timeout` unset the backend derives one that lets the `503`
 * win, and `Bun.serve` holds no more than 255 s.  Past a deadline of about
 * 250 s that is too short, and a handler silent that long is cut with no
 * response at all — so the warning names the key and the deadline.
 *
 * The remedies it names are the ones that keep a bound: a shorter deadline, a
 * handler that writes sooner, or a bound the operator chooses.  Not `0`, which
 * turns the idle timeout off: under Bun it is the one bound the Hono backend
 * has on a request whose body stops arriving and on a connection left idle.
 */
function idleTimeoutHeldAtCeilingWarning(
  backendName: string,
  report: ServerOptionsReport | undefined,
  requestDeadlineMs: number,
): string | undefined {
  const heldAtMs = report?.idleTimeoutHeldAtCeilingMs;
  if (heldAtMs === undefined) return undefined;
  const key = ConfigKeys.http.server.idleTimeout;
  return (
    `${key} is unset, so the "${backendName}" backend derived the idle timeout from this server's request deadline, `
    + `${requestDeadlineMs} ms — and holds it at ${heldAtMs} ms, the most this runtime can hold, which is too short to cover it: `
    + `a handler that writes nothing for about that long is cut with no response before its 503. `
    + `Shorten the deadline, or have such a handler write sooner; or set ${key} (withIdleTimeoutMs in code) to choose the bound yourself.`
  );
}

/**
 * The warning `bind()` logs when the deployment set an idle timeout the
 * backend holds as whole-connection inactivity and it can close a connection
 * under a silent handler before the request deadline's `503` is written, or
 * `undefined` — every other case, including every backend that never reports
 * it.
 *
 * The Hono backend under Bun is the one that does (#1487): `Bun.serve` checks
 * idleness on a 4 s sweep, so a set value can cut from one sweep before itself
 * on, and a cut less than 2 s past the deadline leaves the client with no
 * response at all — `32s` under the built-in 30 s deadline cuts from 28 s on.
 * The value is the deployment's to choose, so it is said, not refused; the
 * remedies named are the ones that keep a bound.
 */
function idleTimeoutEarliestCutWarning(
  backendName: string,
  report: ServerOptionsReport | undefined,
  idleTimeoutMs: number | undefined,
  requestDeadlineMs: number,
): string | undefined {
  const earliestCutMs = report?.idleTimeoutEarliestCutMs;
  if (earliestCutMs === undefined || idleTimeoutMs === undefined) return undefined;
  const key = ConfigKeys.http.server.idleTimeout;
  return (
    `${key} is ${idleTimeoutMs} ms, and the "${backendName}" backend holds it as whole-connection inactivity on this runtime: `
    + `a handler that writes nothing can be cut from ${earliestCutMs} ms on, before this server's request deadline, `
    + `${requestDeadlineMs} ms, has its 503 written — the client gets no response at all. `
    + `Raise ${key} (withIdleTimeoutMs in code), leave it unset to have it derived from the deadline, or shorten the deadline.`
  );
}

/**
 * `actor-ts.http.native` — the options of a framework-built native backend, or
 * `{}` when the block sets nothing.  Only `listener` has a leaf: the body cap
 * is the server's `max-content-length`, which every backend reads.
 */
export function readNativeHttpBackendOptionsFromConfig(config: Config): Partial<NativeHttpBackendOptionsType> {
  const key = ConfigKeys.http.native.listener;
  if (!config.hasPath(key)) return {};
  const listener = config.getString(key);
  return match(listener)
    .with('node', 'runtime', (known) => ({ listener: known }))
    .otherwise(() => {
      throw new ConfigError(`${key} = "${listener}" is not a native listener — expected "node" or "runtime".`);
    });
}

/** The backends `actor-ts.http.backend` can name: the four that ship. */
export type HttpBackendName = 'native' | 'fastify' | 'express' | 'hono';

/**
 * The backend `actor-ts.http.backend` names, or `undefined` when the key is
 * unset — the built-in default is `bind()`'s to apply, the way every reader
 * here returns only what the configuration says.
 *
 * Kept apart from {@link createHttpBackend} so the read builds nothing: it can
 * be asserted on its own, and no backend module is loaded to answer it.  That
 * makes this the only place an unknown name can be refused, so the
 * `ConfigError` naming the key is raised here, and the factory sees nothing
 * but a name it has an arm for.
 */
export function readHttpBackendFromConfig(config: Config): HttpBackendName | undefined {
  const key = ConfigKeys.http.backend;
  if (!config.hasPath(key)) return undefined;
  const name = config.getString(key);
  return match(name)
    .with('native', 'fastify', 'express', 'hono', (known) => known)
    .otherwise(() => {
      throw new ConfigError(
        `${key} = "${name}" is not a known backend — `
          + 'expected "native", "fastify", "express" or "hono".  For a backend of your own, '
          + 'pass it to newServerAt(...).useBackend(...) instead.',
      );
    });
}

/**
 * Instantiate the backend `name` denotes.  Only reached when the builder was
 * not given one — `useBackend(...)` is the explicit layer and always wins.
 *
 * Every backend is imported dynamically rather than at module scope.  For
 * Fastify, Express and Hono that keeps optional peer dependencies out of an
 * application that uses another backend (#413).  The native backend is the
 * built-in default and needs no package, but ActorSystem reaches this module
 * statically (the newServerAt sugar needs the extension id and its factory
 * synchronously), so its module — and the `node:http` it imports — is still
 * loaded on the first bind rather than by every `import { ActorSystem } from
 * 'actor-ts'` (#1005).
 */
async function createHttpBackend(
  name: HttpBackendName,
  serverOptions: Partial<HttpServerOptionsType>,
  config: Config,
): Promise<HttpServerBackend> {
  return await match(name)
    .with(
      'native',
      async () =>
        new (await import('./backend/NativeHttpBackend.js')).NativeHttpBackend(readNativeHttpBackendOptionsFromConfig(config)),
    )
    // Fastify alone takes TLS and HTTP/2 at construction — `Fastify({ https,
    // http2 })` — so the framework-built instance is handed the resolved
    // answer here.  A `useBackend(new FastifyBackend(…))` never reaches this
    // function and has to carry its own; `FastifyBackend.listen` says so.
    .with('fastify', async () => {
      const { FastifyBackend, fastifyFactoryOptions } = await import('./backend/FastifyBackend.js');
      return new FastifyBackend(fastifyFactoryOptions(serverOptions));
    })
    .with('express', async () => new (await import('./backend/ExpressBackend.js')).ExpressBackend())
    .with('hono', async () => new (await import('./backend/HonoBackend.js')).HonoBackend())
    .exhaustive();
}

/**
 * `actor-ts.http.shutdown-grace-period` — the in-flight drain window `unbind()`
 * uses when its caller names none, or `undefined` when the key is unset.
 */
export function readHttpShutdownGracePeriodFromConfig(config: Config): number | undefined {
  const key = ConfigKeys.http.shutdownGracePeriod;
  return config.hasPath(key) ? config.getTimerDuration(key) : undefined;
}

/**
 * The camelCase spellings this block shipped before #1405, mapped to the leaf
 * that replaced each one.  Present so an upgrade that leaves the old key in an
 * `application.conf` fails at startup rather than reverting a deliberately
 * lowered ceiling to the built-in default — see {@link rejectRetiredLeaves}.
 */
const RETIRED_HTTP_CLIENT_LEAVES: RetiredLeaves = {
  maxResponseBytes: 'max-response-bytes',
  defaultTimeoutMs: 'default-timeout',
  maxRedirects: 'max-redirects',
};

/**
 * The `actor-ts.http.client` layer — outbound bounds an operator set without
 * touching code, sitting under any explicit `HttpClientOptions`.
 *
 * The bounds exist to be operable, and until this block existed they were not:
 * the shared `HttpExtension.client` took the built-in numbers and offered no
 * way to change them, so a deployment that needed a larger ceiling had to stop
 * using the shared client altogether.  A ceiling nobody can raise gets raised
 * by deleting it.
 *
 * Leaves are read as-is and left to `HttpClientOptionsValidator`, which the
 * `HttpClient` constructor runs on the merged settings: a misspelled
 * `redirect` arrives as a plain string and comes back out as an `OptionsError`
 * naming the field, rather than as a bare throw from somewhere in the request
 * path.  An unset leaf is left out of the result rather than written as
 * `undefined`: an own `undefined` shadows the layer beneath in any spread that
 * does not strip it first, and `mergeOptions` is not the only way a partial
 * gets spread.
 *
 * Leaf names are the kebab-case of the `HttpClientOptions` fields with any
 * unit suffix dropped — `defaultTimeoutMs` is read from `default-timeout`,
 * because HOCON carries the unit in the value and `getDuration` already
 * accepts both `30s` and a bare millisecond count.
 */
export function readHttpClientOptionsFromConfig(config: Config): Partial<HttpClientOptionsType> {
  const keys = ConfigKeys.http.client;
  if (!config.hasPath(keys.root)) return {};
  rejectRetiredLeaves(config, keys.root, RETIRED_HTTP_CLIENT_LEAVES);
  const out: { -readonly [K in keyof HttpClientOptionsType]: HttpClientOptionsType[K] } = {};
  if (config.hasPath(keys.maxResponseBytes)) out.maxResponseBytes = config.getBytes(keys.maxResponseBytes);
  if (config.hasPath(keys.defaultTimeout)) out.defaultTimeoutMs = config.getDuration(keys.defaultTimeout);
  if (config.hasPath(keys.redirect)) out.redirect = config.getString(keys.redirect) as HttpRedirectMode;
  if (config.hasPath(keys.maxRedirects)) out.maxRedirects = config.getInt(keys.maxRedirects);
  return out;
}

/**
 * The `actor-ts.http.server` layer — the connection-level bounds of one bound
 * server, as an operator sets them without touching code.
 *
 * Written to match {@link readHttpClientOptionsFromConfig} exactly, and the
 * shape is load-bearing rather than stylistic: an unset leaf is left out of
 * the result, so the layer beneath is reached instead of shadowed by a key
 * present as `undefined`.  For `idle-timeout`, `max-connections`,
 * `max-content-length` and `max-header-bytes` that is the whole mechanism, not
 * a detail — all four ship **no leaf** in `reference.conf`, because "unset" is
 * a state none has a number for: unset keep-alive means *whatever the backend
 * chose* (72 s on Fastify, 5 s on Express and Hono over Node — they disagree,
 * deliberately — and on Hono under Bun a value derived from the server's
 * request deadline), unset `max-connections` means unlimited, and the two size
 * caps unset keep each
 * backend's own — which is also what makes a backend built with a cap of its
 * own bind, where a set key that differs from it is refused.  A key that is
 * always present could not express any of them, which is the reason
 * `remote.tcp.advertised-host` and `cluster.bootstrap.await-ready` are
 * comments too.
 *
 * Leaf names are the kebab-case of the `HttpServerOptions` fields with the
 * unit suffix dropped, the convention the rest of `actor-ts.http` follows:
 * HOCON carries the unit in the value and `getDuration` accepts both `60s` and
 * a bare millisecond count.  Values are read as-is and left to
 * `HttpServerOptionsValidator`, which `bind()` runs on the merged settings, so
 * a bad one arrives as an `OptionsError` naming the field.
 *
 * `max-connections` is read with `getInt` and not `getBytes`: it counts
 * sockets, and a `getBytes` reader would silently accept `1K` as 1024
 * connections.  The two size caps are the opposite case and read with
 * `getBytes`, the way `max-response-bytes` is: they count bytes, and an
 * operator writes `8MiB`.
 */
export function readHttpServerOptionsFromConfig(config: Config): Partial<HttpServerOptionsType> {
  const keys = ConfigKeys.http.server;
  if (!config.hasPath(keys.root)) return {};
  const out: { -readonly [K in keyof HttpServerOptionsType]: HttpServerOptionsType[K] } = {};
  if (config.hasPath(keys.idleTimeout)) out.idleTimeoutMs = config.getDuration(keys.idleTimeout);
  if (config.hasPath(keys.headerTimeout)) out.headerTimeoutMs = config.getDuration(keys.headerTimeout);
  if (config.hasPath(keys.requestTimeout)) out.requestTimeoutMs = config.getDuration(keys.requestTimeout);
  if (config.hasPath(keys.maxConnections)) out.maxConnections = config.getInt(keys.maxConnections);
  if (config.hasPath(keys.maxContentLength)) out.maxContentLength = config.getBytes(keys.maxContentLength);
  if (config.hasPath(keys.maxHeaderBytes)) out.maxHeaderBytes = config.getBytes(keys.maxHeaderBytes);
  if (config.hasPath(keys.http2)) out.http2 = config.getBoolean(keys.http2);
  const tls = httpTlsFromConfig(config);
  if (tls !== undefined) out.tls = tls;
  return out;
}

/**
 * The `tls` block, with its three `*-file` leaves read as PEM.
 *
 * Read here, once, rather than deferred to `listen()`: a missing or
 * unreadable file is a configuration error and belongs with the other
 * `ConfigError`s, at the moment the block is read, not at the first
 * handshake.  `undefined` when the block names no certificate, so an absent
 * block and a present-but-empty one both mean plain HTTP; a block naming
 * only one of the pair still comes back with the one it has, and
 * `HttpServerOptionsValidator` is what refuses it — naming the field, as
 * every other bad value in this block is refused.  Inside the block an unset
 * leaf is left out, as it is everywhere in the reader this one nests in.
 */
function httpTlsFromConfig(config: Config): HttpTlsOptionsType | undefined {
  const keys = ConfigKeys.http.server.tls;
  const hasCert = config.hasPath(keys.certFile);
  const hasKey = config.hasPath(keys.keyFile);
  if (!hasCert && !hasKey) return undefined;
  const pem = (key: string): string => {
    const file = config.getString(key);
    try {
      return readFileSync(file, 'utf8');
    } catch (error) {
      throw new ConfigError(`${key} = "${file}" could not be read: ${(error as Error).message}`);
    }
  };
  // One literal, stripped afterwards, rather than field by field like the
  // readers above: the TLS verification guard (#755) admits a read of
  // `reject-unauthorized` only as exactly the ternary below, and a guard that
  // cannot see the read is no guard for it.
  return stripUndefined({
    cert: hasCert ? pem(keys.certFile) : undefined,
    key: hasKey ? pem(keys.keyFile) : undefined,
    ca: config.hasPath(keys.caFile) ? pem(keys.caFile) : undefined,
    requestClientCert: config.hasPath(keys.requestClientCert) ? config.getBoolean(keys.requestClientCert) : undefined,
    // Forwarded as the operator wrote it.  `false` at that leaf leaves a
    // client certificate unverified; the answer is `ca-file` instead.
    rejectUnauthorized: config.hasPath(keys.rejectUnauthorized) ? config.getBoolean(keys.rejectUnauthorized) : undefined,
  });
}

export const HttpExtensionId: ExtensionId<HttpExtension> = extensionId('HttpExtension', (system) => new HttpExtension(system));
