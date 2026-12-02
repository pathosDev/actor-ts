import { describe, expect, test } from 'bun:test';
import type { Cache } from '../../../../src/cache/Cache.js';
import { InMemoryCache } from '../../../../src/cache/InMemoryCache.js';
import { idempotent } from '../../../../src/http/cache/IdempotencyKey.js';
import { Status, type HttpRequest, type HttpResponse } from '../../../../src/http/Types.js';

/**
 * #1308: `encodeResponse` special-cased `Uint8Array` and passed every other
 * body through, so a `ReadableStream` went into the cache as itself.  A
 * serialising cache stored `{}`; `InMemoryCache` stored a stream the first
 * response had already drained.  Either way the replay — the whole point of
 * an `Idempotency-Key` — answered 200 with the original content type and a
 * wrong body, and the client acted on it.  A stream is one-shot and cannot be
 * replayed, and the handler's side effects already happened, so the replay
 * now says exactly that instead of running the handler twice.
 */

const request: HttpRequest = {
  method: 'POST',
  path: '/exports',
  headers: { 'idempotency-key': 'k1' },
  query: {},
  params: {},
  body: null,
};

function streamOf(text: string): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
}

/** A cache that stores what `JSON.stringify` makes of a value, as Redis and Memcached do. */
function serialisingCache(): Cache {
  const inner = new InMemoryCache();
  return new Proxy(inner, {
    get(target, property, receiver) {
      if (property === 'set') {
        return (key: string, value: unknown, ttlMs?: number) => target.set(key, JSON.parse(JSON.stringify(value)), ttlMs);
      }
      const member = Reflect.get(target, property, receiver);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  }) as Cache;
}

for (const [label, makeCache] of [
  ['InMemoryCache', () => new InMemoryCache()],
  ['a serialising cache', serialisingCache],
] as const) {
  describe(`idempotent over ${label}: a streamed response is never replayed as a success (#1308)`, () => {
    test('the first answer is the stream, untouched', async () => {
      const handler = idempotent({ cache: makeCache() })(
        (): HttpResponse => ({ status: Status.OK, body: streamOf('report'), contentType: 'text/csv' }),
      );
      const first = await handler(request);
      expect(first.status).toBe(Status.OK);
      expect(await new Response(first.body as ReadableStream).text()).toBe('report');
    });

    test('a retry with the same key is told the response cannot be replayed, and the handler does not run again', async () => {
      let runs = 0;
      const handler = idempotent({ cache: makeCache() })((): HttpResponse => {
        runs++;
        return { status: Status.OK, body: streamOf('report'), contentType: 'text/csv' };
      });
      await handler(request);
      const replay = await handler(request);

      expect(runs).toBe(1);
      expect(replay.status).not.toBe(Status.OK);
      expect(JSON.stringify(replay.body)).toContain('stream');
      expect(replay.contentType).not.toBe('text/csv');
    });
  });
}
