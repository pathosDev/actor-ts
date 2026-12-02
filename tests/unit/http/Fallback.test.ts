import { afterEach, describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { HttpExtensionId } from '../../../src/http/HttpExtension.js';
import { complete, compile, concat, fallback, get, path, type Route } from '../../../src/http/Route.js';
import type { HttpServerBackend, ServerBinding } from '../../../src/http/backend/HttpServerBackend.js';
import { Status } from '../../../src/http/Types.js';
import { LogLevel, NoopLogger } from '../../../src/Logger.js';
import { RouteTestKit } from '../../../src/testkit/index.js';

const live: Array<{ binding: ServerBinding; system: ActorSystem }> = [];
afterEach(async () => {
  while (live.length) {
    const { binding, system } = live.shift()!;
    await binding.unbind();
    await system.terminate();
  }
});

async function start(mk: () => HttpServerBackend, routes: Route): Promise<string> {
  const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  const system = ActorSystem.create('http-fallback-test', sysOptions);
  try {
    const binding = await system.extension(HttpExtensionId).newServerAt('127.0.0.1', 0).useBackend(mk()).bind(routes);
    live.push({ binding, system });
    return `http://${binding.host}:${binding.port}`;
  } catch (e) {
    await system.terminate();
    throw e;
  }
}

describe('fallback() — compile + bind guards', () => {
  test('a fallback scoped under path() throws at compile time', () => {
    expect(() =>
      compile(
        path(
          'api',
          fallback(() => complete(Status.NotFound, '')),
        ),
      ),
    ).toThrow(/root of the route tree/);
  });

  test('two fallbacks are rejected at bind', async () => {
    // Through RouteTestKit (#668): the same bind() guard, no socket.
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const system = ActorSystem.create('http-fallback-test', sysOptions);
    try {
      await expect(
        RouteTestKit.of(
          concat(
            fallback(() => complete(Status.NotFound, 'a')),
            fallback(() => complete(Status.NotFound, 'b')),
          ),
          system,
        ),
      ).rejects.toThrow(/exactly one not-found handler/);
    } finally {
      await system.terminate();
    }
  });

  test('a single fallback answers every unmatched method and path', async () => {
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const system = ActorSystem.create('http-fallback-test', sysOptions);
    try {
      const kit = await RouteTestKit.of(
        concat(
          path(
            'known',
            get(() => complete(Status.OK, 'known')),
          ),
          fallback((request) => complete(Status.NotFound, `missing ${request.method} ${request.path}`)),
        ),
        system,
      );
      expect((await kit.get('/known')).text()).toBe('known');
      for (const method of ['GET', 'POST', 'OPTIONS'] as const) {
        const response = await kit.request(method, '/elsewhere');
        expect(response.status).toBe(Status.NotFound);
        expect(response.text()).toBe(`missing ${method} /elsewhere`);
      }
    } finally {
      await system.terminate();
    }
  });

  test('a backend without a setNotFound hook is rejected at bind', async () => {
    const stub: HttpServerBackend = {
      name: 'stub',
      registerRoute() {},
      async listen(host, port) {
        return { host, port, async unbind() {} };
      },
    };
    await expect(
      start(
        () => stub,
        fallback(() => complete(Status.NotFound, '')),
      ),
    ).rejects.toThrow(/does not support fallback/);
  });
});
