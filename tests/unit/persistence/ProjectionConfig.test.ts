/**
 * `actor-ts.projection.*` — the HOCON layer under a projection's options (#875).
 *
 * The handler-failure strategy itself shipped with #650 and is covered by
 * `ProjectionFailureStrategy.test.ts`, and the grouped handler with #1448 in
 * `ProjectionGroupedHandler.test.ts`; what is under test here is the *layer*:
 * six keys that reach a projection which never mentioned them, without
 * outranking one that did.
 *
 * Two halves, deliberately:
 *
 *   - the reader in isolation, where "absent stays absent" is the property
 *     that matters — a key the operator did not write must not land as an
 *     explicit `undefined`, because `undefined` on a higher layer is what
 *     falls *through* in this project rather than shadowing;
 *   - the merge as a running projection sees it, on a {@link ManualScheduler}
 *     so the poll cadence is an assertion rather than a wall-clock race.
 *     A returned object proves the reader; only a projection that actually
 *     skipped, actually waited 250 ms, or actually received groups of three,
 *     proves the wiring.
 */
import { describe, expect, test } from 'bun:test';
import { Actor } from '../../../src/Actor.js';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { LogLevel } from '../../../src/Logger.js';
import { DeadLetter } from '../../../src/SystemMessages.js';
import { Config, ConfigError } from '../../../src/config/Config.js';
import { MetricsExtensionId, metricsOf } from '../../../src/metrics/MetricsExtension.js';
import { DEFAULT_LIVE_QUERY_POLL_INTERVAL_MS, DEFAULT_TAG_LOOKBACK_WINDOW_MS } from '../../../src/persistence/Constants.js';
import { InMemoryJournal } from '../../../src/persistence/journals/InMemoryJournal.js';
import { InMemoryOffsetStore } from '../../../src/persistence/projection/OffsetStore.js';
import { ProjectionActor } from '../../../src/persistence/projection/ProjectionActor.js';
import {
  ByPersistenceIdProjectionOptions,
  ByTagProjectionOptions,
  DEFAULT_PROJECTION_GROUP_AFTER_ENVELOPES,
  DEFAULT_PROJECTION_MAX_RETRIES,
  DEFAULT_PROJECTION_MAX_RETRY_BACKOFF_MS,
  DEFAULT_PROJECTION_RECOVERY_STRATEGY,
  DEFAULT_PROJECTION_RETRY_BACKOFF_MS,
  readProjectionOptionsFromConfig,
} from '../../../src/persistence/projection/ProjectionOptions.js';
import { InMemoryQuery } from '../../../src/persistence/query/InMemoryQuery.js';
import { ManualScheduler } from '../../../src/testkit/ManualScheduler.js';
import { OptionsError } from '../../../src/util/OptionsValidator.js';
import { awaitCondition } from '../../util/AwaitCondition.js';
import { expectExactOptions } from '../../util/ExactOptions.js';

type CountedEvent = { n: number };

/* ----------------------------- the reader ------------------------------ */

/**
 * `Config.parseString` and not `Config.fromObject({'actor-ts.projection.x': 1})`
 * — the latter keeps the dotted string as one literal top-level key, so
 * `hasPath` would resolve the *nested* reference.conf value instead and every
 * assertion below would be about the shipped default.
 */
function hocon(source: string): Config {
  return Config.parseString(source);
}

describe('readProjectionOptionsFromConfig', () => {
  test('returns nothing at all for a config that carries no projection block', () => {
    // Not `{ recoveryStrategy: undefined, ... }`: an explicit undefined would
    // still be an own property, and the merge chain reads `??` on the value,
    // so the distinction only shows up as a *missing* HOCON layer here.
    expectExactOptions(readProjectionOptionsFromConfig(Config.empty()), {});
    expectExactOptions(readProjectionOptionsFromConfig(hocon('actor-ts { }')), {});
  });

  test('reads each leaf on its own, leaving the others absent', () => {
    expectExactOptions(readProjectionOptionsFromConfig(hocon('actor-ts.projection { recovery-strategy = "retry-and-skip" }')), {
      recoveryStrategy: 'retry-and-skip',
    });

    expectExactOptions(readProjectionOptionsFromConfig(hocon('actor-ts.projection { max-retries = 7 }')), { maxRetries: 7 });

    expectExactOptions(readProjectionOptionsFromConfig(hocon('actor-ts.projection { retry-backoff = 250ms }')), {
      retryBackoffMs: 250,
    });

    expectExactOptions(readProjectionOptionsFromConfig(hocon('actor-ts.projection { max-retry-backoff = 2m }')), {
      maxRetryBackoffMs: 120_000,
    });

    expectExactOptions(readProjectionOptionsFromConfig(hocon('actor-ts.projection { poll-interval = 1500ms }')), {
      pollIntervalMs: 1_500,
    });

    expectExactOptions(readProjectionOptionsFromConfig(hocon('actor-ts.projection { group-after-envelopes = 50 }')), {
      groupAfterEnvelopes: 50,
    });

    expectExactOptions(readProjectionOptionsFromConfig(hocon('actor-ts.projection { lookback-window = 90s }')), {
      lookbackWindowMs: 90_000,
    });
  });

  test('an unquoted strategy resolves too — a hyphenated bare word is a HOCON string', () => {
    // reference.conf quotes it, but nothing forces an operator to, and the
    // hyphens make `retry-and-skip` look like arithmetic until you know the
    // parser treats an unquoted value as text to end-of-line.
    expectExactOptions(readProjectionOptionsFromConfig(hocon('actor-ts.projection { recovery-strategy = retry-and-skip }')), {
      recoveryStrategy: 'retry-and-skip',
    });
  });

  test('the shipped reference block reads back as the built-in defaults', () => {
    // The middle layer must be a no-op out of the box: reference.conf is
    // always present, so every one of these seven is *always* supplied by
    // HOCON, and a value that disagreed with its constant would silently
    // become the real default for the whole framework.
    expectExactOptions(readProjectionOptionsFromConfig(Config.load()), {
      recoveryStrategy: DEFAULT_PROJECTION_RECOVERY_STRATEGY,
      maxRetries: DEFAULT_PROJECTION_MAX_RETRIES,
      retryBackoffMs: DEFAULT_PROJECTION_RETRY_BACKOFF_MS,
      maxRetryBackoffMs: DEFAULT_PROJECTION_MAX_RETRY_BACKOFF_MS,
      pollIntervalMs: DEFAULT_LIVE_QUERY_POLL_INTERVAL_MS,
      groupAfterEnvelopes: DEFAULT_PROJECTION_GROUP_AFTER_ENVELOPES,
      lookbackWindowMs: DEFAULT_TAG_LOOKBACK_WINDOW_MS,
    });
  });

  test('told the handler, it reads the group size for handleGroup only — a malformed one included', () => {
    const block = hocon('actor-ts.projection { max-retries = 2, group-after-envelopes = 50 }');
    expectExactOptions(readProjectionOptionsFromConfig(block, 'handle'), { maxRetries: 2 });
    expectExactOptions(readProjectionOptionsFromConfig(block, 'handleGroup'), { maxRetries: 2, groupAfterEnvelopes: 50 });

    // A value no integer reader accepts is not read for a `handle`
    // projection at all, so it cannot refuse one...
    const malformed = hocon('actor-ts.projection { max-retries = 2, group-after-envelopes = 2.5 }');
    expectExactOptions(readProjectionOptionsFromConfig(malformed, 'handle'), { maxRetries: 2 });
    // ...and is refused by key wherever it does apply.
    expect(() => readProjectionOptionsFromConfig(malformed, 'handleGroup')).toThrow(
      'Config at "actor-ts.projection.group-after-envelopes" is not a integer (got number)',
    );
  });
});

/* ------------------------------- harness ------------------------------- */

/** Collects dead letters, so a `skip` that HOCON asked for is observable. */
class DeadLetterCollector extends Actor<unknown> {
  constructor(private readonly sink: DeadLetter[]) {
    super();
  }
  override onReceive(message: unknown): void {
    if (message instanceof DeadLetter) this.sink.push(message);
  }
}

type Fixture = {
  readonly system: ActorSystem;
  readonly scheduler: ManualScheduler;
  readonly journal: InMemoryJournal;
  readonly query: InMemoryQuery;
  readonly offsetStore: InMemoryOffsetStore;
  readonly deadLetters: DeadLetter[];
  /**
   * Timers the *system* had already scheduled before any projection existed —
   * measured, not assumed to be zero, because enabling metrics leaves one
   * behind.  A test that wants "the projection has armed its next tick" asks
   * for one more than this.
   */
  readonly pendingBaseline: number;
};

/**
 * A system whose config layer is `source`, merged the way a real deployment
 * merges an `application.conf`: over `reference.conf`, not instead of it.
 */
function newFixture(name: string, source: string): Fixture {
  const scheduler = new ManualScheduler();
  const systemOptions = ActorSystemOptions.create()
    .withLogLevel(LogLevel.Off)
    .withScheduler(scheduler)
    .withConfig(Config.parseString(source));
  const system = ActorSystem.create(name, systemOptions);
  system.extension(MetricsExtensionId).enable();

  const deadLetters: DeadLetter[] = [];
  system.eventStream.subscribe(
    system.spawnAnonymous(() => new DeadLetterCollector(deadLetters)),
    DeadLetter,
  );

  const journal = new InMemoryJournal();
  return {
    system,
    scheduler,
    journal,
    query: new InMemoryQuery(journal),
    offsetStore: new InMemoryOffsetStore(),
    deadLetters,
    pendingBaseline: scheduler.pendingCount,
  };
}

/** True once the projection has armed the timer for its next tick. */
function nextTickArmed(fixture: Fixture): boolean {
  return fixture.scheduler.pendingCount > fixture.pendingBaseline;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  await awaitCondition(predicate, {
    timeoutMs,
    intervalMs: 2,
    label: 'the projection reached the awaited state',
  });
}

/** Give queued work a generous chance to run before asserting it did not. */
async function settle(): Promise<void> {
  // Fifteen turns of 2 ms, and deliberately not `awaitCondition`: every caller
  // asserts that the projection made NO further progress, and an absence has
  // no state to poll — it is already true the moment the window opens, so the
  // only thing a wait can buy here is the chance for it to become false.
  for (let i = 0; i < 15; i++) await Bun.sleep(2);
}

function skippedCount(system: ActorSystem, projection: string): number {
  return metricsOf(system).counter('persistence_projection_events_skipped_total', { projection }).value;
}

/* ------------------------------ precedence ----------------------------- */

describe('actor-ts.projection is the layer between explicit options and the defaults', () => {
  test('HOCON alone turns a handler failure into a skip the built-in default would retry', async () => {
    const fixture = newFixture('proj-config-skip', 'actor-ts.projection { recovery-strategy = "skip" }');
    await fixture.journal.append('poison', [{ event: { n: 1 } }, { event: { n: 2 } }], 0);

    const seen: number[] = [];
    let poisonAttempts = 0;
    // Note what this projection does NOT say: no strategy, no retry budget.
    // Under the built-in `retry-and-fail` it would try event 1 four times and
    // then stop, and `seen` would stay empty forever.
    const projectionOptions = ByPersistenceIdProjectionOptions.create<CountedEvent>()
      .withName('config-skip-proj')
      .withQuery(fixture.query)
      .withOffsetStore(fixture.offsetStore)
      .withPersistenceId('poison')
      .withHandle((ev) => {
        if (ev.event.n === 1) {
          poisonAttempts++;
          throw new Error('poison');
        }
        seen.push(ev.event.n);
      });
    const ref = ProjectionActor.byPersistenceId<CountedEvent>(fixture.system, projectionOptions);

    await waitFor(() => seen.length === 1);
    expect(poisonAttempts).toBe(1);
    expect(seen).toEqual([2]);
    expect(skippedCount(fixture.system, 'config-skip-proj')).toBe(1);
    expect(fixture.deadLetters).toHaveLength(1);

    ref.stop();
    await fixture.system.terminate();
  });

  test('an explicit strategy outranks HOCON, field by field', async () => {
    const fixture = newFixture(
      'proj-config-outranked',
      // Both set; the projection overrides only the strategy, so `max-retries`
      // must still arrive from here.  That is the half a whole-object merge
      // would get wrong.
      'actor-ts.projection { recovery-strategy = "skip", max-retries = 1, retry-backoff = 40ms }',
    );
    await fixture.journal.append('poison', [{ event: { n: 1 } }, { event: { n: 2 } }], 0);

    const seen: number[] = [];
    let poisonAttempts = 0;
    const projectionOptions = ByPersistenceIdProjectionOptions.create<CountedEvent>()
      .withName('outranked-proj')
      .withQuery(fixture.query)
      .withOffsetStore(fixture.offsetStore)
      .withPersistenceId('poison')
      .withRecoveryStrategy('retry-and-skip')
      .withHandle((ev) => {
        if (ev.event.n === 1) {
          poisonAttempts++;
          throw new Error('poison');
        }
        seen.push(ev.event.n);
      });
    const ref = ProjectionActor.byPersistenceId<CountedEvent>(fixture.system, projectionOptions);

    // The explicit `retry-and-skip` won: the first failure retries rather
    // than skipping outright.  Wait for the retry timer too — see
    // `assertPollCadence` for why advancing before it exists is a coin flip.
    await waitFor(() => poisonAttempts === 1 && nextTickArmed(fixture));
    await settle();
    expect(seen).toEqual([]);

    // And HOCON's budget of 1 retry — not the built-in 3 — decided when the
    // retrying stopped.  Its 40 ms backoff is what the clock is advanced by.
    fixture.scheduler.advance(39);
    await settle();
    expect(poisonAttempts).toBe(1);

    fixture.scheduler.advance(1);
    await waitFor(() => seen.length === 1);
    expect(poisonAttempts).toBe(2);
    expect(seen).toEqual([2]);
    expect(skippedCount(fixture.system, 'outranked-proj')).toBe(1);

    ref.stop();
    await fixture.system.terminate();
  });
});

/* ----------------------------- poll-interval --------------------------- */

/**
 * Drives the cadence assertion: handle event 1, then append event 2 and prove
 * the projection does not see it until exactly `expectedMs` of virtual time
 * has passed.
 */
async function assertPollCadence(fixture: Fixture, seen: number[], expectedMs: number) {
  // Wait on the timer, not only on the handler: the next tick is scheduled in
  // the tick's `finally`, a turn *after* `handle` returned, and advancing the
  // clock before it exists would restart the interval from the advanced now
  // and make the assertion below a coin flip.
  await waitFor(() => seen.length === 1 && nextTickArmed(fixture));

  await fixture.journal.append('stream', [{ event: { n: 2 } }], 1);
  fixture.scheduler.advance(expectedMs - 1);
  await settle();
  expect(seen).toEqual([1]);

  fixture.scheduler.advance(1);
  await waitFor(() => seen.length === 2);
  expect(seen).toEqual([1, 2]);
}

describe('actor-ts.projection.poll-interval drives the tick', () => {
  test('a projection that names no cadence polls on the configured one', async () => {
    const fixture = newFixture('proj-config-poll', 'actor-ts.projection { poll-interval = 250ms }');
    await fixture.journal.append('stream', [{ event: { n: 1 } }], 0);

    const seen: number[] = [];
    const projectionOptions = ByPersistenceIdProjectionOptions.create<CountedEvent>()
      .withName('poll-proj')
      .withQuery(fixture.query)
      .withOffsetStore(fixture.offsetStore)
      .withPersistenceId('stream')
      .withHandle((ev) => {
        seen.push(ev.event.n);
      });
    const ref = ProjectionActor.byPersistenceId<CountedEvent>(fixture.system, projectionOptions);

    await assertPollCadence(fixture, seen, 250);

    ref.stop();
    await fixture.system.terminate();
  });

  test('an empty liveOptions does not erase it — the object is not the unit of merge', async () => {
    // `withLiveOptions({})` is what a `given.liveOptions ?? fromConfig` merge
    // gets wrong: the object is present and truthy, so it wins whole and puts
    // the cadence back to the built-in 1 s while saying nothing about it.
    const fixture = newFixture('proj-config-poll-empty', 'actor-ts.projection { poll-interval = 250ms }');
    await fixture.journal.append('stream', [{ event: { n: 1 } }], 0);

    const seen: number[] = [];
    const projectionOptions = ByPersistenceIdProjectionOptions.create<CountedEvent>()
      .withName('poll-empty-proj')
      .withQuery(fixture.query)
      .withOffsetStore(fixture.offsetStore)
      .withPersistenceId('stream')
      .withLiveOptions({})
      .withHandle((ev) => {
        seen.push(ev.event.n);
      });
    const ref = ProjectionActor.byPersistenceId<CountedEvent>(fixture.system, projectionOptions);

    await assertPollCadence(fixture, seen, 250);

    ref.stop();
    await fixture.system.terminate();
  });

  test('an explicit undefined falls through to it rather than shadowing it', async () => {
    // The stricter half of the same rule, and the one `{}` cannot catch: an
    // own property whose value is `undefined` survives an object spread, so
    // `{ ...fromConfigLive, ...given.liveOptions }` would overwrite 250 with
    // `undefined` here.  Project-wide, `undefined` on a higher layer means
    // "not set" and must fall through — which only a per-field `??` gives.
    const fixture = newFixture('proj-config-poll-undef', 'actor-ts.projection { poll-interval = 250ms }');
    await fixture.journal.append('stream', [{ event: { n: 1 } }], 0);

    const seen: number[] = [];
    const projectionOptions = ByPersistenceIdProjectionOptions.create<CountedEvent>()
      .withName('poll-undefined-proj')
      .withQuery(fixture.query)
      .withOffsetStore(fixture.offsetStore)
      .withPersistenceId('stream')
      .withLiveOptions({ pollIntervalMs: undefined })
      .withHandle((ev) => {
        seen.push(ev.event.n);
      });
    const ref = ProjectionActor.byPersistenceId<CountedEvent>(fixture.system, projectionOptions);

    await assertPollCadence(fixture, seen, 250);

    ref.stop();
    await fixture.system.terminate();
  });

  test('an explicit pollIntervalMs still outranks the configured one', async () => {
    const fixture = newFixture('proj-config-poll-explicit', 'actor-ts.projection { poll-interval = 250ms }');
    await fixture.journal.append('stream', [{ event: { n: 1 } }], 0);

    const seen: number[] = [];
    const projectionOptions = ByPersistenceIdProjectionOptions.create<CountedEvent>()
      .withName('poll-explicit-proj')
      .withQuery(fixture.query)
      .withOffsetStore(fixture.offsetStore)
      .withPersistenceId('stream')
      .withLiveOptions({ pollIntervalMs: 60 })
      .withHandle((ev) => {
        seen.push(ev.event.n);
      });
    const ref = ProjectionActor.byPersistenceId<CountedEvent>(fixture.system, projectionOptions);

    await assertPollCadence(fixture, seen, 60);

    ref.stop();
    await fixture.system.terminate();
  });
});

/* ------------------------- group-after-envelopes ------------------------ */

/** `count` events on one stream, `n` = 1..count, all tagged `orders`. */
async function seedEvents(journal: InMemoryJournal, persistenceId: string, count: number): Promise<void> {
  const entries = Array.from({ length: count }, (_, index) => ({ event: { n: index + 1 }, tags: ['orders'] }));
  await journal.append(persistenceId, entries, 0);
}

/**
 * Every case seeds seven events before the projection starts, so all of them
 * arrive in the one tick `preStart` sends — the scheduler is never advanced,
 * and the group sizes are the cut of a single poll.
 */
describe('actor-ts.projection.group-after-envelopes sizes the groups of a grouped projection', () => {
  test('a grouped projection that names no size is cut by the configured one', async () => {
    const fixture = newFixture('proj-config-group', 'actor-ts.projection { group-after-envelopes = 3 }');
    await seedEvents(fixture.journal, 'stream', 7);

    const groups: number[][] = [];
    // No `withGroupAfterEnvelopes`: under the built-in 20 the seven events
    // would arrive as one group.
    const projectionOptions = ByPersistenceIdProjectionOptions.create<CountedEvent>()
      .withName('config-group-proj')
      .withQuery(fixture.query)
      .withOffsetStore(fixture.offsetStore)
      .withPersistenceId('stream')
      .withHandleGroup((events) => {
        groups.push(events.map((ev) => ev.event.n));
      });
    const ref = ProjectionActor.byPersistenceId<CountedEvent>(fixture.system, projectionOptions);

    await waitFor(() => groups.flat().length === 7);
    expect(groups.map((group) => group.length)).toEqual([3, 3, 1]);
    expect(groups).toEqual([[1, 2, 3], [4, 5, 6], [7]]);

    ref.stop();
    await fixture.system.terminate();
  });

  test('a by-tag projection is cut by it too', async () => {
    // The two factories merge the size separately, so one of them taking the
    // configured value says nothing about the other.
    const fixture = newFixture('proj-config-group-tag', 'actor-ts.projection { group-after-envelopes = 3 }');
    await seedEvents(fixture.journal, 'stream', 7);

    const groups: number[][] = [];
    const projectionOptions = ByTagProjectionOptions.create<CountedEvent>()
      .withName('config-group-tag-proj')
      .withQuery(fixture.query)
      .withOffsetStore(fixture.offsetStore)
      .withTag('orders')
      .withHandleGroup((events) => {
        groups.push(events.map((ev) => ev.event.n));
      });
    const ref = ProjectionActor.byTag<CountedEvent>(fixture.system, projectionOptions);

    await waitFor(() => groups.flat().length === 7);
    expect(groups).toEqual([[1, 2, 3], [4, 5, 6], [7]]);

    ref.stop();
    await fixture.system.terminate();
  });

  test('an explicit withGroupAfterEnvelopes outranks it', async () => {
    const fixture = newFixture('proj-config-group-explicit', 'actor-ts.projection { group-after-envelopes = 3 }');
    await seedEvents(fixture.journal, 'stream', 7);

    const groups: number[][] = [];
    const projectionOptions = ByPersistenceIdProjectionOptions.create<CountedEvent>()
      .withName('config-group-explicit-proj')
      .withQuery(fixture.query)
      .withOffsetStore(fixture.offsetStore)
      .withPersistenceId('stream')
      .withGroupAfterEnvelopes(5)
      .withHandleGroup((events) => {
        groups.push(events.map((ev) => ev.event.n));
      });
    const ref = ProjectionActor.byPersistenceId<CountedEvent>(fixture.system, projectionOptions);

    await waitFor(() => groups.flat().length === 7);
    expect(groups).toEqual([
      [1, 2, 3, 4, 5],
      [6, 7],
    ]);

    ref.stop();
    await fixture.system.terminate();
  });

  test('a handle projection under the same config is delivered one event per call, and not refused', async () => {
    // The leaf is a process-wide default for grouped projections.  A handle
    // projection has no group to size, so it must neither be grouped by it
    // nor be refused the way an explicit size on it is — that refusal is for
    // a size its own code wrote, and here nobody wrote one for it.
    const fixture = newFixture('proj-config-group-handle', 'actor-ts.projection { group-after-envelopes = 3 }');
    await seedEvents(fixture.journal, 'stream', 7);

    const calls: number[] = [];
    const projectionOptions = ByPersistenceIdProjectionOptions.create<CountedEvent>()
      .withName('config-group-handle-proj')
      .withQuery(fixture.query)
      .withOffsetStore(fixture.offsetStore)
      .withPersistenceId('stream')
      .withHandle((ev) => {
        calls.push(ev.event.n);
      });
    let ref: ReturnType<typeof ProjectionActor.byPersistenceId> | undefined;
    expect(() => {
      ref = ProjectionActor.byPersistenceId<CountedEvent>(fixture.system, projectionOptions);
    }).not.toThrow();

    await waitFor(() => calls.length === 7);
    await settle();
    expect(calls).toEqual([1, 2, 3, 4, 5, 6, 7]);

    ref?.stop();
    await fixture.system.terminate();
  });
});

/* ------------------------------ validation ----------------------------- */

describe('a bad HOCON value is rejected like a bad explicit option', () => {
  function spawnWith(fixture: Fixture, name: string): void {
    const projectionOptions = ByPersistenceIdProjectionOptions.create<CountedEvent>()
      .withName(name)
      .withQuery(fixture.query)
      .withOffsetStore(fixture.offsetStore)
      .withPersistenceId('stream')
      .withHandle(() => {});
    ProjectionActor.byPersistenceId<CountedEvent>(fixture.system, projectionOptions);
  }

  test('an unknown recovery-strategy throws OptionsError out of the static factory', async () => {
    const fixture = newFixture('proj-config-bad-strategy', 'actor-ts.projection { recovery-strategy = "nonsense" }');

    // Out of the *factory*, synchronously — not as a supervised actor failure
    // that would hand the caller a ref which never works.
    expect(() => spawnWith(fixture, 'bad-strategy-proj')).toThrow(OptionsError);
    expect(() => spawnWith(fixture, 'bad-strategy-proj')).toThrow(/recoveryStrategy must be one of/);

    await fixture.system.terminate();
  });

  test('a retry-backoff above the shipped cap trips the cross-field rule', async () => {
    // The whole reason `max-retry-backoff` had to ship alongside
    // `retry-backoff`: the cap is checked on the MERGED settings, so raising
    // only the delay puts 90 s against reference.conf's 60 s and stops every
    // projection in the process — from a config file, with no code change.
    const fixture = newFixture('proj-config-uncapped', 'actor-ts.projection { retry-backoff = 90s }');

    expect(() => spawnWith(fixture, 'uncapped-proj')).toThrow(OptionsError);
    expect(() => spawnWith(fixture, 'uncapped-proj')).toThrow(/maxRetryBackoffMs must be >= retryBackoffMs \(90000\)/);

    // And raising the cap with it is all the operator has to do.
    const capped = newFixture('proj-config-capped', 'actor-ts.projection { retry-backoff = 90s, max-retry-backoff = 120s }');
    expect(() => spawnWith(capped, 'capped-proj')).not.toThrow();

    await fixture.system.terminate();
    await capped.system.terminate();
  });

  test('a group-after-envelopes below 1 stops every grouped projection and no handle projection', async () => {
    const fixture = newFixture('proj-config-bad-group', 'actor-ts.projection { group-after-envelopes = 0 }');
    const spawnGrouped = (): void => {
      const projectionOptions = ByPersistenceIdProjectionOptions.create<CountedEvent>()
        .withName('bad-group-proj')
        .withQuery(fixture.query)
        .withOffsetStore(fixture.offsetStore)
        .withPersistenceId('stream')
        .withHandleGroup(() => {});
      ProjectionActor.byPersistenceId<CountedEvent>(fixture.system, projectionOptions);
    };

    // Checked on the merged settings like every other leaf, so a grouped
    // projection that never named a size is refused at its factory...
    expect(spawnGrouped).toThrow(OptionsError);
    expect(spawnGrouped).toThrow(/groupAfterEnvelopes must be an integer >= 1 \(got 0\)/);
    // ...and a handle projection, which the leaf does not apply to, is not.
    expect(() => spawnWith(fixture, 'bad-group-handle-proj')).not.toThrow();

    await fixture.system.terminate();
  });

  // A value no integer reader accepts fails where the leaf is read rather
  // than in the validator, so this is the case that shows where that is.
  // Read for every projection, a malformed leaf refused `handle` ones too.
  for (const [label, value] of [
    ['a fraction', '2.5'],
    ['a word', 'lots'],
  ] as const) {
    test(`a group-after-envelopes that is ${label} leaves a handle projection running`, async () => {
      const fixture = newFixture(
        `proj-config-malformed-group-handle-${value}`,
        `actor-ts.projection { group-after-envelopes = ${value} }`,
      );
      await seedEvents(fixture.journal, 'stream', 2);

      const delivered: string[] = [];
      const byPersistenceIdOptions = ByPersistenceIdProjectionOptions.create<CountedEvent>()
        .withName('malformed-group-handle-pid')
        .withQuery(fixture.query)
        .withOffsetStore(fixture.offsetStore)
        .withPersistenceId('stream')
        .withHandle((event) => {
          delivered.push(`pid#${event.event.n}`);
        });
      ProjectionActor.byPersistenceId<CountedEvent>(fixture.system, byPersistenceIdOptions);
      const byTagOptions = ByTagProjectionOptions.create<CountedEvent>()
        .withName('malformed-group-handle-tag')
        .withQuery(fixture.query)
        .withOffsetStore(fixture.offsetStore)
        .withTag('orders')
        .withHandle((event) => {
          delivered.push(`tag#${event.event.n}`);
        });
      ProjectionActor.byTag<CountedEvent>(fixture.system, byTagOptions);

      await waitFor(() => delivered.length === 4);
      expect([...delivered].sort()).toEqual(['pid#1', 'pid#2', 'tag#1', 'tag#2']);

      await fixture.system.terminate();
    });

    test(`a group-after-envelopes that is ${label} refuses every grouped projection, naming the key`, async () => {
      const fixture = newFixture(
        `proj-config-malformed-group-grouped-${value}`,
        `actor-ts.projection { group-after-envelopes = ${value} }`,
      );
      const key = /Config at "actor-ts\.projection\.group-after-envelopes" is not a/;
      const spawnByPersistenceId = (): void => {
        const projectionOptions = ByPersistenceIdProjectionOptions.create<CountedEvent>()
          .withName('malformed-group-pid')
          .withQuery(fixture.query)
          .withOffsetStore(fixture.offsetStore)
          .withPersistenceId('stream')
          .withHandleGroup(() => {});
        ProjectionActor.byPersistenceId<CountedEvent>(fixture.system, projectionOptions);
      };
      const spawnByTag = (): void => {
        const projectionOptions = ByTagProjectionOptions.create<CountedEvent>()
          .withName('malformed-group-tag')
          .withQuery(fixture.query)
          .withOffsetStore(fixture.offsetStore)
          .withTag('orders')
          .withHandleGroup(() => {});
        ProjectionActor.byTag<CountedEvent>(fixture.system, projectionOptions);
      };
      // Read for every grouped projection, as every other leaf of the block
      // is for every projection: a size of its own outranks the value, but a
      // configuration file that cannot be read is refused all the same.
      const spawnWithOwnSize = (): void => {
        const projectionOptions = ByPersistenceIdProjectionOptions.create<CountedEvent>()
          .withName('malformed-group-own-size')
          .withQuery(fixture.query)
          .withOffsetStore(fixture.offsetStore)
          .withPersistenceId('stream')
          .withGroupAfterEnvelopes(5)
          .withHandleGroup(() => {});
        ProjectionActor.byPersistenceId<CountedEvent>(fixture.system, projectionOptions);
      };

      for (const spawn of [spawnByPersistenceId, spawnByTag, spawnWithOwnSize]) {
        expect(spawn).toThrow(ConfigError);
        expect(spawn).toThrow(key);
      }

      await fixture.system.terminate();
    });
  }
});

/* ---------------------------- lookback-window --------------------------- */

/** Where the cursor in the store stands — a window cursor with no floor, so the read starts exactly one window behind it. */
const STORED_CURSOR_STAMP_MS = 100_000;

/**
 * Spawn a by-tag projection over a cursor already in the store and report the
 * offset its first poll read from.  The cursor carries an empty `delivered`
 * list, which is what makes the read start `lookbackWindowMs` behind it — a
 * plain offset would be an inclusive floor and pin the read to the cursor.
 */
async function firstReadStamp(fixture: Fixture, name: string, lookbackWindowMs?: number): Promise<number> {
  await fixture.offsetStore.saveOffset(name, 'orders', {
    timestamp: STORED_CURSOR_STAMP_MS,
    persistenceId: 'stream',
    sequenceNr: 1,
    delivered: [],
  });
  const readFrom: number[] = [];
  const currentEventsByTag = fixture.query.currentEventsByTag.bind(fixture.query);
  fixture.query.currentEventsByTag = ((...args: Parameters<typeof currentEventsByTag>) => {
    readFrom.push(args[1].timestamp);
    return currentEventsByTag(...args);
  }) as typeof fixture.query.currentEventsByTag;
  const base = ByTagProjectionOptions.create<CountedEvent>()
    .withName(name)
    .withQuery(fixture.query)
    .withOffsetStore(fixture.offsetStore)
    .withTag('orders')
    .withHandle(() => {});
  const projectionOptions = lookbackWindowMs === undefined ? base : base.withLookbackWindowMs(lookbackWindowMs);
  const ref = ProjectionActor.byTag<CountedEvent>(fixture.system, projectionOptions);
  await waitFor(() => readFrom.length > 0);
  ref.stop();
  return readFrom[0]!;
}

describe("actor-ts.projection.lookback-window sizes a by-tag projection's re-read", () => {
  test('a projection that names no window re-reads the configured one', async () => {
    const fixture = newFixture('proj-config-lookback', 'actor-ts.projection { lookback-window = 5s }');
    expect(await firstReadStamp(fixture, 'lookback-config')).toBe(STORED_CURSOR_STAMP_MS - 5_000);
    await fixture.system.terminate();
  });

  test('the shipped default applies when neither the projection nor the config names one', async () => {
    const fixture = newFixture('proj-config-lookback-default', '');
    expect(await firstReadStamp(fixture, 'lookback-default')).toBe(STORED_CURSOR_STAMP_MS - DEFAULT_TAG_LOOKBACK_WINDOW_MS);
    await fixture.system.terminate();
  });

  test('an explicit window outranks the configured one', async () => {
    const fixture = newFixture('proj-config-lookback-explicit', 'actor-ts.projection { lookback-window = 5s }');
    expect(await firstReadStamp(fixture, 'lookback-explicit', 2_000)).toBe(STORED_CURSOR_STAMP_MS - 2_000);
    await fixture.system.terminate();
  });

  test('a negative window is refused by the factory, naming the field', async () => {
    const fixture = newFixture('proj-config-lookback-negative', '');
    const spawn = (): void => {
      const projectionOptions = ByTagProjectionOptions.create<CountedEvent>()
        .withName('lookback-negative')
        .withQuery(fixture.query)
        .withTag('orders')
        .withLookbackWindowMs(-1)
        .withHandle(() => {});
      ProjectionActor.byTag<CountedEvent>(fixture.system, projectionOptions);
    };
    expect(spawn).toThrow(OptionsError);
    expect(spawn).toThrow('lookbackWindowMs');
    await fixture.system.terminate();
  });

  test.each([Number.NaN, Number.POSITIVE_INFINITY])('a non-finite window (%p) is refused by the factory', async (window) => {
    const fixture = newFixture('proj-config-lookback-non-finite', '');
    const spawn = (): void => {
      const projectionOptions = ByTagProjectionOptions.create<CountedEvent>()
        .withName('lookback-non-finite')
        .withQuery(fixture.query)
        .withTag('orders')
        .withLookbackWindowMs(window)
        .withHandle(() => {});
      ProjectionActor.byTag<CountedEvent>(fixture.system, projectionOptions);
    };
    expect(spawn).toThrow(OptionsError);
    expect(spawn).toThrow('lookbackWindowMs');
    await fixture.system.terminate();
  });

  test('a zero window is accepted and reads forward-only from the cursor', async () => {
    const fixture = newFixture('proj-config-lookback-zero', '');
    expect(await firstReadStamp(fixture, 'lookback-zero', 0)).toBe(STORED_CURSOR_STAMP_MS);
    await fixture.system.terminate();
  });
});
