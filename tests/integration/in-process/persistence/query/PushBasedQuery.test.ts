/**
 * Tests for the push-based PersistenceQuery path (#42).
 *
 * The contract:
 *
 *   - When `journal.events` exists, `eventsByPersistenceId` and
 *     `eventsByTag` deliver events through the journal's event bus rather
 *     than by polling — asserted by setting `pollIntervalMs` out of reach,
 *     so a delivery that happened at all can only have been pushed.
 *   - The catch-up read + bus-subscribe race doesn't double-emit
 *     events that arrived during the catch-up window.
 *   - `iterator.return()` unsubscribes from the bus.
 *   - Journals without `.events` keep working via the original
 *     poll loop (regression guard).
 */
import { describe, expect, test } from 'bun:test';
import { InMemoryJournal } from '../../../../../src/persistence/journals/InMemoryJournal.js';
import { SqliteJournal } from '../../../../../src/persistence/journals/SqliteJournal.js';
import { SqliteJournalOptions } from '../../../../../src/persistence/journals/SqliteJournalOptions.js';
import { InMemoryQuery } from '../../../../../src/persistence/query/InMemoryQuery.js';
import { offsetStart } from '../../../../../src/persistence/query/PersistenceQuery.js';
import type { Journal } from '../../../../../src/persistence/Journal.js';
import type { PersistentEvent } from '../../../../../src/persistence/JournalTypes.js';

import { awaitCondition, sleep } from '../../../../util/AwaitCondition.js';

/**
 * A poll interval no test here can reach, so "delivered promptly" becomes
 * "delivered by the push path" — a structural fact instead of a stopwatch.
 *
 * These three cases used to assert `elapsed < 100`, which is a claim about the
 * machine as much as about the code: on a loaded runner a correct push can
 * cross 100 ms, and a *wrong* one that fell back to polling would still pass
 * whenever the default interval happened to be short.  With the fallback set
 * an hour out, the push path delivering is the only way `next()` ever
 * resolves, and a regression hangs the case instead of slowing it (#1338).
 *
 * Test 4 deliberately does not use it: that one is the poll-fallback
 * regression guard, and polling is the behaviour it exists to check.
 */
const UNREACHABLE_POLL_INTERVAL_MS = 60 * 60 * 1_000;

/**
 * Every remaining sleep here is a fixture rather than a wait, and each says so
 * at its own call site.
 *
 * Two shapes only.  In a producer closure the delay is what puts the append
 * *after* the consumer parked on `next()` — the thing the latency assertion
 * measures — and "the consumer is parked" is not observable from outside the
 * iterator, so there is nothing to poll for.  In test 2 the delay is an absence
 * window: no fourth event may arrive, which is already true at t=0 and has to
 * still hold later.  The subscribe/unsubscribe bookkeeping in test 4 was the
 * one real sleep-then-assert and is an `awaitCondition` (#418).
 */

describe('Push-based PersistenceQuery — InMemoryJournal', () => {
  test('1. delivers a freshly-appended event through the push path, not the poll', async () => {
    const journal = new InMemoryJournal();
    const query = new InMemoryQuery(journal);
    // A poll interval that cannot fire inside this test's cap.  The claim is
    // *which path delivered the event*, and this makes it structural: with the
    // push path working the event arrives at once, and if it ever routed
    // through the poll fallback instead the test hangs rather than passing
    // slowly.  That is what the elapsed-time bound below used to approximate.
    const stream = query.eventsByPersistenceId<{ n: number }>('a', 1, {
      pollIntervalMs: UNREACHABLE_POLL_INTERVAL_MS,
    });
    const it = stream[Symbol.asyncIterator]();

    // Schedule an append AFTER the iterator is already waiting.
    const t0 = Date.now();
    void (async (): Promise<void> => {
      await sleep(10); // append after the consumer parked — the fixture the latency below measures
      await journal.append('a', [{ event: { n: 42 } }], 0);
    })();

    const result = await it.next();
    expect(result.done).toBe(false);
    expect((result.value as PersistentEvent<{ n: number }>).event.n).toBe(42);

    await it.return!();
  });

  test('2. catch-up race — pre-iterator events + post-iterator events delivered exactly once', async () => {
    const journal = new InMemoryJournal();
    // Pre-iterator append.
    await journal.append('a', [{ event: { n: 1 } }, { event: { n: 2 } }], 0);
    const query = new InMemoryQuery(journal);
    const stream = query.eventsByPersistenceId<{ n: number }>('a', 1);
    const it = stream[Symbol.asyncIterator]();

    // Concurrently with subscribe + catch-up, append a third event.
    void (async (): Promise<void> => {
      await sleep(5); // land the third append inside the subscribe + catch-up window
      await journal.append('a', [{ event: { n: 3 } }], 2);
    })();

    const first = await it.next();
    const second = await it.next();
    const third = await it.next();

    expect((first.value as PersistentEvent<{ n: number }>).event.n).toBe(1);
    expect((second.value as PersistentEvent<{ n: number }>).event.n).toBe(2);
    expect((third.value as PersistentEvent<{ n: number }>).event.n).toBe(3);

    // Make sure no fourth event slipped in.
    let extra: IteratorResult<PersistentEvent<{ n: number }>> | null = null;
    void (async (): Promise<void> => {
      extra = await it.next();
    })();
    // An absence: no fourth event may arrive, so the condition is already true
    // at t=0 and has to still hold when it is read.  Nothing to poll for.
    await sleep(50);
    expect(extra).toBeNull();

    await it.return!();
  });

  test('3. tag query is delivered by the push path too', async () => {
    const journal = new InMemoryJournal();
    const query = new InMemoryQuery(journal);
    const stream = query.eventsByTag<{ message: string }>('orders', offsetStart, {
      pollIntervalMs: UNREACHABLE_POLL_INTERVAL_MS,
    });
    const it = stream[Symbol.asyncIterator]();

    const t0 = Date.now();
    void (async (): Promise<void> => {
      await sleep(10); // append after the consumer parked — the fixture the latency below measures
      await journal.append('a', [{ event: { message: 'one' }, tags: ['orders'] }], 0);
    })();

    const result = await it.next();
    expect(result.done).toBe(false);
    expect((result.value as { event: PersistentEvent<{ message: string }> }).event.event.message).toBe('one');

    await it.return!();
  });

  test('4. iterator.return() unsubscribes from the bus', async () => {
    const journal = new InMemoryJournal();
    const initialCount = journal.events!.subscriberCount!();
    const stream = new InMemoryQuery(journal).eventsByPersistenceId<{ n: number }>('a', 1);
    const it = stream[Symbol.asyncIterator]();

    // Force the iterator to actually subscribe — the subscribe happens
    // in the iterator factory itself, so by the time we call next()
    // the listener is registered.
    void it.next();
    await awaitCondition(() => journal.events!.subscriberCount!() === initialCount + 1, {
      timeoutMs: 4_000,
      label: 'the iterator subscribed to the event bus',
    });
    expect(journal.events!.subscriberCount!()).toBe(initialCount + 1);

    await it.return!();
    await awaitCondition(() => journal.events!.subscriberCount!() === initialCount, {
      timeoutMs: 4_000,
      label: 'the iterator unsubscribed from the event bus',
    });
    expect(journal.events!.subscriberCount!()).toBe(initialCount);
  });
});

describe('Push-based PersistenceQuery — SqliteJournal', () => {
  test('5. the SQLite journal delivers through the push path as well', async () => {
    const journalOptions = SqliteJournalOptions.create().withPath(':memory:');
    const journal = new SqliteJournal(journalOptions);
    // Force-init the DB so the bus + statements are wired up.
    await journal.persistenceIds();
    const query = new InMemoryQuery(journal);
    const stream = query.eventsByPersistenceId<{ k: string }>('z', 1, {
      pollIntervalMs: UNREACHABLE_POLL_INTERVAL_MS,
    });
    const it = stream[Symbol.asyncIterator]();

    const t0 = Date.now();
    void (async (): Promise<void> => {
      await sleep(10); // append after the consumer parked — the fixture the latency below measures
      await journal.append('z', [{ event: { k: 'hi' } }], 0);
    })();

    const result = await it.next();
    expect(result.done).toBe(false);
    expect((result.value as PersistentEvent<{ k: string }>).event.k).toBe('hi');

    await it.return!();
    await journal.close();
  });
});

describe('Push-based PersistenceQuery — fallback', () => {
  test('6. journal without `events` capability still works via poll', async () => {
    // Hand-rolled minimal journal — no `events` field; emulates a
    // cross-process backend like Cassandra.
    const events: PersistentEvent<unknown>[] = [];
    const noBusJournal: Journal = {
      async append(persistenceId, entries, expectedSeq) {
        const startSeq = events.length;
        if (startSeq !== expectedSeq) {
          throw new Error(`concurrency: expected ${expectedSeq}, was ${startSeq}`);
        }
        const written = entries.map((entry, i) => ({
          persistenceId,
          sequenceNr: startSeq + i + 1,
          event: entry.event,
          timestamp: Date.now(),
          tags: entry.tags ? [...entry.tags] : undefined,
        }));
        events.push(...(written as PersistentEvent<unknown>[]));
        return written as never;
      },
      async read(persistenceId, fromSeq, toSeq) {
        return events.filter(
          (e) => e.persistenceId === persistenceId && e.sequenceNr >= fromSeq && (toSeq === undefined || e.sequenceNr <= toSeq),
        ) as never;
      },
      async highestSeq() {
        return events.length;
      },
      async delete() {
        /* no-op */
      },
      async persistenceIds() {
        return Array.from(new Set(events.map((e) => e.persistenceId)));
      },
      // no `events` field — push path is unavailable.
    };

    const query = new InMemoryQuery(noBusJournal);
    const stream = query.eventsByPersistenceId<{ n: number }>('a', 1, { pollIntervalMs: 50 });
    const it = stream[Symbol.asyncIterator]();

    void (async (): Promise<void> => {
      await sleep(20); // append after the consumer parked, inside the 50 ms poll window
      await noBusJournal.append('a', [{ event: { n: 7 } }], 0);
    })();

    const result = await it.next();
    expect(result.done).toBe(false);
    expect((result.value as PersistentEvent<{ n: number }>).event.n).toBe(7);

    await it.return!();
  });
});
