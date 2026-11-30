import { describe, expect, test } from 'bun:test';
import type { Cache } from '../../../../src/cache/Cache.js';
import { InMemoryCache } from '../../../../src/cache/InMemoryCache.js';
import { idempotent } from '../../../../src/http/cache/IdempotencyKey.js';
import { IdempotencyOptions } from '../../../../src/http/cache/IdempotencyOptions.js';
import { rateLimit } from '../../../../src/http/cache/RateLimit.js';
import { RateLimitOptions } from '../../../../src/http/cache/RateLimitOptions.js';
import { cached, type ResponseCacheOptions } from '../../../../src/http/cache/ResponseCache.js';
import { complete } from '../../../../src/http/Route.js';
import { Status, type HttpRequest } from '../../../../src/http/Types.js';
import { OptionsError } from '../../../../src/util/OptionsValidator.js';

/**
 * #1269: the three cache middlewares used to check only the optional fields,
 * so an omitted collaborator compiled and reached production.  The sharp
 * case is `rateLimit` without `cache`: the `TypeError` landed in the
 * fail-open `catch`, every request passed, and the limiter was absent with
 * nothing anywhere saying so.  Each omission must now fail at construction,
 * naming its field, before a single request is wrapped.
 */

const request: HttpRequest = { method: 'GET', path: '/', headers: {}, query: {}, params: {}, body: null };
const ok = () => complete(Status.OK, { ok: true });
const key = () => 'k';

function refusal(build: () => unknown): OptionsError {
  try {
    build();
  } catch (error) {
    if (error instanceof OptionsError) return error;
    throw error;
  }
  throw new Error('expected an OptionsError at construction, but nothing was thrown');
}

describe('rateLimit — required fields are checked at construction (#1269)', () => {
  const complete = { cache: new InMemoryCache(), windowMs: 60_000, max: 1, key };

  for (const field of ['cache', 'key', 'windowMs', 'max'] as const) {
    test(`without ${field}: OptionsError naming it`, () => {
      const { [field]: _omitted, ...rest } = complete;
      const error = refusal(() => rateLimit(rest));
      expect(error.field).toBe(field);
      expect(error.message).toContain(`RateLimitOptions: ${field} is required`);
    });
  }

  test('the builder is held to the same rule', () => {
    const rateLimitOptions = RateLimitOptions.create()
      .withWindowMs(60_000)
      .withMax(1)
      .withKey(key);
    expect(refusal(() => rateLimit(rateLimitOptions)).field).toBe('cache');
  });

  test('a cache without the method the limiter calls is refused too', () => {
    const notACache = { get: async () => undefined } as unknown as Cache;
    const error = refusal(() => rateLimit({ ...complete, cache: notACache }));
    expect(error.field).toBe('cache');
  });

  test('a key that is not a function is refused', () => {
    const error = refusal(() => rateLimit({ ...complete, key: 'k' as unknown as () => string }));
    expect(error.field).toBe('key');
  });

  test('a complete set still limits', async () => {
    const handler = rateLimit(complete)(ok);
    expect((await handler(request)).status).toBe(200);
    expect((await handler(request)).status).toBe(Status.TooManyRequests);
  });
});

describe('idempotent — required cache is checked at construction (#1269)', () => {
  test('without cache: OptionsError naming it', () => {
    const error = refusal(() => idempotent({ ttlMs: 60_000 }));
    expect(error.field).toBe('cache');
    expect(error.message).toContain('IdempotencyOptions: cache is required');
  });

  test('the builder is held to the same rule', () => {
    const idempotencyOptions = IdempotencyOptions.create().withTtlMs(60_000);
    expect(refusal(() => idempotent(idempotencyOptions)).field).toBe('cache');
  });

  test('a cache without the methods the middleware calls is refused', () => {
    const notACache = { incr: async () => 1 } as unknown as Cache;
    expect(refusal(() => idempotent({ cache: notACache })).field).toBe('cache');
  });
});

describe('cached — required fields are checked at construction (#1269)', () => {
  const complete: ResponseCacheOptions = { cache: new InMemoryCache(), ttlMs: 60_000, key };

  for (const field of ['cache', 'key', 'ttlMs'] as const) {
    test(`without ${field}: OptionsError naming it`, () => {
      const { [field]: _omitted, ...rest } = complete;
      const error = refusal(() => cached(rest as ResponseCacheOptions));
      expect(error.field).toBe(field);
      expect(error.message).toContain(`ResponseCacheOptions: ${field} is required`);
    });
  }

  test('a non-positive ttlMs is an OptionsError, like the other two families', () => {
    expect(refusal(() => cached({ ...complete, ttlMs: 0 })).field).toBe('ttlMs');
  });

  test('a key that is not a function is refused', () => {
    const error = refusal(() => cached({ ...complete, key: 'k' as unknown as () => string }));
    expect(error.field).toBe('key');
  });

  test('a cache without the methods cached() calls is refused', () => {
    const notACache = { incr: async () => 1 } as unknown as Cache;
    expect(refusal(() => cached({ ...complete, cache: notACache })).field).toBe('cache');
  });

  test('a complete set still caches', async () => {
    let calls = 0;
    const handler = cached(complete)(() => { calls++; return ok(); });
    await handler(request);
    await handler(request);
    expect(calls).toBe(1);
  });
});
