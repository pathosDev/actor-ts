/**
 * Pruning a departed replica must not change what a CRDT reads (#955).
 *
 * `DistributedData` collapses a removed replica's state into a surviving one
 * on exactly one replica — the owner, once every member has merged its copy —
 * and every other replica only *drops* the removed replica's state from the
 * stale copies it still holds.  So the law has two halves, and both are
 * checked per type over a generated history of operations and gossip between
 * four replicas, one of which is then removed:
 *
 *   1. `prune(removed, into)` on the owner's fully merged state reads the same
 *      as before, and holds nothing for `removed` any more.
 *   2. Merging that with any replica's stale copy, cleaned with
 *      `pruningCleanup(removed)`, still reads the same — a stale peer
 *      re-gossiping the removed slot neither resurrects nor lowers anything.
 *
 * The seed is pinned globally (`tests/setup/property-seed.ts`); a failure's
 * shrunk counterexample goes into the example block at the bottom before
 * anything is fixed.
 */
import { describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import type { Crdt } from '../../../src/crdt/Crdt.js';
import { GCounter } from '../../../src/crdt/GCounter.js';
import { GCounterMap } from '../../../src/crdt/GCounterMap.js';
import { MVRegister } from '../../../src/crdt/MVRegister.js';
import { ORMap } from '../../../src/crdt/ORMap.js';
import { PNCounter } from '../../../src/crdt/PNCounter.js';

const REMOVED = 'removed';
const INTO = 'node-a';
const REPLICAS = [INTO, 'node-b', 'node-c', REMOVED] as const;
type Replica = (typeof REPLICAS)[number];

const replica = fc.constantFrom(...REPLICAS);

type OperationStep<P> = { readonly kind: 'operation'; readonly replica: Replica; readonly payload: P };
type GossipStep = { readonly kind: 'gossip'; readonly from: Replica; readonly to: Replica };
type Step<P> = OperationStep<P> | GossipStep;

/** What one CRDT type needs to be run through a generated history. */
type PruningSubject<C extends Crdt<C>, P> = {
  readonly name: string;
  readonly empty: () => C;
  readonly payload: fc.Arbitrary<P>;
  readonly apply: (state: C, replica: Replica, payload: P) => C;
  /** The observable value, in a form `toEqual` compares. */
  readonly read: (state: C) => unknown;
};

function history<P>(payload: fc.Arbitrary<P>): fc.Arbitrary<ReadonlyArray<Step<P>>> {
  return fc.array(
    fc.oneof(
      fc.record({ kind: fc.constant('operation' as const), replica, payload }),
      fc.record({ kind: fc.constant('gossip' as const), from: replica, to: replica }),
    ),
    { maxLength: 30 },
  );
}

/** Every replica's state after `steps`. */
function run<C extends Crdt<C>, P>(subject: PruningSubject<C, P>, steps: ReadonlyArray<Step<P>>): Map<Replica, C> {
  const states = new Map<Replica, C>(REPLICAS.map((name) => [name, subject.empty()]));
  for (const step of steps) {
    if (step.kind === 'operation') {
      states.set(step.replica, subject.apply(states.get(step.replica)!, step.replica, step.payload));
    } else {
      states.set(step.to, states.get(step.to)!.merge(states.get(step.from)!));
    }
  }
  return states;
}

function mergedState<C extends Crdt<C>>(states: ReadonlyMap<Replica, C>): C {
  const [first, ...rest] = [...states.values()];
  return rest.reduce((joined, state) => joined.merge(state), first!);
}

function checkPruningPreservesValue<C extends Crdt<C>, P>(subject: PruningSubject<C, P>): void {
  fc.assert(
    fc.property(history(subject.payload), replica, (steps, staleHolder) => {
      const states = run(subject, steps);
      const owner = mergedState(states);
      const pruned = owner.prune!(REMOVED, INTO);
      expect(subject.read(pruned)).toEqual(subject.read(owner));
      expect(pruned.replicaIds!().has(REMOVED)).toBe(false);

      const stale = states.get(staleHolder)!.pruningCleanup!(REMOVED);
      expect(subject.read(pruned.merge(stale))).toEqual(subject.read(owner));
      expect(subject.read(stale.merge(pruned))).toEqual(subject.read(owner));
      expect(pruned.merge(stale).replicaIds!().has(REMOVED)).toBe(false);
    }),
  );
}

/* ------------------------------- subjects ------------------------------- */

const delta = fc.integer({ min: 1, max: 50 });

const gcounter: PruningSubject<GCounter, number> = {
  name: 'GCounter',
  empty: GCounter.empty,
  payload: delta,
  apply: (state, writer, amount) => state.increment(writer, amount),
  read: (state) => state.value(),
};

type PNCounterPayload = { readonly up: boolean; readonly amount: number };
const pncounter: PruningSubject<PNCounter, PNCounterPayload> = {
  name: 'PNCounter',
  empty: PNCounter.empty,
  payload: fc.record({ up: fc.boolean(), amount: delta }),
  apply: (state, writer, { up, amount }) => (up ? state.increment(writer, amount) : state.decrement(writer, amount)),
  read: (state) => state.value(),
};

type KeyedPayload = { readonly key: string; readonly amount: number };
const keyedPayload = fc.record({ key: fc.constantFrom('x', 'y', 'z'), amount: delta });

const gcounterMap: PruningSubject<GCounterMap<string>, KeyedPayload> = {
  name: 'GCounterMap',
  empty: () => GCounterMap.empty<string>(),
  payload: keyedPayload,
  apply: (state, writer, { key, amount }) => state.increment(writer, key, amount),
  read: (state) => [...state.pairs()].sort(([left], [right]) => left.localeCompare(right)),
};

const mvRegister: PruningSubject<MVRegister<string>, string> = {
  name: 'MVRegister',
  empty: () => MVRegister.empty<string>(),
  payload: fc.constantFrom('red', 'green', 'blue', 'cyan'),
  apply: (state, writer, value) => state.assign(writer, value),
  // As a set: two concurrent entries holding one value collapse into one when
  // pruned — see `MVRegister.prune`.
  read: (state) => [...new Set(state.values())].sort(),
};

type ORMapPayload = { readonly remove: boolean; readonly key: string; readonly amount: number };
const orMap: PruningSubject<ORMap<string, GCounter>, ORMapPayload> = {
  name: 'ORMap of GCounter',
  empty: () => ORMap.empty<string, GCounter>(),
  payload: fc.record({ remove: fc.boolean(), key: fc.constantFrom('x', 'y'), amount: delta }),
  apply: (state, writer, { remove, key, amount }) =>
    remove ? state.remove(key) : state.update(writer, key, GCounter.empty, (counter) => counter.increment(writer, amount)),
  read: (state) =>
    state
      .entriesArray()
      .map(([key, counter]) => [key, counter.value()] as const)
      .sort(([left], [right]) => left.localeCompare(right)),
};

/* ------------------------------ properties ------------------------------ */

describe('pruning a removed replica preserves the value (#955)', () => {
  test('GCounter', () => checkPruningPreservesValue(gcounter));
  test('PNCounter', () => checkPruningPreservesValue(pncounter));
  test('GCounterMap', () => checkPruningPreservesValue(gcounterMap));
  test('MVRegister', () => checkPruningPreservesValue(mvRegister));
  test('ORMap of GCounter', () => checkPruningPreservesValue(orMap));
});

/* ------------------------------- examples ------------------------------- */

describe('pruning — worked examples', () => {
  test('a GCounter keeps its total and loses the slot', () => {
    const counter = GCounter.empty().increment(REMOVED, 5).increment(INTO, 1).increment('node-b', 2);
    const pruned = counter.prune(REMOVED, INTO);
    expect(pruned.value()).toBe(8);
    expect([...pruned.replicaIds()].sort()).toEqual([INTO, 'node-b']);
  });

  test('deleting the slot instead of folding it would lower the counter — which is why only the owner prunes', () => {
    const counter = GCounter.empty().increment(REMOVED, 5).increment(INTO, 1);
    expect(counter.pruningCleanup(REMOVED).value()).toBe(1);
  });

  test('a stale copy still holding the slot does not raise the pruned counter again', () => {
    const stale = GCounter.empty().increment(REMOVED, 5);
    const pruned = stale.increment(INTO, 1).prune(REMOVED, INTO);
    expect(pruned.merge(stale.pruningCleanup(REMOVED)).value()).toBe(6);
    // Without the cleanup the slot comes back and the 5 counts twice.
    expect(pruned.merge(stale).value()).toBe(11);
  });

  test('a GCounter refuses a fold past the slot ceiling rather than build a slot no peer decodes', () => {
    const near = GCounter.fromJSON({ kind: 'GCounter', state: { [REMOVED]: 2_000_000_000_000, [INTO]: 2_000_000_000_000 } });
    expect(() => near.prune(REMOVED, INTO)).toThrow(/ceiling/);
  });

  test('an MVRegister keeps a value only the removed replica wrote, concurrent with another', () => {
    const fromRemoved = MVRegister.empty<string>().assign(REMOVED, 'red');
    const fromB = MVRegister.empty<string>().assign('node-b', 'blue');
    const both = fromRemoved.merge(fromB);
    expect([...both.prune(REMOVED, INTO).values()].sort()).toEqual(['blue', 'red']);
  });

  test('an MVRegister value the removed replica overwrote does not come back from a stale copy', () => {
    const old = MVRegister.empty<string>().assign(REMOVED, 'red');
    const newer = old.assign(REMOVED, 'blue');
    const pruned = newer.prune(REMOVED, INTO);
    expect(pruned.merge(old.pruningCleanup(REMOVED)).values()).toEqual(['blue']);
  });

  test('pruning a replica a value holds nothing for changes nothing', () => {
    const counter = GCounter.empty().increment(INTO, 3);
    expect(counter.prune(REMOVED, INTO)).toBe(counter);
    expect(counter.pruningCleanup(REMOVED)).toBe(counter);
  });
});
