/**
 * RED metrics and W3C trace continuation for the HTTP edge (#656).
 *
 * `HttpExtension.bind()` wraps every route handler and the fallback in
 * {@link instrumentRequest}, so each answered request is counted, timed and —
 * while tracing is on — run inside a server span that continues the caller's
 * `traceparent`.  The span is the active one for the whole handler, so a
 * `tell` or `ask` the handler makes carries its context and the actor spans
 * that follow are its children: the request that caused an actor span tree is
 * its root, instead of the tree having none.
 *
 * Both halves read the system's own fields and skip themselves while their
 * extension is off, so a server with neither enabled pays two null checks.
 */
import type { ActorSystem } from '../ActorSystem.js';
import type { Span } from '../tracing/Tracer.js';
import { HttpError, Status, type HttpRequest, type HttpResponse } from './Types.js';

/** The `route` label and span route of a request the fallback answered. */
export const FALLBACK_ROUTE_LABEL = '(fallback)';

/**
 * The methods recorded as themselves; any other is recorded as `_OTHER`, as
 * OpenTelemetry's HTTP conventions prescribe.  A route only ever serves one of
 * these, but the fallback answers whatever method a client sent, and a label
 * must not take values a client makes up.
 */
const KNOWN_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'DELETE',
  'CONNECT',
  'OPTIONS',
  'TRACE',
  'PATCH',
]);

function methodLabel(method: string): string {
  return KNOWN_METHODS.has(method) ? method : '_OTHER';
}

/**
 * Run `handle` for `request`, instrumented: counted in
 * `http_server_requests_total{method,route,status}`, timed in
 * `http_server_request_duration_seconds{method,route}`, and traced.
 *
 * `route` is the compiled pattern (`/users/:id`), never the request path, so
 * the series are bounded by the routes the application declares rather than
 * by the URLs clients make up.  `status` is the route's answer: the response's
 * status, or for a throw the `HttpError`'s status and 500 for anything else —
 * what the route produced, before a server-wide `withErrorHandler` may remap
 * it.  A throw is rethrown unchanged.
 */
export async function instrumentRequest(
  system: ActorSystem,
  request: HttpRequest,
  route: string,
  handle: () => Promise<HttpResponse>,
): Promise<HttpResponse> {
  const tracer = system._tracer;
  const metrics = system._metricsRegistry;
  if (tracer === null && metrics === null) return handle();
  const started = performance.now();
  const span = tracer === null ? null : startServerSpan(tracer, request, route);
  let status: number = Status.InternalServerError;
  try {
    const response = span === null ? await handle() : await tracer!.withActiveSpan(span, handle);
    status = response.status;
    return response;
  } catch (error) {
    status = error instanceof HttpError ? error.status : Status.InternalServerError;
    if (span !== null && error instanceof Error) span.recordException(error);
    throw error;
  } finally {
    const elapsedSeconds = (performance.now() - started) / 1000;
    if (span !== null) {
      span.setAttribute('http.response.status_code', status);
      // A 4xx is the client's mistake and the server answered it correctly;
      // only a 5xx marks the server span failed (OpenTelemetry's HTTP rule).
      span.setStatus(status >= 500 ? 'error' : 'ok');
      span.end();
    }
    if (metrics !== null) {
      metrics
        .counter(
          'http_server_requests_total',
          { method: methodLabel(request.method), route, status: String(status) },
          { help: 'HTTP requests answered by a route, by method, route pattern and status.' },
        )
        .inc();
      metrics
        .histogram(
          'http_server_request_duration_seconds',
          { method: methodLabel(request.method), route },
          { help: 'Time a route took to answer, seconds.' },
        )
        .observe(elapsedSeconds);
    }
  }
}

/**
 * The server span of one request, a child of the caller's trace when the
 * request carries a valid `traceparent`, a new root otherwise.  A malformed
 * header is ignored rather than refused — the request is still served, and a
 * client cannot fail a request by sending a bad trace header.
 */
function startServerSpan(tracer: NonNullable<ActorSystem['_tracer']>, request: HttpRequest, route: string): Span {
  const traceparent = request.headers['traceparent'];
  const tracestate = request.headers['tracestate'];
  const parent =
    traceparent === undefined
      ? null
      : tracer.extractContext({ traceparent, ...(tracestate === undefined ? {} : { tracestate }) });
  const method = methodLabel(request.method);
  return tracer.startSpan(`${method} ${route}`, {
    kind: 'server',
    parent,
    attributes: { 'http.request.method': method, 'http.route': route },
  });
}
