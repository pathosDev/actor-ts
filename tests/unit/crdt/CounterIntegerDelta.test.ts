import { describe, expect, test } from 'bun:test';
import { decodeCrdt } from '../../../src/crdt/DistributedData.js';
import { GCounter } from '../../../src/crdt/GCounter.js';
import { PNCounter } from '../../../src/crdt/PNCounter.js';

/**
 * #1232: `GCounter.increment` accepted a delta its own decoder rejects.  The
 * decoder wants every slot to be a non-negative safe integer, so a counter
 * built with `increment(r, 0.5)` was legal in memory and refused by every
 * peer it gossiped to and by this replica's durable record on reload —
 * divergence with a warning line as its only symptom.  The overflow half was
 * closed earlier by `MAX_COUNTER_SLOT`; this is the integrality half.
 */
describe('a counter refuses a delta its decoder would refuse (#1232)', () => {
  test('GCounter.increment refuses a fractional delta', () => {
    expect(() => GCounter.empty().increment('a', 0.5)).toThrow(/integer/);
  });

  test('PNCounter refuses one on both halves', () => {
    expect(() => PNCounter.empty().increment('a', 1.5)).toThrow(/integer/);
    expect(() => PNCounter.empty().decrement('a', 2.25)).toThrow(/integer/);
  });

  test('a counter built from whole deltas still round-trips through the decoder', () => {
    const counter = GCounter.empty().increment('a', 3).increment('b');
    const decoded = decodeCrdt(JSON.parse(JSON.stringify(counter.toJSON())));
    expect((decoded as GCounter).value()).toBe(4);
  });
});
