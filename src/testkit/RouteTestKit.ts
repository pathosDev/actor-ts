import type { ActorSystem } from '../ActorSystem.js';
import type { InProcessListener, NativeHttpBackend } from '../http/backend/NativeHttpBackend.js';
import type {
  HttpServerBackend,
  RouteRegistration,
  ServerBinding,
  WebsocketRouteRegistration,
} from '../http/backend/HttpServerBackend.js';
import { HttpExtensionId, readHttpServerOptionsFromConfig, type ServerBuilder } from '../http/HttpExtension.js';
import type { Route } from '../http/Route.js';
import type { HttpMethod, HttpRequest, HttpResponse } from '../http/Types.js';
import { ROUTE_TESTKIT_HOST } from './Constants.js';

/** What a test sends: everything but the method and the path. */
export type RouteTestRequest = {
  readonly headers?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string | ReadonlyArray<string>>>;
  /**
   * A string or bytes go as they are; anything else is sent as JSON, with
   * `application/json` as the content type unless `contentType` names one.
   */
  readonly body?: string | Uint8Array | object;
  readonly contentType?: string;
  /** The socket peer the route sees as `request.remoteAddress`. */
  readonly remoteAddress?: string;
};

/** What the route tree answered, as a client would have received it. */
export type RouteTestResponse = {
  readonly status: number;
  /** Lower-case names; a repeated header (`set-cookie`) is joined with `, `. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  /** The body decoded as UTF-8. */
  text(): string;
  /** The body parsed as JSON. */
  json<T = unknown>(): T;
};

/** The answer to an upgrade request: let through, or refused with a response. */
export type RouteTestUpgrade = { readonly accepted: true } | { readonly accepted: false; readonly response: RouteTestResponse };

/** Optional step that configures the server the kit binds, as `newServerAt` would. */
export type RouteTestKitConfigure = (server: ServerBuilder) => ServerBuilder;

/**
 * Pseudo ports, one per kit.  Only a name: `bind()` keys the shutdown task it
 * registers on host and port, so two kits in one system need two of them.
 */
let nextPseudoPort = 1;

/**
 * Exercise a route tree in-process, without binding a socket (#668).
 *
 * The tree goes through the real `HttpExtension.bind()` — compile, route
 * conflict checks, the request log, the redirect guard, `withErrorHandler`,
 * `withSecurityHeaders`, `fallback()` — onto the native backend every server
 * gets by default, whose `listen()` is replaced by an in-process one: the same
 * request pipeline a bound server runs, minus the socket (#413).  So a
 * response here is the response a client of a bound server would get, status
 * and headers included, rather than the `HttpResponse` a compiled handler
 * returned before the backend wrote it.
 *
 * ```ts
 * const kit = await RouteTestKit.of(routes, system);
 * const response = await kit.get('/users/1', { headers: { authorization } });
 * expect(response.status).toBe(200);
 * expect(response.json()).toEqual({ id: '1' });
 * await kit.close();
 * ```
 */
export class RouteTestKit {
  private constructor(
    private readonly listener: InProcessListener,
    private readonly binding: ServerBinding,
  ) {}

  /**
   * Bind `routes` in-process against `system`.  Async because binding is: a
   * conflicting route, a second `fallback()` or a malformed policy is refused
   * here, as `bind()` refuses it for a real server.  `configure` sets up the
   * server the way `newServerAt(...)` would — `withErrorHandler`,
   * `withSecurityHeaders`, `withAllowedRedirectOrigins`; the backend is the
   * kit's own whatever it says.
   */
  static async of(routes: Route, system: ActorSystem, configure?: RouteTestKitConfigure): Promise<RouteTestKit> {
    // Lazily, so that importing the testkit loads no HTTP backend at all.
    const { NativeHttpBackend } = await import('../http/backend/NativeHttpBackend.js');
    // The body cap comes from the same config a framework-built backend
    // reads, so a body over the configured limit is refused 413 here as it is
    // there.  TLS and the header cap are a socket's business, not ours.
    const configured = readHttpServerOptionsFromConfig(system.config);
    const backend = new InProcessBackend(new NativeHttpBackend(), configured.maxContentLength);
    const server = system.extension(HttpExtensionId).newServerAt(ROUTE_TESTKIT_HOST, nextPseudoPort++);
    const binding = await (configure === undefined ? server : configure(server)).useBackend(backend).bind(routes);
    return new RouteTestKit(backend.listening(), binding);
  }

  /** Send one request through the route tree. */
  async request(method: HttpMethod, path: string, request: RouteTestRequest = {}): Promise<RouteTestResponse> {
    const headers: Record<string, string> = { ...request.headers };
    let payload: Uint8Array | undefined;
    if (request.body !== undefined) {
      const raw = request.body;
      const isText = typeof raw === 'string';
      const isBytes = raw instanceof Uint8Array;
      payload = isBytes ? raw : new TextEncoder().encode(isText ? raw : JSON.stringify(raw));
      if (!hasHeader(headers, 'content-type')) {
        const contentType =
          request.contentType
          ?? (isText ? 'text/plain; charset=utf-8' : isBytes ? 'application/octet-stream' : 'application/json');
        headers['content-type'] = contentType;
      }
    } else if (request.contentType !== undefined && !hasHeader(headers, 'content-type')) {
      headers['content-type'] = request.contentType;
    }
    const answer = await this.listener.dispatch({
      method,
      target: targetOf(path, request.query),
      headers,
      ...(payload === undefined ? {} : { body: payload }),
      ...(request.remoteAddress === undefined ? {} : { remoteAddress: request.remoteAddress }),
    });
    return responseOf(answer.status, answer.headers, answer.body);
  }

  get(path: string, request?: RouteTestRequest): Promise<RouteTestResponse> {
    return this.request('GET', path, request);
  }

  post(path: string, request?: RouteTestRequest): Promise<RouteTestResponse> {
    return this.request('POST', path, request);
  }

  put(path: string, request?: RouteTestRequest): Promise<RouteTestResponse> {
    return this.request('PUT', path, request);
  }

  patch(path: string, request?: RouteTestRequest): Promise<RouteTestResponse> {
    return this.request('PATCH', path, request);
  }

  delete(path: string, request?: RouteTestRequest): Promise<RouteTestResponse> {
    return this.request('DELETE', path, request);
  }

  head(path: string, request?: RouteTestRequest): Promise<RouteTestResponse> {
    return this.request('HEAD', path, request);
  }

  options(path: string, request?: RouteTestRequest): Promise<RouteTestResponse> {
    return this.request('OPTIONS', path, request);
  }

  /**
   * Ask a `websocket()` route to upgrade.  Runs the route's `authorize` — the
   * middleware folded over it — and reports whether it let the upgrade
   * through or the response it refused it with.  No connection follows: the
   * route's connection handler needs a socket, and so does a test of it.
   */
  async upgrade(path: string, request: RouteTestRequest = {}): Promise<RouteTestUpgrade> {
    const response = await this.request('GET', path, {
      ...request,
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        ...request.headers,
      },
    });
    return response.status === 101 ? { accepted: true } : { accepted: false, response };
  }

  /** Unbind, as `ServerBinding.unbind()` would; the system stays up. */
  close(): Promise<void> {
    return this.binding.unbind();
  }
}

/**
 * The backend `bind()` is handed: the native backend with `listen()` swapped
 * for its in-process twin.  Every other hook is passed through untouched, so
 * nothing `bind()` installs differs from what a bound server gets.
 */
class InProcessBackend implements HttpServerBackend {
  readonly name: string;
  readonly streamsRequestBodies = true;
  private listener: InProcessListener | null = null;

  constructor(
    private readonly inner: NativeHttpBackend,
    private readonly maxContentLength: number | undefined,
  ) {
    this.name = inner.name;
  }

  registerRoute(route: RouteRegistration): void {
    this.inner.registerRoute(route);
  }

  registerWebSocket(reg: WebsocketRouteRegistration): void {
    this.inner.registerWebSocket(reg);
  }

  setNotFound(handler: (request: HttpRequest) => Promise<HttpResponse> | HttpResponse): void {
    this.inner.setNotFound(handler);
  }

  setErrorHandler(handler: (err: unknown, request: HttpRequest) => Promise<HttpResponse> | HttpResponse): void {
    this.inner.setErrorHandler(handler);
  }

  setStreamFailureHandler(handler: (err: unknown, request: HttpRequest | undefined) => void): void {
    this.inner.setStreamFailureHandler(handler);
  }

  setDefaultResponseHeaders(headers: Readonly<Record<string, string>>): void {
    this.inner.setDefaultResponseHeaders(headers);
  }

  async listen(host: string, port: number): Promise<ServerBinding> {
    this.listener = await this.inner.listenInProcess(
      host,
      port,
      this.maxContentLength === undefined ? {} : { maxContentLength: this.maxContentLength },
    );
    return this.listener;
  }

  listening(): InProcessListener {
    if (this.listener === null) throw new Error('RouteTestKit: the route tree was never bound');
    return this.listener;
  }
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === name);
}

/**
 * The request target for `path` and `query`: the query appended as a client
 * would encode it, a repeated parameter once per value.
 */
function targetOf(path: string, query: RouteTestRequest['query']): string {
  if (query === undefined) return path;
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    for (const one of typeof value === 'string' ? [value] : value) search.append(name, one);
  }
  const encoded = search.toString();
  if (encoded === '') return path;
  return `${path}${path.includes('?') ? '&' : '?'}${encoded}`;
}

function responseOf(status: number, raw: Headers, payload: Uint8Array): RouteTestResponse {
  const headers: Record<string, string> = {};
  // `Headers` already lower-cases names and joins a repeated header with `, `.
  raw.forEach((value, name) => {
    headers[name] = value;
  });
  const body = new Uint8Array(payload);
  return {
    status,
    headers,
    body,
    text: () => new TextDecoder().decode(body),
    json: <T>() => JSON.parse(new TextDecoder().decode(body)) as T,
  };
}
