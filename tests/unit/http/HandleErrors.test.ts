import { afterEach, describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { NoopLogger } from '../../../src/Logger.js';
import { complete, get, handleErrors, withMiddleware, type Middleware, type Route } from '../../../src/http/Route.js';
import { HttpError, Status } from '../../../src/http/Types.js';
import { DEFAULT_WEBSOCKET_POLICY } from '../../../src/http/websocket/WebsocketPolicy.js';
import { RouteTestKit } from '../../../src/testkit/index.js';

// Driven through RouteTestKit (#668): every case answers as a client of a
// bound server would see it — the backend's error mapping included — and
// none of them binds a socket.

const systems: ActorSystem[] = [];
afterEach(async () => {
  while (systems.length > 0) await systems.pop()!.terminate();
});

async function kitFor(route: Route): Promise<RouteTestKit> {
  const systemOptions = ActorSystemOptions.create().withLogger(new NoopLogger());
  const system = ActorSystem.create('handle-errors', systemOptions);
  systems.push(system);
  return RouteTestKit.of(route, system);
}

describe('handleErrors', () => {
  test('receives the original thrown HttpError instance, before any mapping', async () => {
    const thrown = new HttpError(Status.Conflict, 'boom', { detail: 'x' });
    let seen: unknown;
    const kit = await kitFor(
      handleErrors(
        (err) => {
          seen = err;
          return complete(Status.OK, 'recovered');
        },
        get(() => {
          throw thrown;
        }),
      ),
    );
    const response = await kit.get('/');
    expect(seen).toBe(thrown); // same instance, not a mapped {error} body
    expect(response.status).toBe(Status.OK);
    expect(response.text()).toBe('recovered');
  });

  test('a returned response wins over the default error mapping', async () => {
    const kit = await kitFor(
      handleErrors(
        () => complete(Status.BadGateway, 'mapped'),
        get(() => {
          throw new HttpError(Status.InternalServerError, 'x');
        }),
      ),
    );
    expect((await kit.get('/')).status).toBe(Status.BadGateway);
  });

  test('returning null declines → the error reaches the default mapping', async () => {
    const kit = await kitFor(
      handleErrors(
        () => null,
        get(() => {
          throw new HttpError(Status.NotFound, 'nope');
        }),
      ),
    );
    const response = await kit.get('/');
    expect(response.status).toBe(Status.NotFound);
    expect(response.json()).toEqual({ error: 'nope' });
  });

  test('nested: inner declines, outer handles', async () => {
    const kit = await kitFor(
      handleErrors(
        (err) => ((err as HttpError).status === Status.Forbidden ? complete(Status.OK, 'outer') : null),
        handleErrors(
          () => null, // inner always declines
          get(() => {
            throw new HttpError(Status.Forbidden, 'x');
          }),
        ),
      ),
    );
    expect((await kit.get('/')).text()).toBe('outer');
  });

  test('nested: inner handles first (innermost wins)', async () => {
    const kit = await kitFor(
      handleErrors(
        () => complete(Status.OK, 'outer'),
        handleErrors(
          () => complete(Status.Accepted, 'inner'),
          get(() => {
            throw new HttpError(Status.InternalServerError, 'x');
          }),
        ),
      ),
    );
    const response = await kit.get('/');
    expect(response.status).toBe(Status.Accepted);
    expect(response.text()).toBe('inner');
  });

  test('catches a throw from an inner middleware (e.g. an auth 401)', async () => {
    const auth: Middleware = () => {
      throw new HttpError(Status.Unauthorized, 'denied');
    };
    const kit = await kitFor(
      handleErrors(
        (err) => complete((err as HttpError).status, 'handled'),
        withMiddleware(
          auth,
          get(() => complete(Status.OK, 'never')),
        ),
      ),
    );
    const response = await kit.get('/');
    expect(response.status).toBe(Status.Unauthorized);
    expect(response.text()).toBe('handled');
  });

  test('a throw from the exception handler itself propagates to the generic 500', async () => {
    const kit = await kitFor(
      handleErrors(
        () => {
          throw new Error('handler blew up');
        },
        get(() => {
          throw new HttpError(Status.BadRequest, 'x');
        }),
      ),
    );
    const response = await kit.get('/');
    expect(response.status).toBe(Status.InternalServerError);
    expect(response.text()).not.toContain('handler blew up');
  });

  test('a non-Error throw arrives unmangled as unknown', async () => {
    let seen: unknown = 'unset';
    const kit = await kitFor(
      handleErrors(
        (err) => {
          seen = err;
          return complete(Status.OK, '');
        },
        get(() => {
          throw 'string-error';
        }),
      ),
    );
    await kit.get('/');
    expect(seen).toBe('string-error');
  });

  test('does not fire when nothing throws', async () => {
    let called = false;
    const kit = await kitFor(
      handleErrors(
        () => {
          called = true;
          return complete(Status.OK, 'x');
        },
        get(() => complete(Status.OK, 'fine')),
      ),
    );
    const response = await kit.get('/');
    expect(called).toBe(false);
    expect(response.text()).toBe('fine');
  });

  test('a throwing middleware over a websocket route rejects the upgrade', async () => {
    // The websocket authorize fold maps a thrown HttpError to a rejection
    // response via defaultErrorResponse — pins that refactor.
    const websocketRoute: Route = {
      kind: 'websocket',
      connect: () => {},
      resolvePolicy: () => DEFAULT_WEBSOCKET_POLICY,
    };
    const kit = await kitFor(
      withMiddleware(() => {
        throw new HttpError(Status.Unauthorized, 'nope');
      }, websocketRoute),
    );
    const upgrade = await kit.upgrade('/');
    expect(upgrade.accepted).toBe(false);
    if (!upgrade.accepted) expect(upgrade.response.status).toBe(Status.Unauthorized);
  });
});
