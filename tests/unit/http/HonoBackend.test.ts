import { afterEach, describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { HonoBackend, readBufferedAmount } from '../../../src/http/backend/HonoBackend.js';
import { HonoBackendOptions } from '../../../src/http/backend/HonoBackendOptions.js';
import { HttpExtensionId } from '../../../src/http/HttpExtension.js';
import { complete, completeJson, concat, del, get, path, post, put } from '../../../src/http/Route.js';
import { entity } from '../../../src/http/Marshalling.js';
import type { ServerBinding } from '../../../src/http/backend/HttpServerBackend.js';
import { HttpError, Status, type HttpRequest } from '../../../src/http/Types.js';
import { DEFAULT_PRE_ATTACH_BUFFER_LIMITS } from '../../../src/http/websocket/SocketAdapter.js';
import { LogLevel, NoopLogger } from '../../../src/Logger.js';
import type { Route } from '../../../src/http/Route.js';

const bindings: Array<{ binding: ServerBinding; system: ActorSystem }> = [];

afterEach(async () => {
  while (bindings.length) {
    const { binding, system } = bindings.shift()!;
    await binding.unbind();
    await system.terminate();
  }
});

async function startServer(routes: Route): Promise<{ url: string; system: ActorSystem; binding: ServerBinding }> {
  const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  const system = ActorSystem.create('http-hono-test', sysOptions);
  const ext = system.extension(HttpExtensionId);
  const backend = new HonoBackend();
  const binding = await ext.newServerAt('127.0.0.1', 0).useBackend(backend).bind(routes);
  bindings.push({ binding, system });
  return { url: `http://${binding.host}:${binding.port}`, system, binding };
}

describe('HonoBackend — plain routes', () => {
  test('GET returns the body and status', async () => {
    const { url } = await startServer(get(() => complete(Status.OK, 'hello')));
    const response = await fetch(`${url}/`);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('hello');
  });

  test('404 on unknown path', async () => {
    const { url } = await startServer(
      path(
        'known',
        get(() => complete(Status.OK, '')),
      ),
    );
    const response = await fetch(`${url}/missing`);
    expect(response.status).toBe(404);
  });

  test('JSON body encodes correctly', async () => {
    const { url } = await startServer(get(() => completeJson(Status.OK, { a: 1, b: 'two' })));
    const response = await fetch(`${url}/`);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({ a: 1, b: 'two' });
  });

  test('entity() decodes a JSON POST body', async () => {
    const { url } = await startServer(
      path(
        'echo',
        post(async (request) => {
          const body = entity<{ who: string }>(request);
          return completeJson(Status.OK, { hi: body.who });
        }),
      ),
    );
    const response = await fetch(`${url}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ who: 'world' }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ hi: 'world' });
  });

  // #669 — the backend hands raw bytes to the DSL for every content-type, so
  // a form POST must decode rather than die in JSON.parse, and a type nothing
  // decodes must be a 415 that names what it would have taken.
  test('entity() decodes a urlencoded form POST (#669)', async () => {
    const { url } = await startServer(
      path(
        'form',
        post(async (request) => {
          const body = entity<{ name: string }>(request);
          return completeJson(Status.OK, { hi: body.name });
        }),
      ),
    );
    const response = await fetch(`${url}/form`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'name=Ada&age=36',
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ hi: 'Ada' });
  });

  test('an unknown content-type answers 415 with the accepted types (#669)', async () => {
    const { url } = await startServer(
      path(
        'echo',
        post(async (request) => completeJson(Status.OK, entity(request) as object)),
      ),
    );
    const response = await fetch(`${url}/echo`, {
      method: 'POST',
      headers: { 'content-type': 'text/xml' },
      body: '<order/>',
    });
    expect(response.status).toBe(415);
    expect(response.headers.get('accept')).toContain('application/x-www-form-urlencoded');
    const payload = (await response.json()) as { accepted: string[] };
    expect(payload.accepted).toContain('application/json');
  });

  test('path parameters are exposed on request.params', async () => {
    const { url } = await startServer(
      path(
        'users/:id',
        get((request) => completeJson(Status.OK, { id: request.params.id })),
      ),
    );
    const response = await fetch(`${url}/users/42`);
    expect(await response.json()).toEqual({ id: '42' });
  });

  test('HttpError is turned into the right status', async () => {
    const { url } = await startServer(
      path(
        'fail',
        get(() => {
          throw new HttpError(Status.BadRequest, 'bad-request', { detail: 'x' });
        }),
      ),
    );
    const response = await fetch(`${url}/fail`);
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string; detail?: string };
    expect(body.error).toBe('bad-request');
    expect(body.detail).toBe('x');
  });

  test('generic thrown errors become 500', async () => {
    const { url } = await startServer(
      path(
        'boom',
        get(() => {
          throw new Error('kaboom');
        }),
      ),
    );
    const response = await fetch(`${url}/boom`);
    expect(response.status).toBe(500);
  });

  test('query parameters are exposed on request.query', async () => {
    const { url } = await startServer(
      path(
        'search',
        get((request) => completeJson(Status.OK, { q: request.query.q ?? null })),
      ),
    );
    const response = await fetch(`${url}/search?q=hello`);
    expect(await response.json()).toEqual({ q: 'hello' });
  });

  test('PUT round-trips raw bytes', async () => {
    const { url } = await startServer(
      path(
        'raw',
        put(async (request) => {
          const len = request.body?.byteLength ?? 0;
          return completeJson(Status.OK, { len });
        }),
      ),
    );
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const response = await fetch(`${url}/raw`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: payload,
    });
    expect(await response.json()).toEqual({ len: 8 });
  });

  test('combined CRUD shape serves four routes under one prefix', async () => {
    const state: Record<string, string> = {};
    const routes = path(
      'users',
      concat(
        get(() => completeJson(Status.OK, state)),
        post(async (request) => {
          const body = entity<{ id: string; name: string }>(request);
          state[body.id] = body.name;
          return completeJson(Status.Created, state);
        }),
        path(
          ':id',
          concat(
            get((request) => {
              const count = state[request.params.id];
              return count
                ? completeJson(Status.OK, { id: request.params.id, name: count })
                : complete(Status.NotFound, 'not-found');
            }),
            del((request) => {
              delete state[request.params.id];
              return complete(Status.NoContent);
            }),
          ),
        ),
      ),
    );
    const { url } = await startServer(routes);

    const created = await fetch(`${url}/users`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: '1', name: 'alice' }),
    });
    expect(created.status).toBe(201);

    const list = await fetch(`${url}/users`);
    expect(await list.json()).toEqual({ '1': 'alice' });

    const one = await fetch(`${url}/users/1`);
    expect(await one.json()).toEqual({ id: '1', name: 'alice' });

    const dropped = await fetch(`${url}/users/1`, { method: 'DELETE' });
    expect(dropped.status).toBe(204);

    const afterDelete = await fetch(`${url}/users/1`);
    expect(afterDelete.status).toBe(404);
  });
});

describe('HonoBackend — remoteAddress wiring (#312)', () => {
  test('populates request.remoteAddress best-effort (Bun runtime, env.requestIP)', async () => {
    let captured: string | undefined;
    const { url } = await startServer(
      get((request) => {
        captured = request.remoteAddress;
        return complete(Status.OK, 'ok');
      }),
    );
    await fetch(`${url}/`);
    // Hono on Bun: `c.env.requestIP(request.raw)` may or may not be
    // populated depending on the adapter version.  When it IS,
    // we get an IP string; when it isn't, remoteAddress stays
    // undefined — which is correct fail-secure behaviour (the
    // downstream `IpAllowlist` defaults to 403 on missing IP).
    // The acceptance criterion: either undefined OR a string that
    // looks like an IP.  Either is a valid outcome; what we forbid
    // is "garbage non-IP string".
    if (captured !== undefined) {
      expect(typeof captured).toBe('string');
      expect(captured.length).toBeGreaterThan(0);
      expect(/^[0-9a-fA-F.:]+$/.test(captured)).toBe(true);
    }
  });
});

describe('HonoBackend — custom handlers', () => {
  test('setNotFound delivers a custom 404 body', async () => {
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const system = ActorSystem.create('http-hono-custom', sysOptions);
    const ext = system.extension(HttpExtensionId);
    const backend = new HonoBackend();
    backend.setNotFound(() => completeJson(Status.NotFound, { oops: true }));
    const binding = await ext
      .newServerAt('127.0.0.1', 0)
      .useBackend(backend)
      .bind(
        path(
          'hi',
          get(() => complete(Status.OK, 'hi')),
        ),
      );
    bindings.push({ binding, system });

    const response = await fetch(`http://127.0.0.1:${binding.port}/missing`);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ oops: true });
  });

  test('setErrorHandler overrides the default 500 shape', async () => {
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const system = ActorSystem.create('http-hono-err', sysOptions);
    const ext = system.extension(HttpExtensionId);
    const backend = new HonoBackend();
    backend.setErrorHandler((err) => completeJson(Status.InternalServerError, { custom: true, name: (err as Error).name }));
    const binding = await ext
      .newServerAt('127.0.0.1', 0)
      .useBackend(backend)
      .bind(
        path(
          'boom',
          get(() => {
            throw new Error('x');
          }),
        ),
      );
    bindings.push({ binding, system });

    const response = await fetch(`http://127.0.0.1:${binding.port}/boom`);
    const body = (await response.json()) as { custom: boolean; name: string };
    expect(body.custom).toBe(true);
    expect(body.name).toBe('Error');
  });
});

describe('HonoBackend — body size limit', () => {
  test('413 when payload exceeds maxBodyBytes', async () => {
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const system = ActorSystem.create('http-hono-413', sysOptions);
    const ext = system.extension(HttpExtensionId);
    const honoOptions = HonoBackendOptions.create().withMaxBodyBytes(16);
    const backend = new HonoBackend(honoOptions);
    const binding = await ext
      .newServerAt('127.0.0.1', 0)
      .useBackend(backend)
      .bind(
        path(
          'up',
          post(() => complete(Status.OK, 'ok')),
        ),
      );
    bindings.push({ binding, system });

    const big = new Uint8Array(64);
    const response = await fetch(`http://127.0.0.1:${binding.port}/up`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: big,
    });
    expect(response.status).toBe(413);
  });

  // security audit HTTP-1: the oversize request must be rejected before
  // the handler runs (previously the whole body was buffered first).
  test('oversize request never reaches the handler', async () => {
    let called = false;
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const system = ActorSystem.create('http-hono-413-guard', sysOptions);
    const ext = system.extension(HttpExtensionId);
    const honoOptions = HonoBackendOptions.create().withMaxBodyBytes(16);
    const backend = new HonoBackend(honoOptions);
    const binding = await ext
      .newServerAt('127.0.0.1', 0)
      .useBackend(backend)
      .bind(
        path(
          'up',
          post(() => {
            called = true;
            return complete(Status.OK, 'ok');
          }),
        ),
      );
    bindings.push({ binding, system });

    const response = await fetch(`http://127.0.0.1:${binding.port}/up`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: new Uint8Array(64),
    });
    expect(response.status).toBe(413);
    expect(called).toBe(false);
  });

  test('a body at/under the cap still reaches the handler', async () => {
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const system = ActorSystem.create('http-hono-under-cap', sysOptions);
    const ext = system.extension(HttpExtensionId);
    const honoOptions = HonoBackendOptions.create().withMaxBodyBytes(16);
    const backend = new HonoBackend(honoOptions);
    const binding = await ext
      .newServerAt('127.0.0.1', 0)
      .useBackend(backend)
      .bind(
        path(
          'up',
          post((request) => completeJson(Status.OK, { len: request.body?.byteLength ?? 0 })),
        ),
      );
    bindings.push({ binding, system });

    const response = await fetch(`http://127.0.0.1:${binding.port}/up`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: new Uint8Array(8),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ len: 8 });
  });
});

// `contentLengthExceeds` moved to HttpServerBackend.ts when Express started
// sharing it — its unit tests live in BodySizeParity.test.ts (#357).

describe('HonoBackend — readBufferedAmount (WS-4 backpressure signal)', () => {
  test('Bun-style getBufferedAmount()', () => {
    expect(readBufferedAmount({ getBufferedAmount: () => 42 })).toBe(42);
  });
  test('Node/Deno-style numeric .bufferedAmount', () => {
    expect(readBufferedAmount({ bufferedAmount: 17 })).toBe(17);
  });
  test('unknown / missing / bogus shapes → 0 (guard stays off)', () => {
    expect(readBufferedAmount(undefined)).toBe(0);
    expect(readBufferedAmount(null)).toBe(0);
    expect(readBufferedAmount({})).toBe(0);
    expect(readBufferedAmount({ bufferedAmount: 'nope' })).toBe(0);
    expect(readBufferedAmount({ getBufferedAmount: () => NaN })).toBe(0);
  });
});

describe('HttpExtension + HonoBackend — client round-trip', () => {
  test('HttpClient.post round-trips JSON through a Hono server', async () => {
    const { url, system } = await startServer(
      path(
        'echo',
        post(async (request) => completeJson(Status.OK, entity(request) as object)),
      ),
    );
    const client = system.extension(HttpExtensionId).client;
    const response = await client.post(`${url}/echo`, { body: { hello: 'world' } });
    expect(response.status).toBe(200);
    expect(response.json<{ hello: string }>()).toEqual({ hello: 'world' });
  });
});

/* ------------- security: an out-of-range status (#1362) ------------------ */

/**
 * `new Response(null, { status })` throws a `RangeError` outside `101` and
 * `[200, 599]`, and every status reaching `writeResponse` comes from code the
 * backend does not control — a route handler, the `notFound` fallback, a
 * WebSocket `authorize` guard (the shape the issue was filed from), or a
 * `HttpError` whose `status` is not validated at construction.
 *
 * The status alone cannot carry these assertions, and that is the trap: on the
 * route path Hono catches the `RangeError` in `onError` and answers **500**
 * either way, so a test that only read `response.status` would have passed
 * against the unfixed tree.  What separates them is *which* 500: the pre-fix
 * one is `onError`'s generic body, the fixed one is the response the handler
 * actually built, with only its impossible status replaced.
 */
describe('HonoBackend — an out-of-range status is answered, not thrown (#1362)', () => {
  const outOfRange: ReadonlyArray<number> = [0, 99, 100, 600, 999, -1, Number.NaN, 200.5];

  test.each(outOfRange as number[])('status %p degrades to 500 and keeps the body', async (status) => {
    const { url } = await startServer(get(() => complete(status, 'handler body')));
    const response = await fetch(`${url}/`);
    expect(response.status).toBe(500);
    // The discriminator.  `onError`'s fallback body is
    // `{"error":"Internal Server Error"}`; reaching the handler's own body
    // proves the response was built rather than salvaged from a throw.
    expect(await response.text()).toBe('handler body');
  });

  test('a HttpError with an impossible status still answers, not resets', async () => {
    // Worse than the route path: this construction lives *inside* `onError`,
    // which is the last handler in the chain, so a throw there has nothing
    // left to catch it.
    const { url } = await startServer(
      get(() => {
        throw new HttpError(0, 'guard miscomputed');
      }),
    );
    const response = await fetch(`${url}/`);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'guard miscomputed' });
  });

  test('every status the constructor accepts is still passed through unchanged', async () => {
    // The guard must degrade only what it has to.  An implementation that
    // answered 500 for everything passes every assertion above.
    for (const status of [200, 204, 301, 404, 418, 500, 599]) {
      const { url } = await startServer(get(() => complete(status, null)));
      expect((await fetch(`${url}/`)).status).toBe(status);
    }
  });
});

describe('HonoBackend — a query parameter named __proto__ arrives as an own parameter', () => {
  // Hono hands the parameters over in a null-prototype record, and the backend
  // copies them into the request's query.  A parameter named `__proto__` is an
  // own parameter there like any other, and the query keeps the prototype it
  // was made with, so it carries exactly the parameters that were sent.  Both
  // copies are pinned: the route request and the WebSocket upgrade request.
  // Whether the copy keeps `Object.prototype` or has none is left open.
  type QueryShape = {
    readonly own: boolean;
    readonly value: unknown;
    readonly prototypeUntouched: boolean;
    readonly indexZero: unknown;
    readonly keys: readonly string[];
  };
  const shapeOf = (query: HttpRequest['query']): QueryShape => {
    const prototype: unknown = Object.getPrototypeOf(query);
    return {
      own: Object.hasOwn(query, '__proto__'),
      value: Object.getOwnPropertyDescriptor(query, '__proto__')?.value ?? null,
      prototypeUntouched: prototype === Object.prototype || prototype === null,
      indexZero: (query as Record<string, unknown>)['0'] ?? null,
      keys: Object.keys(query),
    };
  };
  const repeated: QueryShape = {
    own: true,
    value: ['a', 'b'],
    prototypeUntouched: true,
    indexZero: null,
    keys: ['__proto__', 'q'],
  };
  const single: QueryShape = { own: true, value: 'a', prototypeUntouched: true, indexZero: null, keys: ['__proto__'] };

  test('on a route request, repeated and single', async () => {
    const { url } = await startServer(get((request) => completeJson(Status.OK, shapeOf(request.query))));

    expect(await (await fetch(`${url}/?__proto__=a&__proto__=b&q=1`)).json()).toEqual(repeated);
    expect(await (await fetch(`${url}/?__proto__=a`)).json()).toEqual(single);
  });

  test('on a WebSocket upgrade request, repeated and single', async () => {
    // The route's authorize hook sees the request the upgrade guard builds,
    // and answering it ends the exchange before any upgrade.
    const seen: QueryShape[] = [];
    const backend = new HonoBackend();
    backend.registerWebSocket({
      pattern: '/socket',
      maxFrameBytes: 1024,
      preAttachBuffer: DEFAULT_PRE_ATTACH_BUFFER_LIMITS,
      authorize: async (request) => {
        seen.push(shapeOf(request.query));
        return complete(Status.Forbidden, 'no');
      },
      onConnection: () => {
        /* never reached: authorize answers first */
      },
    });
    const binding = await backend.listen('127.0.0.1', 0);
    try {
      const url = `http://${binding.host}:${binding.port}/socket`;
      // An upgrade request proper: a plain GET is not the socket's, and goes
      // on to the HTTP routes without meeting the guard at all.
      const upgrade = { headers: UPGRADE_HEADERS };
      expect((await fetch(`${url}?__proto__=a&__proto__=b&q=1`, upgrade)).status).toBe(Status.Forbidden);
      expect((await fetch(`${url}?__proto__=a`, upgrade)).status).toBe(Status.Forbidden);
    } finally {
      await binding.unbind();
    }

    expect(seen).toEqual([repeated, single]);
  });
});

/** What makes a `fetch` an upgrade request as far as routing is concerned. */
const UPGRADE_HEADERS = {
  upgrade: 'websocket',
  connection: 'Upgrade',
  'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  'sec-websocket-version': '13',
};

/**
 * Hono runs every handler whose pattern matches, in registration order, so a
 * WebSocket route registered after an HTTP wildcard never saw its upgrade: the
 * wildcard answered it.  DevTools serves its UI from exactly such a wildcard
 * beside `api/ws`, and on this backend the tap answered `404 no such DevTools
 * asset: api/ws`.  The socket's routes go first now, and pass on whatever is
 * not an upgrade.
 */
describe('HonoBackend — a WebSocket route beside an HTTP wildcard', () => {
  async function listenWithWildcard(seen: string[]): Promise<ServerBinding> {
    const backend = new HonoBackend();
    backend.registerRoute({ method: 'GET', pattern: '/*', handler: () => complete(Status.OK, 'wildcard') });
    backend.registerWebSocket({
      pattern: '/socket',
      maxFrameBytes: 1024,
      preAttachBuffer: DEFAULT_PRE_ATTACH_BUFFER_LIMITS,
      authorize: async (request) => {
        seen.push(request.path);
        return complete(Status.Forbidden, 'the socket guard answered');
      },
      onConnection: () => {
        /* never reached: authorize answers first */
      },
    });
    return backend.listen('127.0.0.1', 0);
  }

  test('an upgrade reaches the socket route, not the wildcard', async () => {
    const seen: string[] = [];
    const binding = await listenWithWildcard(seen);
    try {
      const response = await fetch(`http://${binding.host}:${binding.port}/socket`, { headers: UPGRADE_HEADERS });
      expect(response.status).toBe(Status.Forbidden);
      expect(await response.text()).toBe('the socket guard answered');
    } finally {
      await binding.unbind();
    }
    expect(seen).toEqual(['/socket']);
  });

  test('a plain GET on the socket path reaches the HTTP route, past the guard', async () => {
    const seen: string[] = [];
    const binding = await listenWithWildcard(seen);
    try {
      const response = await fetch(`http://${binding.host}:${binding.port}/socket`);
      expect(response.status).toBe(Status.OK);
      expect(await response.text()).toBe('wildcard');
    } finally {
      await binding.unbind();
    }
    expect(seen).toEqual([]);
  });
});
