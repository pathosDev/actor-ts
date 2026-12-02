/**
 * Smoke case: `RouteTestKit` drives a route tree in-process on every runtime
 * (#668).
 *
 * Runtime-sensitive because the kit rests on the native backend's request
 * pipeline run without a listener (#413) — Web `Headers`, `URLSearchParams`
 * and `ReadableStream` bodies, which each runtime implements on its own.  A
 * runtime that disagreed about any of them would leave the kit working on
 * Bun, where the unit suite runs, and on nothing else; and a kit that needs a
 * socket somewhere would defeat its purpose.
 */
export const name = 'route testkit in-process';
export const description = 'a route tree answers params, JSON bodies, the fallback and an upgrade refusal without a socket';

export async function run({ actorTs, loadEntry }) {
  const { ActorSystem, ActorSystemOptions, LogLevel, NoopLogger } = actorTs;
  const { HttpError, complete, completeJson, concat, fallback, get, path, post, withMiddleware } = await loadEntry('http');
  const { RouteTestKit } = await loadEntry('testkit');

  const systemOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  const system = ActorSystem.create('smoke-route-testkit', systemOptions);
  try {
    const websocketRoute = { kind: 'websocket', connect: () => {}, resolvePolicy: () => ({}) };
    const routes = concat(
      path(
        'users',
        path(
          ':id',
          get((request) => completeJson(200, { id: request.params.id })),
        ),
      ),
      path(
        'echo',
        post((request) => complete(200, new TextDecoder().decode(request.body))),
      ),
      path(
        'ws',
        withMiddleware(() => {
          throw new HttpError(401, 'no');
        }, websocketRoute),
      ),
      fallback((request) => complete(404, `missing ${request.path}`)),
    );
    const kit = await RouteTestKit.of(routes, system);

    const user = await kit.get('/users/7');
    assert(user.status === 200, `GET /users/7 answered ${user.status}`);
    assert(user.json().id === '7', `GET /users/7 answered ${user.text()}`);

    const echo = await kit.post('/echo', { body: { a: 1 } });
    assert(echo.text() === '{"a":1}', `POST /echo answered ${echo.text()}`);

    const missing = await kit.get('/nowhere');
    assert(
      missing.status === 404 && missing.text() === 'missing /nowhere',
      `the fallback answered ${missing.status} ${missing.text()}`,
    );

    const upgrade = await kit.upgrade('/ws');
    assert(!upgrade.accepted && upgrade.response.status === 401, `the refused upgrade read as ${JSON.stringify(upgrade)}`);

    await kit.close();
  } finally {
    await system.terminate();
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
