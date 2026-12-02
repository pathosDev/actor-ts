import { afterEach, describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { Config } from '../../../src/config/Config.js';
import { NoopLogger } from '../../../src/Logger.js';
import {
  complete,
  completeJson,
  concat,
  fallback,
  get,
  path,
  post,
  queryParam,
  withMiddleware,
  type Middleware,
  type Route,
} from '../../../src/http/Route.js';
import { HttpError, Status } from '../../../src/http/Types.js';
import { DEFAULT_WEBSOCKET_POLICY } from '../../../src/http/websocket/WebsocketPolicy.js';
import { ROUTE_TESTKIT_HOST, RouteTestKit } from '../../../src/testkit/index.js';

const systems: ActorSystem[] = [];
afterEach(async () => {
  while (systems.length > 0) await systems.pop()!.terminate();
});

function newSystem(config?: Config): ActorSystem {
  let systemOptions = ActorSystemOptions.create().withLogger(new NoopLogger());
  if (config !== undefined) systemOptions = systemOptions.withConfig(config);
  const system = ActorSystem.create('route-testkit', systemOptions);
  systems.push(system);
  return system;
}

const websocketRoute: Route = {
  kind: 'websocket',
  connect: () => {},
  resolvePolicy: () => DEFAULT_WEBSOCKET_POLICY,
};

const requireToken: Middleware = (request, next) => {
  if (request.headers.authorization !== 'Bearer ok') throw new HttpError(Status.Unauthorized, 'no token');
  return next();
};

describe('RouteTestKit', () => {
  test('answers through the route tree: params, query, headers, JSON body', async () => {
    const routes = path(
      'users',
      path(
        ':id',
        get((request) =>
          completeJson(Status.OK, {
            id: request.params.id,
            view: queryParam(request, 'view'),
            agent: request.headers['user-agent'],
          }),
        ),
      ),
    );
    const kit = await RouteTestKit.of(routes, newSystem());

    const response = await kit.get('/users/7', { query: { view: 'full' }, headers: { 'user-agent': 'kit' } });

    expect(response.status).toBe(Status.OK);
    expect(response.headers['content-type']).toContain('application/json');
    expect(response.json()).toEqual({ id: '7', view: 'full', agent: 'kit' });
  });

  test('sends an object body as JSON and a string body as text', async () => {
    const routes = post((request) =>
      complete(Status.OK, request.headers['content-type'] + '|' + new TextDecoder().decode(request.body!)),
    );
    const kit = await RouteTestKit.of(routes, newSystem());

    expect((await kit.post('/', { body: { a: 1 } })).text()).toBe('application/json|{"a":1}');
    expect((await kit.post('/', { body: 'plain' })).text()).toBe('text/plain; charset=utf-8|plain');
    expect((await kit.post('/', { body: 'x', contentType: 'application/xml' })).text()).toBe('application/xml|x');
  });

  test('an unmatched request gets the backend 404, with the default security headers', async () => {
    const kit = await RouteTestKit.of(
      path(
        'known',
        get(() => complete(Status.OK, 'yes')),
      ),
      newSystem(),
    );

    const response = await kit.get('/unknown');

    expect(response.status).toBe(Status.NotFound);
    expect(response.json()).toEqual({ error: 'Not Found' });
    expect(response.headers['x-content-type-options']).toBe('nosniff');
  });

  test('fallback() answers what no route matched', async () => {
    const routes = concat(
      path(
        'known',
        get(() => complete(Status.OK, 'yes')),
      ),
      fallback((request) => complete(Status.NotFound, `no ${request.method} ${request.path}`)),
    );
    const kit = await RouteTestKit.of(routes, newSystem());

    expect((await kit.get('/known')).text()).toBe('yes');
    const missing = await kit.delete('/nowhere');
    expect(missing.status).toBe(Status.NotFound);
    expect(missing.text()).toBe('no DELETE /nowhere');
  });

  test('a throw that escapes the tree reaches withErrorHandler', async () => {
    const routes = get(() => {
      throw new Error('boom');
    });
    const kit = await RouteTestKit.of(routes, newSystem(), (server) =>
      server.withErrorHandler((err) => complete(Status.ServiceUnavailable, `handled ${(err as Error).message}`)),
    );

    const response = await kit.get('/');

    expect(response.status).toBe(Status.ServiceUnavailable);
    expect(response.text()).toBe('handled boom');
  });

  test('the off-origin redirect guard of bind() applies', async () => {
    // A location written by hand, which only the server-level guard sees.
    const routes = get(() => complete(Status.Found, null, { location: 'https://elsewhere.example/' }));
    const kit = await RouteTestKit.of(routes, newSystem());

    const response = await kit.get('/', { headers: { host: 'app.example' } });

    expect(response.status).toBe(Status.InternalServerError);
    expect(response.headers.location).toBeUndefined();
  });

  test('a body over the configured cap is refused 413, as on a bound server', async () => {
    const config = Config.parseString('actor-ts.http.server.max-content-length = 16');
    const kit = await RouteTestKit.of(
      post(() => complete(Status.OK, 'took it')),
      newSystem(config),
    );

    expect((await kit.post('/', { body: 'short' })).status).toBe(Status.OK);
    expect((await kit.post('/', { body: 'x'.repeat(64) })).status).toBe(Status.PayloadTooLarge);
  });

  test('a conflicting tree is refused when the kit binds, as bind() refuses it', async () => {
    const routes = concat(
      get(() => complete(Status.OK, 'a')),
      get(() => complete(Status.OK, 'b')),
    );
    await expect(RouteTestKit.of(routes, newSystem())).rejects.toThrow(/declared more than once/);
  });

  test('upgrade() reports a refusal by the middleware over a websocket route', async () => {
    const kit = await RouteTestKit.of(path('ws', withMiddleware(requireToken, websocketRoute)), newSystem());

    const refused = await kit.upgrade('/ws');
    expect(refused.accepted).toBe(false);
    if (!refused.accepted) expect(refused.response.status).toBe(Status.Unauthorized);

    expect(await kit.upgrade('/ws', { headers: { authorization: 'Bearer ok' } })).toEqual({ accepted: true });
  });

  test('two kits in one system bind side by side, and close() unbinds one', async () => {
    const system = newSystem();
    const first = await RouteTestKit.of(
      get(() => complete(Status.OK, 'first')),
      system,
    );
    const second = await RouteTestKit.of(
      get(() => complete(Status.OK, 'second')),
      system,
    );

    expect((await first.get('/')).text()).toBe('first');
    await first.close();
    expect((await second.get('/')).text()).toBe('second');
    expect(ROUTE_TESTKIT_HOST).toBe('route-testkit');
  });

  test('importing the testkit does not load Fastify', async () => {
    const probe = Bun.spawnSync({
      cmd: [
        process.execPath,
        '-e',
        [
          "await import('./src/testkit/index.ts');",
          'const loaded = Object.keys(require.cache).some((k) => /[\\\\/]node_modules[\\\\/]fastify[\\\\/]/.test(k));',
          'console.log(loaded ? "fastify-loaded" : "clean");',
        ].join('\n'),
      ],
      cwd: `${import.meta.dir}/../../..`,
    });
    expect(new TextDecoder().decode(probe.stdout).trim()).toBe('clean');
  });
});
