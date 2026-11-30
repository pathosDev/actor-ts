import type { Cache } from '../../cache/Cache.js';

/**
 * The first of `methods` that `cache` does not have as a function, or
 * `undefined` when it has them all — `null` and non-objects have none.
 *
 * Exists for the three cache middlewares' validators (#1269).  The type
 * system already says `cache` is a {@link Cache}, but the accepted-input
 * union is `Partial`, and a value that reaches the middleware through an
 * `as` cast, a JavaScript caller or a config-built object is checked by
 * nothing.  A collaborator that is missing a method fails on the first
 * request, and for `rateLimit` that failure lands in the fail-open `catch`,
 * where it reads as a cache outage and lets every request through.  Asking
 * at construction names the field instead.
 */
export function missingCacheMethod(cache: unknown, methods: ReadonlyArray<keyof Cache>): string | undefined {
  if (typeof cache !== 'object' || cache === null) return methods[0];
  const record = cache as Record<string, unknown>;
  return methods.find((method) => typeof record[method] !== 'function');
}
