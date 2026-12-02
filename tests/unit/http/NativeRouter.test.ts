import { describe, expect, test } from 'bun:test';
import { NativeRouter } from '../../../src/http/backend/NativeRouter.js';

/**
 * The native backend's route table (#413).  What every backend does with a
 * route end to end is the shared contract suite's
 * (`tests/integration/in-process/http/HttpBackendSuite.ts`); this pins the
 * matching rules a contract case would only reach by accident — precedence,
 * backtracking, decoding and the trailing-slash edges.
 */
function routerOf(...patterns: string[]): NativeRouter<string> {
  const router = new NativeRouter<string>();
  for (const pattern of patterns) expect(router.add('GET', pattern, pattern)).toBe(true);
  return router;
}

describe('NativeRouter', () => {
  test('a literal segment wins over a parameter, whichever was registered first', () => {
    for (const router of [routerOf('/users/:id', '/users/me'), routerOf('/users/me', '/users/:id')]) {
      expect(router.match('GET', '/users/me')?.value).toBe('/users/me');
      expect(router.match('GET', '/users/42')).toEqual({ value: '/users/:id', params: { id: '42' } });
    }
  });

  test('a parameter wins over a wildcard at the same depth', () => {
    const router = routerOf('/files/*', '/files/:name');
    expect(router.match('GET', '/files/a')?.value).toBe('/files/:name');
    expect(router.match('GET', '/files/a/b')).toEqual({ value: '/files/*', params: { '*': 'a/b' } });
  });

  test('a literal branch that dead-ends deeper falls back to the parameter branch', () => {
    const router = routerOf('/users/me/settings', '/users/:id/posts');
    expect(router.match('GET', '/users/me/posts')).toEqual({ value: '/users/:id/posts', params: { id: 'me' } });
    expect(router.match('GET', '/users/me/settings')?.value).toBe('/users/me/settings');
  });

  test('parameters are percent-decoded; a malformed escape is kept as it came', () => {
    const router = routerOf('/items/:id');
    expect(router.match('GET', '/items/a%20b')?.params).toEqual({ id: 'a b' });
    expect(router.match('GET', '/items/a%2Fb')?.params).toEqual({ id: 'a/b' });
    expect(router.match('GET', '/items/100%')?.params).toEqual({ id: '100%' });
  });

  test('a parameter needs a non-empty segment', () => {
    const router = routerOf('/items/:id');
    expect(router.match('GET', '/items/')).toBeUndefined();
  });

  test('a wildcard takes the encoded rest after its slash, the empty rest included, but not the bare prefix', () => {
    const router = routerOf('/assets/*');
    expect(router.match('GET', '/assets/a/b%20c.txt')?.params).toEqual({ '*': 'a/b%20c.txt' });
    expect(router.match('GET', '/assets/')?.params).toEqual({ '*': '' });
    expect(router.match('GET', '/assets')).toBeUndefined();
  });

  test('the root is a route like any other, and a root wildcard answers it', () => {
    expect(routerOf('/').match('GET', '/')?.value).toBe('/');
    expect(routerOf('/*').match('GET', '/')?.params).toEqual({ '*': '' });
    expect(routerOf('/').match('GET', '/x')).toBeUndefined();
  });

  test('trailing slashes are strict', () => {
    const router = routerOf('/users');
    expect(router.match('GET', '/users')?.value).toBe('/users');
    expect(router.match('GET', '/users/')).toBeUndefined();
  });

  test('methods are kept apart, and a taken method + pattern pair is refused', () => {
    const router = routerOf('/a');
    expect(router.match('POST', '/a')).toBeUndefined();
    expect(router.add('GET', '/a', 'again')).toBe(false);
    expect(router.match('GET', '/a')?.value).toBe('/a');
    expect(router.add('POST', '/a', 'post')).toBe(true);
  });

  test('parameter names may differ per route at one position', () => {
    const router = routerOf('/users/:id', '/users/:userId/posts');
    expect(router.match('GET', '/users/7')?.params).toEqual({ id: '7' });
    expect(router.match('GET', '/users/7/posts')?.params).toEqual({ userId: '7' });
  });

  test('a parameter named __proto__ is an own parameter, not a prototype write', () => {
    const params = routerOf('/x/:__proto__').match('GET', '/x/polluted')!.params;
    expect(Object.hasOwn(params, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(params)).toBe(Object.prototype);
  });

  test('a pattern binding one name twice is refused', () => {
    expect(() => new NativeRouter<string>().add('GET', '/a/:id/b/:id', 'x')).toThrow(/twice/);
  });
});
