/**
 * #1065: a throw escaping the middleware around a `websocket()` route used to
 * be answered with the redacted 500 and logged nowhere — the `authorize` fold
 * in `compile()` had no logger in scope, so the error text survived nowhere.
 * That is the hole #130 closed for `fallback()`.  The upgrade path now goes
 * through the same `logRouteFailure` line as an HTTP route: an `error`
 * record carrying the error value, and a 500 naming the request id that
 * record names.  A deliberate `HttpError` stays ordinary traffic.
 */
import { describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import type {
  HttpServerBackend,
  RouteRegistration,
  ServerBinding,
  WebsocketRouteRegistration,
} from '../../../src/http/backend/HttpServerBackend.js';
import { HttpExtensionId } from '../../../src/http/HttpExtension.js';
import { handleErrors, path, withMiddleware, type Route } from '../../../src/http/Route.js';
import { HttpError, Status, type HttpRequest } from '../../../src/http/Types.js';
import { DEFAULT_WEBSOCKET_POLICY } from '../../../src/http/websocket/WebsocketPolicy.js';
import type { LogContextData } from '../../../src/LogContext.js';
import { LogLevel, type Logger } from '../../../src/Logger.js';

/** The kind of text an unhandled throw drags along in production. */
const LEAK = "ENOENT: open '/srv/app/secrets.json'";

type LogRecord = { readonly level: string; readonly message: string; readonly args: unknown[] };

/** Keeps the arguments too: the error value is what a stack-formatting sink needs. */
class RecordingLogger implements Logger {
  readonly records: LogRecord[] = [];
  constructor(
    readonly level: LogLevel = LogLevel.Debug,
    private readonly root: RecordingLogger | null = null,
  ) {}
  private record(level: string, message: string, args: unknown[]): void {
    (this.root ?? this).records.push({ level, message, args });
  }
  debug(message: string, ...args: unknown[]): void {
    this.record('debug', message, args);
  }
  info(message: string, ...args: unknown[]): void {
    this.record('info', message, args);
  }
  warn(message: string, ...args: unknown[]): void {
    this.record('warn', message, args);
  }
  error(message: string, ...args: unknown[]): void {
    this.record('error', message, args);
  }
  withSource(_source: string): Logger {
    return new RecordingLogger(this.level, this.root ?? this);
  }
  withFields(_fields: LogContextData): Logger {
    return new RecordingLogger(this.level, this.root ?? this);
  }
}

class RecordingBackend implements HttpServerBackend {
  readonly name = 'recording';
  readonly sockets: WebsocketRouteRegistration[] = [];
  registerRoute(_route: RouteRegistration): void {}
  registerWebSocket(registration: WebsocketRouteRegistration): void {
    this.sockets.push(registration);
  }
  async listen(host: string, port: number): Promise<ServerBinding> {
    return { host, port, unbind: async () => {} };
  }
}

const socketRoute: Route = {
  kind: 'websocket',
  connect: () => {},
  resolvePolicy: () => DEFAULT_WEBSOCKET_POLICY,
};

const upgrade: HttpRequest = {
  method: 'GET',
  path: '/socket',
  headers: { upgrade: 'websocket' },
  query: {},
  params: {},
  body: null,
};

async function authorizeWith(name: string, routes: Route) {
  const log = new RecordingLogger();
  const systemOptions = ActorSystemOptions.create().withLogger(log).withLogLevel(LogLevel.Debug);
  const system = ActorSystem.create(name, systemOptions);
  try {
    const backend = new RecordingBackend();
    const binding = await system.extension(HttpExtensionId).newServerAt('127.0.0.1', 0).useBackend(backend).bind(routes);
    const response = await backend.sockets[0]!.authorize(upgrade);
    await binding.unbind();
    return { response, log };
  } finally {
    await system.terminate();
  }
}

describe('HttpExtension — a throw in a websocket upgrade is logged (#1065)', () => {
  test('the reproduction from the issue: one error record with the value, a redacted 500 naming its id', async () => {
    const routes = path(
      'socket',
      handleErrors(
        () => null,
        withMiddleware(async () => {
          throw new Error(LEAK);
        }, socketRoute),
      ),
    );
    const { response, log } = await authorizeWith('ws-upgrade-failure-log', routes);

    expect(response?.status).toBe(Status.InternalServerError);
    expect(response?.body).toEqual({ error: 'Internal Server Error' });

    const errors = log.records.filter((record) => record.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]!.message).toContain('GET /socket');
    expect(errors[0]!.message).not.toContain(LEAK);
    expect(errors[0]!.args[0]).toBeInstanceOf(Error);
    expect((errors[0]!.args[0] as Error).message).toBe(LEAK);

    // The client holds the key to that line: the 500 carries the id it names.
    const id = response?.headers?.['x-request-id'];
    expect(id).toBeDefined();
    expect(errors[0]!.message).toContain(`x-request-id=${id}`);
  });

  test('a deliberate HttpError still rejects the upgrade with its own status, and logs no error', async () => {
    const routes = path(
      'socket',
      withMiddleware(() => {
        throw new HttpError(Status.Unauthorized, 'nope');
      }, socketRoute),
    );
    const { response, log } = await authorizeWith('ws-upgrade-httperror', routes);

    expect(response?.status).toBe(Status.Unauthorized);
    expect(log.records.filter((record) => record.level === 'error')).toHaveLength(0);
  });

  test('a passing middleware still accepts the upgrade', async () => {
    const routes = path(
      'socket',
      withMiddleware(async (_request, next) => next(), socketRoute),
    );
    const { response } = await authorizeWith('ws-upgrade-accept', routes);
    expect(response).toBeNull();
  });
});
