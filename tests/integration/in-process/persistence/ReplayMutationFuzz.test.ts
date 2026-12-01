/**
 * Replay-mutation fuzzer (#208, rewritten for #1017) — random event streams
 * written by a real `PersistentActor` and recovered by another.
 *
 * The first version of this file folded a local reducer with
 * `Array.prototype.reduce` and imported nothing from `src/`, so its properties
 * held for the runtime's `reduce` and said nothing about the persistence
 * layer.  Every property below now drives a real actor through the real
 * recovery path — journal read, snapshot load, adapter, `onEvent` — and
 * compares what that actor recovered.
 *
 *   1. **Recovery equals the fold** — an actor recovered from a journal that
 *      another incarnation wrote, in random batches, ends in the state the
 *      events fold to.
 *   2. **Snapshot equivalence** — the same journal recovered with the
 *      snapshots that incarnation took, and recovered with no snapshot at
 *      all, end in the same state.
 *   3. **Adapter under replay** — events written through an `EventAdapter`
 *      that stores them in another shape come back through `fromJournal`
 *      and fold to the same state.
 *   4. **Empty stream** — an actor with nothing in its journal recovers its
 *      initial state.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import type { ActorRef } from '../../../../src/ActorRef.js';
import { ActorSystem } from '../../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../../src/ActorSystemOptions.js';
import { LogLevel, NoopLogger } from '../../../../src/Logger.js';
import { gracefulStop } from '../../../../src/pattern/GracefulStop.js';
import {
  everyNEvents,
  InMemoryJournal,
  InMemorySnapshotStore,
  PersistenceExtensionId,
  PersistentActor,
  type EventAdapter,
  type Journal,
  type SnapshotPolicy,
} from '../../../../src/persistence/index.js';

/* ------------------------------ the model ------------------------------ */

type IncrementedEvent = { readonly kind: 'incremented'; readonly by: number };
type DecrementedEvent = { readonly kind: 'decremented'; readonly by: number };
type ResetEvent = { readonly kind: 'reset' };
type CounterEvent = IncrementedEvent | DecrementedEvent | ResetEvent;

type CounterState = { readonly value: number; readonly resets: number };

const INITIAL: CounterState = { value: 0, resets: 0 };

/** The reference the recovered actors are compared with. */
function fold(events: ReadonlyArray<CounterEvent>): CounterState {
  let state = INITIAL;
  for (const event of events) state = apply(state, event);
  return state;
}

function apply(state: CounterState, event: CounterEvent): CounterState {
  if (event.kind === 'incremented') return { value: state.value + event.by, resets: state.resets };
  if (event.kind === 'decremented') return { value: state.value - event.by, resets: state.resets };
  return { value: 0, resets: state.resets + 1 };
}

const counterEvent: fc.Arbitrary<CounterEvent> = fc.oneof(
  fc.record({ kind: fc.constant('incremented' as const), by: fc.integer({ min: 1, max: 100 }) }),
  fc.record({ kind: fc.constant('decremented' as const), by: fc.integer({ min: 1, max: 100 }) }),
  fc.record({ kind: fc.constant('reset' as const) }),
);

/** Events in the batches one incarnation persists them in. */
const batches: fc.Arbitrary<CounterEvent[][]> = fc.array(
  fc.array(counterEvent, { minLength: 1, maxLength: 6 }),
  { maxLength: 8 },
);

/* ------------------------------ the actor ------------------------------ */

type PersistCommand = { readonly kind: 'persist'; readonly events: ReadonlyArray<CounterEvent>; readonly replyTo: ActorRef<'persisted'> };
type GetCommand = { readonly kind: 'get'; readonly replyTo: ActorRef<CounterState> };
type CounterCommand = PersistCommand | GetCommand;

class Counter extends PersistentActor<CounterCommand, CounterEvent, CounterState> {
  constructor(
    readonly persistenceId: string,
    private readonly policy: SnapshotPolicy<CounterState, CounterEvent>,
  ) {
    super();
  }

  initialState(): CounterState { return INITIAL; }
  onEvent(state: CounterState, event: CounterEvent): CounterState { return apply(state, event); }
  override snapshotPolicy(): SnapshotPolicy<CounterState, CounterEvent> { return this.policy; }

  async onCommand(state: CounterState, command: CounterCommand): Promise<void> {
    if (command.kind === 'get') {
      command.replyTo.tell(state);
      return;
    }
    await this.persistAll([...command.events], () => { command.replyTo.tell('persisted'); });
  }
}

/** A version-2 journal shape: a signed delta instead of two event kinds. */
type StoredCounterEvent = { readonly delta: number } | { readonly reset: true };

/**
 * Stores increments and decrements as one signed `delta` — a different shape
 * on disk than in the domain, so a replay that skipped `fromJournal` would
 * fold payloads `apply` does not understand.
 */
const SIGNED_DELTA_ADAPTER: EventAdapter<CounterEvent, StoredCounterEvent> = {
  manifest: () => 'Counter.Event',
  toJournal: (event) => ({
    manifest: 'Counter.Event',
    version: 2,
    payload: event.kind === 'reset'
      ? { reset: true }
      : { delta: event.kind === 'incremented' ? event.by : -event.by },
  }),
  fromJournal: (stored) => {
    const payload = stored.payload as StoredCounterEvent;
    if ('reset' in payload) return { kind: 'reset' };
    return payload.delta >= 0
      ? { kind: 'incremented', by: payload.delta }
      : { kind: 'decremented', by: -payload.delta };
  },
};

class AdaptedCounter extends Counter {
  override eventAdapter(): EventAdapter<CounterEvent> {
    return SIGNED_DELTA_ADAPTER as unknown as EventAdapter<CounterEvent>;
  }
}

/* ------------------------------ harness ------------------------------ */

const systems: ActorSystem[] = [];
afterEach(async () => {
  for (const system of systems.splice(0)) await system.terminate();
});

/** A system on `journal`, with a snapshot store of its own. */
function systemOn(name: string, journal: Journal): ActorSystem {
  const options = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  const system = ActorSystem.create(name, options);
  system.extension(PersistenceExtensionId).setJournal(journal);
  system.extension(PersistenceExtensionId).setSnapshotStore(new InMemorySnapshotStore());
  systems.push(system);
  return system;
}

let runs = 0;
const nextPersistenceId = (): string => `counter-${++runs}`;

/** Persist every batch through one incarnation, then stop it. */
async function writeThrough(system: ActorSystem, actor: Counter, eventBatches: CounterEvent[][]): Promise<void> {
  const ref = system.spawnAnonymous(() => actor) as ActorRef<CounterCommand>;
  for (const events of eventBatches) {
    await ref.ask<'persisted'>({ kind: 'persist', events }, 4_000);
  }
  expect(await gracefulStop(ref, 4_000)).toBe(true);
}

/** Spawn a fresh incarnation and ask it for the state it recovered. */
async function recovered(system: ActorSystem, actor: Counter): Promise<CounterState> {
  const ref = system.spawnAnonymous(() => actor) as ActorRef<CounterCommand>;
  // Commands wait for recovery, so the answer is the recovered state.
  const state = await ref.ask<CounterState>({ kind: 'get' }, 4_000);
  await gracefulStop(ref, 4_000);
  return state;
}

/* ------------------------------ properties ------------------------------ */

describe('replay over a real PersistentActor (#1017)', () => {
  test('recovery equals the fold, with or without the snapshots the writer took', async () => {
    await fc.assert(fc.asyncProperty(
      batches,
      fc.integer({ min: 1, max: 10 }),
      async (eventBatches, snapshotEvery) => {
        const journal = new InMemoryJournal();
        const withSnapshots = systemOn('replay-snapshots', journal);
        const persistenceId = nextPersistenceId();
        const policy = everyNEvents<CounterState, CounterEvent>(snapshotEvery);

        await writeThrough(withSnapshots, new Counter(persistenceId, policy), eventBatches);
        const expected = fold(eventBatches.flat());

        // Recovered where the writer's snapshots are…
        expect(await recovered(withSnapshots, new Counter(persistenceId, policy))).toEqual(expected);
        // …and from the journal alone, in a system whose snapshot store is empty.
        const journalOnly = systemOn('replay-journal-only', journal);
        expect(await recovered(journalOnly, new Counter(persistenceId, () => false))).toEqual(expected);
      },
    ), { numRuns: 40 });
  }, 120_000);

  test('events written through an adapter come back through fromJournal', async () => {
    await fc.assert(fc.asyncProperty(batches, async (eventBatches) => {
      const journal = new InMemoryJournal();
      const system = systemOn('replay-adapter', journal);
      const persistenceId = nextPersistenceId();

      await writeThrough(system, new AdaptedCounter(persistenceId, () => false), eventBatches);
      expect(await recovered(system, new AdaptedCounter(persistenceId, () => false))).toEqual(fold(eventBatches.flat()));
      // The journal holds the stored shape, so the property is about the
      // adapter's read side and not a pass-through.
      if (eventBatches.flat().some((event) => event.kind !== 'reset')) {
        const stored = await journal.read(persistenceId, 0);
        expect(JSON.stringify(stored)).toContain('delta');
      }
    }), { numRuns: 40 });
  }, 120_000);

  test('an actor with nothing in its journal recovers its initial state', async () => {
    const system = systemOn('replay-empty', new InMemoryJournal());
    expect(await recovered(system, new Counter(nextPersistenceId(), () => false))).toEqual(INITIAL);
  });
});
