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
 *   5. **Restart idempotence** — the same persistence id recovered 2–5 times
 *      gives the same state every time, and `onRecoveryComplete` runs exactly
 *      once per incarnation.
 *   6. **Rejected entry mid-stream** — an entry the event adapter refuses to
 *      decode, at a random offset, fails recovery: `onRecoveryFailure` sees
 *      the adapter's error, `onRecoveryComplete` never runs, the actor stops,
 *      and exactly the events before the bad entry reached `onEvent`.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import * as fc from 'fast-check';
import type { ActorRef } from '../../../../src/ActorRef.js';
import { ActorSystem } from '../../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../../src/ActorSystemOptions.js';
import { LogLevel, NoopLogger } from '../../../../src/Logger.js';
import { gracefulStop } from '../../../../src/pattern/GracefulStop.js';
import {
  encodeEvent,
  everyNEvents,
  InMemoryJournal,
  InMemorySnapshotStore,
  PersistenceExtensionId,
  PersistentActor,
  type EventAdapter,
  type Journal,
  type JournalEnvelope,
  type SnapshotPolicy,
} from '../../../../src/persistence/index.js';
import { awaitCondition } from '../../../util/AwaitCondition.js';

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
const batches: fc.Arbitrary<CounterEvent[][]> = fc.array(fc.array(counterEvent, { minLength: 1, maxLength: 6 }), {
  maxLength: 8,
});

/* ------------------------------ the actor ------------------------------ */

type PersistCommand = {
  readonly kind: 'persist';
  readonly events: ReadonlyArray<CounterEvent>;
  readonly replyTo: ActorRef<'persisted'>;
};
type GetCommand = { readonly kind: 'get'; readonly replyTo: ActorRef<CounterState> };
type CounterCommand = PersistCommand | GetCommand;

class Counter extends PersistentActor<CounterCommand, CounterEvent, CounterState> {
  constructor(
    readonly persistenceId: string,
    private readonly policy: SnapshotPolicy<CounterState, CounterEvent>,
  ) {
    super();
  }

  initialState(): CounterState {
    return INITIAL;
  }
  onEvent(state: CounterState, event: CounterEvent): CounterState {
    return apply(state, event);
  }
  override snapshotPolicy(): SnapshotPolicy<CounterState, CounterEvent> {
    return this.policy;
  }

  async onCommand(state: CounterState, command: CounterCommand): Promise<void> {
    if (command.kind === 'get') {
      command.replyTo.tell(state);
      return;
    }
    await this.persistAll([...command.events], () => {
      command.replyTo.tell('persisted');
    });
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
    payload: event.kind === 'reset' ? { reset: true } : { delta: event.kind === 'incremented' ? event.by : -event.by },
  }),
  fromJournal: (stored) => {
    const payload = stored.payload as StoredCounterEvent;
    if ('reset' in payload) return { kind: 'reset' };
    return payload.delta >= 0 ? { kind: 'incremented', by: payload.delta } : { kind: 'decremented', by: -payload.delta };
  },
};

class AdaptedCounter extends Counter {
  override eventAdapter(): EventAdapter<CounterEvent> {
    return SIGNED_DELTA_ADAPTER as unknown as EventAdapter<CounterEvent>;
  }
}

/** A stored entry no version of the adapter can decode. */
const CORRUPT_ENTRY: JournalEnvelope<{ readonly corrupt: true }> = {
  _v: 2,
  _t: 'Counter.Event',
  _e: { corrupt: true },
};

/** {@link SIGNED_DELTA_ADAPTER}, refusing {@link CORRUPT_ENTRY} the way a real decoder refuses a payload it cannot read. */
const REJECTING_ADAPTER: EventAdapter<CounterEvent, StoredCounterEvent> = {
  ...SIGNED_DELTA_ADAPTER,
  fromJournal: (stored) => {
    if ('corrupt' in (stored.payload as object)) throw new Error('adapter rejected a corrupt journal entry');
    return SIGNED_DELTA_ADAPTER.fromJournal(stored);
  },
};

/** What one incarnation's recovery did, seen from the hooks it ran. */
type RecoveryRecord = {
  /** Every event `onEvent` was handed, in order. */
  readonly applied: CounterEvent[];
  /** How often `onRecoveryComplete` ran. */
  completions: number;
  /** What `onRecoveryFailure` was handed. */
  readonly failures: Error[];
  /** Set once `postStop` has run. */
  stopped: boolean;
};

const newRecord = (): RecoveryRecord => ({ applied: [], completions: 0, failures: [], stopped: false });

/**
 * A counter that records its recovery.  Its `onRecoveryFailure` takes the
 * failure as handled, which is the documented way to observe one: the actor
 * is then stopped rather than restarted.
 */
class RecordingCounter extends Counter {
  constructor(
    persistenceId: string,
    private readonly record: RecoveryRecord,
    private readonly adapter: EventAdapter<CounterEvent, StoredCounterEvent> = SIGNED_DELTA_ADAPTER,
  ) {
    super(persistenceId, () => false);
  }

  override eventAdapter(): EventAdapter<CounterEvent> {
    return this.adapter as unknown as EventAdapter<CounterEvent>;
  }

  override onEvent(state: CounterState, event: CounterEvent): CounterState {
    this.record.applied.push(event);
    return super.onEvent(state, event);
  }

  override onRecoveryComplete(): void {
    this.record.completions++;
  }

  override onRecoveryFailure(reason: Error): void {
    this.record.failures.push(reason);
  }

  override async postStop(): Promise<void> {
    await super.postStop();
    this.record.stopped = true;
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
    await fc.assert(
      fc.asyncProperty(batches, fc.integer({ min: 1, max: 10 }), async (eventBatches, snapshotEvery) => {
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
      }),
      { numRuns: 40 },
    );
  }, 120_000);

  test('events written through an adapter come back through fromJournal', async () => {
    await fc.assert(
      fc.asyncProperty(batches, async (eventBatches) => {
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
      }),
      { numRuns: 40 },
    );
  }, 120_000);

  test('recovering one persistence id 2-5 times gives the same state, with one onRecoveryComplete each', async () => {
    await fc.assert(
      fc.asyncProperty(
        batches,
        fc.integer({ min: 2, max: 5 }),
        fc.integer({ min: 1, max: 10 }),
        async (eventBatches, incarnations, snapshotEvery) => {
          const journal = new InMemoryJournal();
          const system = systemOn('replay-restart', journal);
          const persistenceId = nextPersistenceId();
          // Written through the adapter, with snapshots, so every incarnation
          // takes the same snapshot-plus-suffix path a production restart does.
          const writerPolicy = everyNEvents<CounterState, CounterEvent>(snapshotEvery);
          await writeThrough(system, new AdaptedCounter(persistenceId, writerPolicy), eventBatches);
          const expected = fold(eventBatches.flat());

          const replayed: number[] = [];
          for (let incarnation = 0; incarnation < incarnations; incarnation++) {
            const record = newRecord();
            expect(await recovered(system, new RecordingCounter(persistenceId, record))).toEqual(expected);
            expect(record.completions).toBe(1);
            expect(record.failures).toEqual([]);
            replayed.push(record.applied.length);
          }
          // Recovery wrote nothing, so each incarnation replayed the same suffix.
          expect(new Set(replayed).size).toBe(1);
        },
      ),
      { numRuns: 25 },
    );
  }, 120_000);

  test('an entry the adapter rejects fails recovery after folding exactly the events before it', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(counterEvent, { maxLength: 20 }),
        fc.array(counterEvent, { maxLength: 10 }),
        async (before, after) => {
          const journal = new InMemoryJournal();
          const system = systemOn('replay-rejected', journal);
          const persistenceId = nextPersistenceId();
          if (before.length > 0) {
            await writeThrough(system, new AdaptedCounter(persistenceId, () => false), [before]);
          }
          // The bad entry and everything after it, appended as a writer whose
          // encoder was broken would have left them.
          await journal.append<JournalEnvelope<unknown>>(
            persistenceId,
            [{ event: CORRUPT_ENTRY }, ...after.map((event) => ({ event: encodeEvent(event, SIGNED_DELTA_ADAPTER) }))],
            before.length,
          );

          const record = newRecord();
          system.spawnAnonymous(() => new RecordingCounter(persistenceId, record, REJECTING_ADAPTER));
          await awaitCondition(() => record.stopped, {
            timeoutMs: 4_000,
            label: 'the actor whose recovery failed was stopped',
          });

          expect(record.failures.map((failure) => failure.message)).toEqual(['adapter rejected a corrupt journal entry']);
          expect(record.completions).toBe(0);
          expect(record.applied).toEqual(before);
        },
      ),
      { numRuns: 25 },
    );
  }, 120_000);

  test('an actor with nothing in its journal recovers its initial state', async () => {
    const system = systemOn('replay-empty', new InMemoryJournal());
    expect(await recovered(system, new Counter(nextPersistenceId(), () => false))).toEqual(INITIAL);
  });
});
