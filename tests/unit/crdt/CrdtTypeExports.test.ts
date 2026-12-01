import { describe, expect, test } from 'bun:test';
import type { DistributedDataHandle } from '../../../src/crdt/index.js';

/**
 * Type-only names the `actor-ts/crdt` barrel has to carry.
 *
 * `tests/unit/ExportSurface.test.ts` reads module namespace objects, which
 * hold values only, so a dropped `export type` passes it.  Each name here is
 * imported from the barrel and used, so `bun run typecheck:dev` fails when one
 * goes missing — the compile is the test.
 */
describe('type-only exports of the crdt barrel', () => {
  // The return type of `DistributedData.start()` and `.get()`, which no entry
  // point named until #1307, so a consumer could not type a field over it.
  test('DistributedDataHandle — what DistributedData.start() returns', () => {
    const keysOf = (handle: DistributedDataHandle): string[] => handle.keys();
    expect(typeof keysOf).toBe('function');
  });
});
