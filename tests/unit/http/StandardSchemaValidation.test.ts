import { afterEach, describe, expect, test } from 'bun:test';
import * as v from 'valibot';
import { z } from 'zod';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { NoopLogger } from '../../../src/Logger.js';
import {
  completeJson,
  entity,
  get,
  isStandardSchema,
  MAX_VALIDATION_ISSUES,
  path,
  pathParam,
  post,
  queryParam,
  type StandardSchemaV1,
} from '../../../src/http/index.js';
import { HttpError, Status, type HttpRequest } from '../../../src/http/Types.js';
import { RouteTestKit } from '../../../src/testkit/index.js';

const systems: ActorSystem[] = [];
afterEach(async () => {
  while (systems.length > 0) await systems.pop()!.terminate();
});

async function kitFor(routes: Parameters<typeof RouteTestKit.of>[0]): Promise<RouteTestKit> {
  const systemOptions = ActorSystemOptions.create().withLogger(new NoopLogger());
  const system = ActorSystem.create('standard-schema', systemOptions);
  systems.push(system);
  return RouteTestKit.of(routes, system);
}

function jsonRequest(body: unknown, extra: Partial<HttpRequest> = {}): HttpRequest {
  return {
    method: 'POST',
    path: '/',
    headers: { 'content-type': 'application/json' },
    query: {},
    params: {},
    body: new TextEncoder().encode(JSON.stringify(body)),
    ...extra,
  };
}

async function rejectionOf(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (e) {
    if (e instanceof HttpError) return e;
    throw e;
  }
  throw new Error('expected a rejection');
}

const OrderSchema = z.object({ sku: z.string().min(1), quantity: z.number().int().positive() });

describe('entity(request, schema)', () => {
  test('a valid body comes back as the schema output, typed without a cast', async () => {
    const order = await entity(jsonRequest({ sku: 'A-1', quantity: 2, extra: true }), OrderSchema);
    // A compile-time check as much as a runtime one: `quantity` is a number.
    const quantity: number = order.quantity;
    expect(quantity).toBe(2);
    expect(order).toEqual({ sku: 'A-1', quantity: 2 }); // zod strips the unknown key
  });

  test('an invalid body is a 400 listing each field and its message', async () => {
    const error = await rejectionOf(entity(jsonRequest({ sku: '', quantity: 1.5 }), OrderSchema));
    expect(error.status).toBe(Status.BadRequest);
    expect(error.message).toBe('Invalid request body');
    const issues = error.extra?.issues as Array<{ path: unknown[]; message: string }>;
    expect(issues.map((issue) => issue.path)).toEqual([['sku'], ['quantity']]);
    for (const issue of issues) expect(typeof issue.message).toBe('string');
  });

  test('valibot schemas work too, and their object path segments flatten to keys', async () => {
    const schema = v.object({ address: v.object({ zip: v.pipe(v.string(), v.length(5)) }) });
    const error = await rejectionOf(entity(jsonRequest({ address: { zip: '123' } }), schema));
    const issues = error.extra?.issues as Array<{ path: unknown[] }>;
    expect(issues[0]!.path).toEqual(['address', 'zip']);
    // Only the key: valibot's segment also carries the input, which must not be echoed.
    expect(JSON.stringify(error.extra)).not.toContain('"input"');
    expect(await entity(jsonRequest({ address: { zip: '12345' } }), schema)).toEqual({ address: { zip: '12345' } });
  });

  test('an asynchronous schema is awaited', async () => {
    const asyncSchema: StandardSchemaV1<unknown, string> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: async (value) =>
          typeof value === 'string' ? { value: value.toUpperCase() } : { issues: [{ message: 'not a string' }] },
      },
    };
    expect(await entity(jsonRequest('hi'), asyncSchema)).toBe('HI');
    const error = await rejectionOf(entity(jsonRequest(1), asyncSchema));
    expect(error.extra?.issues).toEqual([{ path: [], message: 'not a string' }]);
  });

  test('a missing body rejects the schema form with the same 400 as before', async () => {
    const error = await rejectionOf(entity(jsonRequest(null, { body: null }), OrderSchema));
    expect(error.message).toBe('Missing request body');
  });

  test('the issue list is capped, and the rest counted', async () => {
    const schema = z.array(z.number());
    const error = await rejectionOf(entity(jsonRequest(Array.from({ length: 500 }, () => 'x')), schema));
    expect((error.extra?.issues as unknown[]).length).toBe(MAX_VALIDATION_ISSUES);
    expect(error.extra?.issuesOmitted).toBe(500 - MAX_VALIDATION_ISSUES);
  });

  test('a schema that throws is the route bug it is, not a 400', async () => {
    const broken: StandardSchemaV1 = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: () => {
          throw new Error('schema bug');
        },
      },
    };
    await expect(entity(jsonRequest({}), broken)).rejects.toThrow('schema bug');
  });

  test('without a schema entity() is the synchronous cast it was', () => {
    const value = entity<{ a: number }>(jsonRequest({ a: 1 }));
    expect(value).toEqual({ a: 1 });
  });
});

describe('queryParam / pathParam with a schema', () => {
  const request: HttpRequest = {
    method: 'GET',
    path: '/orders/42',
    headers: {},
    query: { page: '3', tags: ['a', 'b'] },
    params: { id: '42' },
    body: null,
  };

  test('coerces a query parameter', async () => {
    const page: number = await queryParam(request, 'page', z.coerce.number().int().min(1));
    expect(page).toBe(3);
  });

  test('an absent parameter reaches the schema as undefined, so optionality is the schema’s', async () => {
    expect(await queryParam(request, 'size', z.coerce.number().optional())).toBeUndefined();
    const error = await rejectionOf(queryParam(request, 'size', z.coerce.number().int()));
    expect(error.message).toBe('Invalid query parameter "size"');
  });

  test('a rejected parameter is a 400 whose issue path starts with its name', async () => {
    const error = await rejectionOf(pathParam(request, 'id', z.uuid()));
    expect(error.status).toBe(Status.BadRequest);
    expect((error.extra?.issues as Array<{ path: unknown[] }>)[0]!.path).toEqual(['id']);
  });

  test('a missing path parameter stays a 500, rejected rather than thrown', async () => {
    const pending = pathParam(request, 'absent', z.string());
    expect(pending).toBeInstanceOf(Promise);
    const error = await rejectionOf(pending);
    expect(error.status).toBe(500);
  });

  test('isStandardSchema tells a schema from an EntityOptions value', () => {
    expect(isStandardSchema(OrderSchema)).toBe(true);
    expect(isStandardSchema(v.string())).toBe(true);
    expect(isStandardSchema({ tags: ['date'] })).toBe(false);
    expect(isStandardSchema({ '~standard': { version: 2, validate: () => ({}) } })).toBe(false);
  });
});

describe('end to end, through RouteTestKit', () => {
  test('an invalid body answers 400 with the issues in the JSON body', async () => {
    const routes = path(
      'orders',
      post(async (request) => {
        const order = await entity(request, OrderSchema);
        return completeJson(Status.Created, order);
      }),
    );
    const kit = await kitFor(routes);

    const created = await kit.post('/orders', { body: { sku: 'A-1', quantity: 1 } });
    expect(created.status).toBe(Status.Created);

    const refused = await kit.post('/orders', { body: { sku: 'A-1', quantity: 0 } });
    expect(refused.status).toBe(Status.BadRequest);
    const body = refused.json<{ error: string; issues: Array<{ path: unknown[] }> }>();
    expect(body.error).toBe('Invalid request body');
    expect(body.issues.map((issue) => issue.path)).toEqual([['quantity']]);
  });

  test('a path parameter schema guards the route', async () => {
    const routes = path(
      'orders',
      path(
        ':id',
        get(async (request) => {
          const id = await pathParam(request, 'id', z.coerce.number().int());
          return completeJson(Status.OK, { id, doubled: id * 2 });
        }),
      ),
    );
    const kit = await kitFor(routes);

    expect((await kit.get('/orders/21')).json()).toEqual({ id: 21, doubled: 42 });
    expect((await kit.get('/orders/abc')).status).toBe(Status.BadRequest);
  });
});
