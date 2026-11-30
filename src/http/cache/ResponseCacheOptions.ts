/**
 * Options for the {@link cached} middleware, and the validator that checks
 * them once, when `cached(...)` is called.
 *
 * Only the type and the validator live here — `cached` takes a plain
 * object and has no builder (#1269 added the validator it lacked; giving
 * it the full builder triple is a separate change).
 */
import { OptionsValidator } from '../../util/OptionsValidator.js';
import type { Cache } from '../../cache/Cache.js';
import type { HttpRequest } from '../Types.js';
import { missingCacheMethod } from './CacheShape.js';

export type ResponseCacheOptions = {
  /** Backing cache. */
  readonly cache: Cache;
  /** TTL on stored responses (milliseconds).  Required — no TTL invites unbounded growth. */
  readonly ttlMs: number;
  /** Identity function — derives the cache key from the request. */
  readonly key: (request: HttpRequest) => string | Promise<string>;
  /**
   * Cache-key namespace prepended to the user key.  Default `'rsp:'` so
   * multiple response-caches in one Redis don't collide.
   */
  readonly keyPrefix?: string;
  /**
   * Status codes whose responses are cacheable.  Default `[200]` — only
   * 2xx are cached.  Pass `[200, 404]` if you want to cache "not found"
   * responses (saves repeat lookups when callers query unknown ids).
   *
   * This decides what is stored, not what is shared: concurrent misses on
   * one key collapse onto a single handler run whatever status it answers.
   */
  readonly cacheStatuses?: ReadonlyArray<number>;
  /**
   * Per-caller scope folded into the cache key, so a cached response is
   * only ever replayed to the caller it was produced for — the counterpart
   * of `idempotent()`'s option of the same name.
   *
   * Configuring it is also the opt-in for caching requests that carry
   * credentials (`Authorization`, `Proxy-Authorization`, `Cookie`): without
   * it they bypass the cache, because nothing else in the key says whose
   * response it is.  Derive the scope from what a middleware **verified**
   * (`jwtClaimsOf(request)?.sub`), never from a raw header the client could
   * set to someone else's id.  For an endpoint whose response genuinely does
   * not depend on the caller, `() => 'public'` says exactly that.
   *
   * The scope is URI-encoded into the key (`<keyPrefix><scope>:<key>`), so a
   * scope containing `:` cannot collide with a differently split one.
   */
  readonly identity?: (request: HttpRequest) => string | Promise<string>;
};

/**
 * Validates {@link ResponseCacheOptions}: `cache`, `key` and `ttlMs` are
 * required and `ttlMs` must be a positive finite number of milliseconds.
 *
 * The options type marks the three as required, but nothing enforced it at
 * run time (#1269): a value that reached `cached` through an `as` cast or
 * from JavaScript failed on its first request instead — a `TypeError` from
 * the missing `key` or `cache`, answered 500.  The cache is also asked for
 * the two methods the middleware calls.
 */
export class ResponseCacheOptionsValidator extends OptionsValidator<ResponseCacheOptions> {
  constructor() {
    super('ResponseCacheOptions');
  }
  protected rules(s: Partial<ResponseCacheOptions>): void {
    if (s.cache === undefined) this.fail('cache', 'is required');
    const missing = missingCacheMethod(s.cache, ['get', 'set']);
    if (missing !== undefined) this.fail('cache', `must be a Cache (it has no ${missing} method)`);
    if (s.key === undefined) this.fail('key', 'is required');
    if (typeof s.key !== 'function') this.fail('key', 'must be a function of the request', s.key);
    if (s.ttlMs === undefined) this.fail('ttlMs', 'is required');
    this.positiveNumber('ttlMs');
  }
}
