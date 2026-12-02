import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import { MAX_PRUNING_MARKERS, MAX_PRUNING_SEEN, MAX_TIMESTAMP_SKEW_MS } from '../../../src/crdt/Constants.js';
import { CrdtDecodeError } from '../../../src/crdt/CrdtWireValidation.js';
import { GCounter } from '../../../src/crdt/GCounter.js';
import {
  decodePruningMarkers,
  mergePruningMarkers,
  mergePruningState,
  pruningMarkersToJSON,
  withSeen,
  withoutLiveReplicas,
  withoutPerformed,
  type PruningMarkers,
  type PruningState,
} from '../../../src/crdt/ReplicaPruning.js';

/**
 * The pruning markers of #955 are merged like the values they travel with, so
 * they owe the same three laws — a marker that merged differently on two
 * replicas would leave one of them folding a slot the other still counts.
 */

const replica = fc.constantFrom('r1', 'r2', 'r3', 'r4');

const state: fc.Arbitrary<PruningState> = fc.oneof(
  fc.record({
    kind: fc.constant('initialized' as const),
    owner: replica,
    epoch: fc.integer({ min: 0, max: 3 }),
    seen: fc.uniqueArray(replica, { maxLength: 4 }).map((seen) => new Set(seen)),
  }),
  fc.record({ kind: fc.constant('performed' as const), at: fc.integer({ min: 0, max: 5 }) }),
);

const markers: fc.Arbitrary<PruningMarkers> = fc
  .array(fc.tuple(fc.constantFrom('gone-1', 'gone-2'), state), { maxLength: 3 })
  .map((pairs) => new Map(pairs));

function encoded(value: PruningMarkers): string {
  const json = pruningMarkersToJSON(value);
  const canonical = Object.fromEntries(
    Object.entries(json)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([id, marker]) => [id, marker.kind === 'initialized' ? { ...marker, seen: [...marker.seen].sort() } : marker]),
  );
  return JSON.stringify(canonical);
}

describe('pruning markers merge like a CRDT', () => {
  test('commutative', () => {
    fc.assert(
      fc.property(markers, markers, (left, right) => {
        expect(encoded(mergePruningMarkers(left, right))).toBe(encoded(mergePruningMarkers(right, left)));
      }),
    );
  });

  test('associative', () => {
    fc.assert(
      fc.property(markers, markers, markers, (first, second, third) => {
        expect(encoded(mergePruningMarkers(mergePruningMarkers(first, second), third))).toBe(
          encoded(mergePruningMarkers(first, mergePruningMarkers(second, third))),
        );
      }),
    );
  });

  test('idempotent', () => {
    fc.assert(
      fc.property(markers, (value) => {
        expect(encoded(mergePruningMarkers(value, value))).toBe(encoded(value));
      }),
    );
  });
});

describe('mergePruningState', () => {
  const initialized = (owner: string, epoch: number, seen: string[]): PruningState => ({
    kind: 'initialized',
    owner,
    epoch,
    seen: new Set(seen),
  });

  test('a fold beats a marker still gathering', () => {
    expect(mergePruningState(initialized('a', 9, ['a']), { kind: 'performed', at: 1 }).kind).toBe('performed');
  });

  test('the later fold time wins between two folds', () => {
    expect(mergePruningState({ kind: 'performed', at: 1 }, { kind: 'performed', at: 2 })).toEqual({ kind: 'performed', at: 2 });
  });

  test('a restarted marker, one epoch up, beats the abandoned one whatever the owners', () => {
    expect(mergePruningState(initialized('a', 0, ['a', 'b']), initialized('z', 1, ['z']))).toEqual(initialized('z', 1, ['z']));
  });

  test("one owner's seen lists union", () => {
    expect(mergePruningState(initialized('a', 0, ['a', 'b']), initialized('a', 0, ['a', 'c']))).toEqual(
      initialized('a', 0, ['a', 'b', 'c']),
    );
  });
});

describe('the helpers the replicator merges with', () => {
  test('withSeen adds the replica to every marker still gathering, and to nothing else', () => {
    const value: PruningMarkers = new Map<string, PruningState>([
      ['gone-1', { kind: 'initialized', owner: 'a', epoch: 0, seen: new Set(['a']) }],
      ['gone-2', { kind: 'performed', at: 3 }],
    ]);
    const seen = withSeen(value, 'b');
    expect(seen.get('gone-1')).toEqual({ kind: 'initialized', owner: 'a', epoch: 0, seen: new Set(['a', 'b']) });
    expect(seen.get('gone-2')).toEqual({ kind: 'performed', at: 3 });
    expect(withSeen(seen, 'b')).toBe(seen);
  });

  test('withoutPerformed drops only what a fold names', () => {
    const counter = GCounter.empty().increment('gone-1', 5).increment('gone-2', 3).increment('a', 1);
    const value: PruningMarkers = new Map<string, PruningState>([
      ['gone-1', { kind: 'performed', at: 0 }],
      ['gone-2', { kind: 'initialized', owner: 'a', epoch: 0, seen: new Set(['a']) }],
    ]);
    expect([...withoutPerformed(counter, value).replicaIds()].sort()).toEqual(['a', 'gone-2']);
  });

  test('withoutLiveReplicas leaves out a marker naming a member', () => {
    const value: PruningMarkers = new Map([
      ['alive', { kind: 'performed', at: 0 }],
      ['gone', { kind: 'performed', at: 0 }],
    ]);
    expect([...withoutLiveReplicas(value, new Set(['alive'])).keys()]).toEqual(['gone']);
  });
});

describe('decodePruningMarkers', () => {
  const now = 1_000_000;

  test('reads back what pruningMarkersToJSON wrote', () => {
    const value: PruningMarkers = new Map<string, PruningState>([
      ['gone-1', { kind: 'initialized', owner: 'a', epoch: 2, seen: new Set(['a', 'b']) }],
      ['gone-2', { kind: 'performed', at: now }],
    ]);
    const back = decodePruningMarkers(JSON.parse(JSON.stringify(pruningMarkersToJSON(value))), now);
    expect(encoded(back)).toBe(encoded(value));
  });

  test('an absent field is no markers', () => {
    expect(decodePruningMarkers(undefined, now).size).toBe(0);
  });

  test.each([
    ['not an object', [] as unknown],
    [
      'too many markers',
      Object.fromEntries(
        Array.from({ length: MAX_PRUNING_MARKERS + 1 }, (_unused, index) => [`r${index}`, { kind: 'performed', at: 0 }]),
      ),
    ],
    [
      'a seen list over the bound',
      {
        gone: {
          kind: 'initialized',
          owner: 'a',
          epoch: 0,
          seen: Array.from({ length: MAX_PRUNING_SEEN + 1 }, (_unused, index) => `r${index}`),
        },
      },
    ],
    ['a fold time past the skew allowance', { gone: { kind: 'performed', at: now + MAX_TIMESTAMP_SKEW_MS + 1 } }],
    ['a negative fold time', { gone: { kind: 'performed', at: -1 } }],
    ['a fractional epoch', { gone: { kind: 'initialized', owner: 'a', epoch: 0.5, seen: [] } }],
    ['an empty owner', { gone: { kind: 'initialized', owner: '', epoch: 0, seen: [] } }],
    ['a seen entry that is not a string', { gone: { kind: 'initialized', owner: 'a', epoch: 0, seen: [7] } }],
    ['an empty replica id', { '': { kind: 'performed', at: 0 } }],
    ['a "__proto__" replica id', JSON.parse('{"__proto__": {"kind": "performed", "at": 0}}')],
  ])('refuses %s', (_name, json) => {
    expect(() => decodePruningMarkers(json, now)).toThrow(CrdtDecodeError);
  });
});
