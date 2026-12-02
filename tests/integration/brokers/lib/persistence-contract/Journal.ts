/**
 * `Journal` contract scenarios — one set, run against every implementation
 * (in-memory, SQLite, the relational backends behind their fake pools, and
 * the same backends against a live database in the Docker suites).
 *
 * The point of the shared set is that a behaviour only has to be *specified*
 * once: a case like "the high-water mark survives a full delete" is then
 * automatically checked everywhere instead of being added to whichever
 * backend's hand-written suite happened to prompt it (#390).
 */
import type { Journal } from '../../../../../src/persistence/Journal.js';
import { JournalConcurrencyError } from '../../../../../src/persistence/JournalTypes.js';
import { offsetStart } from '../../../../../src/persistence/query/PersistenceQuery.js';
import { FaultInjectingJournal, FaultInjectingJournalOptions } from '../../../../../src/testkit/index.js';
import { assert, assertEqual, expectThrows } from './Assert.js';
import { lateCommitContractScenarios } from './LateCommit.js';
import { closeQuietly, type ContractScenario, type JournalHarness } from './Types.js';

/**
 * `raiseCompactionMark` is optional and its absence is meaningful
 * (`src/persistence/Journal.ts`), so a harness that declares it absent skips
 * these two scenarios instead of failing them.
 *
 * Every in-tree journal implements the method, which is why asserting its
 * presence inside `run` went unnoticed: the suite has to be able to certify a
 * *conforming* journal that omits it, not only the eleven that implement it
 * (#536).
 */
function compactionMarkSkip(harness: JournalHarness): string | null {
  return harness.capabilities?.compactionMark === false ? 'journal does not implement the optional raiseCompactionMark' : null;
}

/**
 * Assert that `append` refuses a tag list, at sequence 0 so a store that let
 * it through would be caught by the `highestSeq` check that follows.
 *
 * Matched on the message rather than through `expectThrows`, which keys on
 * `error.name`: the tag rules throw a plain `Error`, so the name says nothing
 * and a `JournalError` wrapping some unrelated driver failure would satisfy it.
 */
async function assertRejectsTagList(
  journal: Journal,
  persistenceId: string,
  tags: ReadonlyArray<string>,
  what: string,
): Promise<void> {
  try {
    await journal.append(persistenceId, [{ event: 'rejected', tags }], 0);
  } catch (e) {
    const message = (e as Error).message;
    assert(/empty tag|duplicate tag/.test(message), `${what}: expected the tag rules to reject it, got ${message}`);
    return;
  }
  throw new Error(`assertion failed: ${what} was accepted — ${JSON.stringify(tags)} must be refused on every backend`);
}

export function journalContractScenarios(): ContractScenario<JournalHarness>[] {
  return [
    {
      name: 'append assigns monotonic sequence numbers starting at 1',
      async run(harness) {
        const journal = await harness.make();
        const persistenceId = harness.pid('append');
        try {
          const written = await journal.append(persistenceId, [{ event: 'e1' }, { event: 'e2' }, { event: 'e3' }], 0);
          assertEqual(
            written.map((e) => e.sequenceNr),
            [1, 2, 3],
            'assigned sequence numbers',
          );
          assertEqual(
            written.map((e) => e.event),
            ['e1', 'e2', 'e3'],
            'returned payloads',
          );
          assert(
            written.every((e) => e.persistenceId === persistenceId),
            'events carry the persistence id',
          );
          assertEqual(await journal.highestSeq(persistenceId), 3, 'highestSeq after append');
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'read round-trips payloads with numeric sequenceNr and timestamp',
      async run(harness) {
        const journal = await harness.make();
        const persistenceId = harness.pid('read');
        try {
          await journal.append(persistenceId, [{ event: { n: 1 } }, { event: { n: 2 } }], 0);
          const read = await journal.read<{ n: number }>(persistenceId, 1);
          assertEqual(
            read.map((e) => e.event.n),
            [1, 2],
            'payloads survive the round-trip',
          );
          // Relational drivers hand BIGINT columns back as strings — every
          // backend must coerce before returning them to the actor layer.
          assert(
            read.every((e) => typeof e.sequenceNr === 'number'),
            'sequenceNr is a number',
          );
          assert(
            read.every((e) => typeof e.timestamp === 'number'),
            'timestamp is a number',
          );
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'rich payload types survive the store round-trip',
      async run(harness) {
        const journal = await harness.make();
        const persistenceId = harness.pid('rich-types');
        // The one scenario that would have caught #888: bare JSON.stringify
        // flattens Set/Map to {}, stringifies Date, and throws on bigint —
        // and only a real store surfaces it, which is exactly why it lives
        // in the shared contract and not in a backend-specific suite.
        type RichEvent = {
          at: Date;
          roles: Set<string>;
          balances: Map<string, bigint>;
          raw: Uint8Array;
          nested: { deep: Array<Set<number>> };
          ratio: number;
          missing: number;
          pattern: RegExp;
          histogram: Int32Array;
        };
        try {
          await journal.append<RichEvent>(
            persistenceId,
            [
              {
                event: {
                  at: new Date('2024-06-01T12:00:00.000Z'),
                  roles: new Set(['admin', 'auditor']),
                  balances: new Map([
                    ['acc-1', 1500n],
                    ['acc-2', -25n],
                  ]),
                  raw: new Uint8Array([1, 2, 250]),
                  nested: { deep: [new Set([1, 2])] },
                  ratio: Infinity,
                  missing: NaN,
                  pattern: /^ord-\d+$/i,
                  histogram: new Int32Array([1, -2, 3]),
                },
              },
            ],
            0,
          );
          const read = await journal.read<RichEvent>(persistenceId, 1);
          const event = read[0]!.event;
          // instanceof + value checks on purpose: assertEqual JSON-stringifies,
          // which cannot tell a Set from {} (and throws on bigint).
          assert(event.at instanceof Date, 'Date survives as a Date instance');
          assertEqual(event.at.toISOString(), '2024-06-01T12:00:00.000Z', 'Date value is preserved');
          assert(event.roles instanceof Set, 'Set survives as a Set instance');
          assertEqual(Array.from(event.roles).sort(), ['admin', 'auditor'], 'Set members are preserved');
          assert(event.balances instanceof Map, 'Map survives as a Map instance');
          assert(event.balances.get('acc-1') === 1500n, 'positive bigint Map value is preserved');
          assert(event.balances.get('acc-2') === -25n, 'negative bigint Map value is preserved');
          assert(event.raw instanceof Uint8Array, 'Uint8Array survives as bytes');
          assertEqual(Array.from(event.raw), [1, 2, 250], 'byte values are preserved');
          assert(event.nested.deep[0] instanceof Set, 'rich types survive arbitrarily nested');
          assert(event.ratio === Infinity, 'Infinity survives instead of becoming null (#889)');
          assert(Number.isNaN(event.missing), 'NaN survives instead of becoming null (#889)');
          assert(event.pattern instanceof RegExp, 'RegExp survives as a RegExp instance');
          assert(event.pattern.test('ORD-42'), 'RegExp source and flags are preserved');
          assert(event.histogram instanceof Int32Array, 'typed arrays survive as instances');
          assertEqual(Array.from(event.histogram), [1, -2, 3], 'typed-array values are preserved');
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'read honours the inclusive fromSeq / toSeq bounds',
      async run(harness) {
        const journal = await harness.make();
        const persistenceId = harness.pid('range');
        try {
          await journal.append(persistenceId, [{ event: 'a' }, { event: 'b' }, { event: 'c' }, { event: 'd' }], 0);
          assertEqual(
            (await journal.read(persistenceId, 2, 3)).map((e) => e.sequenceNr),
            [2, 3],
            'bounded read',
          );
          assertEqual(
            (await journal.read(persistenceId, 3)).map((e) => e.sequenceNr),
            [3, 4],
            'open-ended read',
          );
          assertEqual(
            (await journal.read(persistenceId, 2, 2)).map((e) => e.sequenceNr),
            [2],
            'single-element range',
          );
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'stale expectedSeq throws JournalConcurrencyError reporting the actual head',
      async run(harness) {
        const journal = await harness.make();
        const persistenceId = harness.pid('concurrency');
        try {
          await journal.append(persistenceId, [{ event: 'a' }, { event: 'b' }], 0);
          const error = (await expectThrows(
            () => journal.append(persistenceId, [{ event: 'x' }], 0),
            'JournalConcurrencyError',
            'append with a stale expectedSeq',
          )) as JournalConcurrencyError;
          assertEqual(error.expectedSeq, 0, 'error reports the rejected expectedSeq');
          assertEqual(error.actualSeq, 2, 'error reports the actual head');
          // The rejected append must not have written anything.
          assertEqual(await journal.highestSeq(persistenceId), 2, 'head unchanged after the rejection');
          const resumed = await journal.append(persistenceId, [{ event: 'c' }], 2);
          assertEqual(
            resumed.map((e) => e.sequenceNr),
            [3],
            'append resumes with the correct expectedSeq',
          );
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'concurrent appends at the same expectedSeq leave exactly one winner',
      async run(harness) {
        const journal = await harness.make();
        const persistenceId = harness.pid('race');
        try {
          // Race at whatever the current head is rather than assuming 0, so a
          // live suite re-run against a database that was not wiped still
          // exercises real contention instead of failing on the first append.
          const head = await journal.highestSeq(persistenceId);

          // Six writers all believing they hold the current head.  Whether a
          // given one loses at the head check or at the conditional write is a
          // matter of timing — the guarantee under test is that the *stream*
          // stays sound either way, which is what the duplicate-key backstop
          // exists for.  On a relational store this is also the only scenario
          // that reaches that backstop at all.
          const attempts = await Promise.allSettled(
            Array.from({ length: 6 }, (_, index) => journal.append(persistenceId, [{ event: `writer-${index}` }], head)),
          );
          const winners = attempts.filter((attempt) => attempt.status === 'fulfilled');
          const losers = attempts.filter((attempt) => attempt.status === 'rejected');
          assertEqual(winners.length, 1, 'exactly one append succeeds');
          for (const loser of losers) {
            const error = (loser as PromiseRejectedResult).reason as Error;
            assert(
              error.name === 'JournalConcurrencyError',
              `a losing append reports a concurrency conflict, got ${error.name}: ${error.message}`,
            );
          }
          // No lost or duplicated writes: the stream holds exactly the winner.
          assertEqual(await journal.highestSeq(persistenceId), head + 1, 'the head advanced exactly once');
          const stored = await journal.read<string>(persistenceId, head + 1);
          assertEqual(
            stored.map((event) => event.sequenceNr),
            [head + 1],
            'exactly one event is stored',
          );
          // And it is the *winner's* event.  A store that upserts instead of
          // rejecting would keep one row at the contested sequence number while
          // silently replacing its payload — the row count alone cannot see that.
          const won = (winners[0] as PromiseFulfilledResult<Array<{ event: string }>>).value;
          assertEqual(stored[0]!.event, won[0]!.event, 'the surviving event belongs to the winner');
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'highestSeq is 0 for an unknown persistence id',
      async run(harness) {
        const journal = await harness.make();
        try {
          assertEqual(await journal.highestSeq(harness.pid('never-written')), 0, 'highestSeq of an unknown id');
          assertEqual(await journal.read(harness.pid('never-written'), 1), [], 'read of an unknown id');
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      // The claim behind `atomicBatchAppend` (#959), checked where it is
      // made.  The batch fails on its *second* event — a circular reference
      // the payload codec refuses — so a backend that writes event by event
      // has already sent the first one when the failure arrives, and only a
      // real transaction (or an encode-everything-first append) leaves no
      // prefix behind.  A journal that declares `false` makes no such claim,
      // so the scenario asserts only that the batch was rejected; the prefix
      // it may leave is what `PersistentActor.persistAll` refuses to risk.
      name: 'a journal declaring atomicBatchAppend leaves no prefix of a batch that fails partway',
      skip: (harness) =>
        harness.capabilities?.transactionRollback === false ? 'the harness store does not model a transaction rollback' : null,
      async run(harness) {
        const journal = await harness.make();
        const persistenceId = harness.pid('atomic-batch');
        const circular: Record<string, unknown> = { kind: 'circular' };
        circular.self = circular;
        try {
          let rejected = false;
          try {
            await journal.append<unknown>(persistenceId, [{ event: 'first' }, { event: circular }, { event: 'third' }], 0);
          } catch {
            rejected = true;
          }
          assert(rejected, 'an append whose second event cannot be encoded must reject');
          if (journal.atomicBatchAppend === false) return;
          assertEqual(await journal.highestSeq(persistenceId), 0, 'no event of the failed batch is committed');
          assertEqual(await journal.read(persistenceId, 1), [], 'no event of the failed batch is readable');
          const retried = await journal.append(persistenceId, [{ event: 'first' }, { event: 'third' }], 0);
          assertEqual(
            retried.map((event) => event.sequenceNr),
            [1, 2],
            'the batch retried at 0 lands at 1..2',
          );
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'empty append is a no-op and does not check concurrency',
      async run(harness) {
        const journal = await harness.make();
        const persistenceId = harness.pid('empty');
        try {
          assertEqual(await journal.append(persistenceId, [], 0), [], 'empty append on a fresh id returns []');
          assertEqual(await journal.highestSeq(persistenceId), 0, 'empty append does not advance the head');

          await journal.append(persistenceId, [{ event: 'a' }, { event: 'b' }], 0);
          // Nothing is being written, so there is nothing to conflict over —
          // an empty append is a no-op even when expectedSeq is stale.
          assertEqual(await journal.append(persistenceId, [], 0), [], 'empty append with a stale expectedSeq returns []');
          assertEqual(await journal.highestSeq(persistenceId), 2, 'head unchanged by the empty append');
          assertEqual((await journal.read(persistenceId, 1)).length, 2, 'no phantom events written');
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'tags round-trip on append and read',
      skip: (harness) => (harness.capabilities?.tags === false ? 'store does not support tags' : null),
      async run(harness) {
        const journal = await harness.make();
        const persistenceId = harness.pid('tags');
        try {
          const written = await journal.append(
            persistenceId,
            [
              { event: 'a', tags: ['tagAlpha', 'tagBeta'] },
              { event: 'b', tags: ['tagAlpha', 'tagBeta'] },
            ],
            0,
          );
          assertEqual(written[0]!.tags, ['tagAlpha', 'tagBeta'], 'returned events carry the tags');
          const read = await journal.read(persistenceId, 1);
          assertEqual(read[0]!.tags, ['tagAlpha', 'tagBeta'], 'tags survive the round-trip');
          assertEqual(read[1]!.tags, ['tagAlpha', 'tagBeta'], 'each event keeps the tags it was given');
          // An untagged append leaves the field absent rather than empty.
          await journal.append(persistenceId, [{ event: 'c' }], 2);
          const untagged = (await journal.read(persistenceId, 3))[0]!;
          assert(untagged.tags === undefined, 'untagged events report no tags');
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'per-event tags round-trip in a multi-event append',
      skip: (harness) => (harness.capabilities?.tags === false ? 'store does not support tags' : null),
      async run(harness) {
        const journal = await harness.make();
        const persistenceId = harness.pid('per-event-tags');
        // The batch used to be stamped with ONE tag list — whichever the first
        // event had — so a mixed `persistAll` was wrong in both directions at
        // once (#631).  Both are asserted below, because a backend that fixed
        // only the false negative (by unioning the batch's tags, say) would
        // still hand a by-tag projection events it never tagged.
        try {
          await journal.append(
            persistenceId,
            [{ event: 'orderPlaced', tags: ['order'] }, { event: 'paymentCaptured', tags: ['payment'] }, { event: 'noteAdded' }],
            0,
          );
          const read = await journal.read(persistenceId, 1);
          assertEqual(
            read.map((e) => e.event),
            ['orderPlaced', 'paymentCaptured', 'noteAdded'],
            'payload order',
          );

          // False negative: the second event's own tag must have been written.
          assertEqual(read[1]!.tags, ['payment'], 'the second event carries its own tags');
          // False positive: it must NOT have inherited the first event's.
          assert(
            !(read[1]!.tags ?? []).includes('order'),
            `the second event must not carry the first event's tags, got ${JSON.stringify(read[1]!.tags)}`,
          );
          assertEqual(read[0]!.tags, ['order'], 'the first event is unaffected');
          // An untagged event inside a tagged batch stays untagged.
          assert(read[2]!.tags === undefined, 'an untagged event in a tagged batch reports no tags');
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'no journal accepts an empty or duplicate tag',
      skip: (harness) => (harness.capabilities?.tags === false ? 'store does not support tags' : null),
      async run(harness) {
        const journal = await harness.make();
        const persistenceId = harness.pid('degenerate-tags');
        // The one place the #740 asymmetry is observable.  An empty tag used
        // to mean something different on every store — dropped from the SQL
        // tags table but kept in the CSV column read back from it, indexed as
        // a queryable '' bucket on MongoDB, a hot `tag = ''` partition on the
        // Cassandra tag index, and a rejected item on DynamoDB, whose string
        // set may hold neither an empty nor a repeated member.  A repeat had
        // the same spread.  Asserting the *rejection* rather than the storage
        // shape is deliberate: the in-process fakes model no set semantics at
        // all (FakeDynamoDb has no `SS` handling), so a scenario written
        // against what the store keeps would pass vacuously there while the
        // live service failed the append.
        try {
          await assertRejectsTagList(journal, persistenceId, ['tenant-1', ''], 'an empty tag');
          await assertRejectsTagList(journal, persistenceId, [''], 'a lone empty tag');
          await assertRejectsTagList(journal, persistenceId, ['order', 'order'], 'a duplicate tag');
          // Nothing was written by any of the three, so the stream is untouched
          // and the next legitimate append still starts at 1.
          assertEqual(await journal.highestSeq(persistenceId), 0, 'no rejected append left a row behind');
          const written = await journal.append(persistenceId, [{ event: 'ok', tags: ['order', 'payment'] }], 0);
          assertEqual(
            written.map((e) => e.sequenceNr),
            [1],
            'a well-formed tag list still appends',
          );
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'partial delete compacts up to toSeq and keeps the surviving head',
      async run(harness) {
        const journal = await harness.make();
        const persistenceId = harness.pid('partial-delete');
        try {
          await journal.append(persistenceId, [{ event: 'e1' }, { event: 'e2' }, { event: 'e3' }], 0);
          await journal.delete(persistenceId, 2);
          assertEqual(
            (await journal.read(persistenceId, 1)).map((e) => e.sequenceNr),
            [3],
            'events up to toSeq are gone',
          );
          assertEqual(await journal.highestSeq(persistenceId), 3, 'highestSeq is the surviving head');
          const written = await journal.append(persistenceId, [{ event: 'e4' }], 3);
          assertEqual(
            written.map((e) => e.sequenceNr),
            [4],
            'append continues after the compaction',
          );
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'full delete preserves highestSeq and the next append continues the sequence',
      async run(harness) {
        const journal = await harness.make();
        const persistenceId = harness.pid('full-delete');
        try {
          await journal.append(persistenceId, [{ event: 'e1' }, { event: 'e2' }, { event: 'e3' }], 0);
          // Full compaction past a snapshot: every event for the id is dropped.
          await journal.delete(persistenceId, 3);
          assertEqual(await journal.read(persistenceId, 1), [], 'all events are gone');
          // … but sequence numbers are never reused, so the counter stands.
          assertEqual(await journal.highestSeq(persistenceId), 3, 'highestSeq survives the full delete');
          const written = await journal.append(persistenceId, [{ event: 'e4' }], 3);
          assertEqual(
            written.map((e) => e.sequenceNr),
            [4],
            'the recovered actor can append at the old head',
          );
          assertEqual(await journal.highestSeq(persistenceId), 4, 'head advances from the preserved mark');
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'a deleted event is invisible to currentEventsByTag',
      skip: (harness) => {
        if (harness.capabilities?.tags === false) return 'store does not support tags';
        if (harness.makeQuery === undefined) return 'backend has no query implementation';
        return null;
      },
      async run(harness) {
        const journal = await harness.make();
        const persistenceId = harness.pid('delete-tag-index');
        // Namespaced like the ids: a tag query is global across persistence
        // ids, so against a live database a fixed tag string would pick up
        // rows from every other backend and every earlier run.
        const tag = harness.pid('delete-tag-index-tag');
        // The read side is where a compacted event goes on living (#654).
        // `read` and `highestSeq` — the two things the other delete scenarios
        // assert — are served by the events table alone, so a backend that
        // keeps a *separate* tag index and forgets to compact it passes all
        // of them while `currentEventsByTag` still hands out the deleted
        // event, payload and all.
        try {
          const query = harness.makeQuery!(journal);
          await journal.append(
            persistenceId,
            [
              { event: 'compacted', tags: [tag] },
              { event: 'surviving', tags: [tag] },
            ],
            0,
          );
          const before = await query.currentEventsByTag<string>(tag, offsetStart);
          assertEqual(
            before.map((e) => e.event.sequenceNr),
            [1, 2],
            'both events answer the tag query before the delete',
          );

          await journal.delete(persistenceId, 1);

          const after = await query.currentEventsByTag<string>(tag, offsetStart);
          assertEqual(
            after.map((e) => e.event.sequenceNr),
            [2],
            'the compacted event no longer answers the tag query',
          );
          assertEqual(
            after.map((e) => e.event.event),
            ['surviving'],
            'the surviving event still does',
          );
          // Guard against the trivial way to pass this — dropping the index
          // wholesale — by checking the survivor kept its tag.
          assertEqual(after[0]?.event.tags, [tag], 'the surviving event keeps its tag');
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'raiseCompactionMark seeds the high-water mark of a stream with no events',
      skip: compactionMarkSkip,
      async run(harness) {
        const journal = await harness.make();
        const persistenceId = harness.pid('seed-mark');
        // A journal-to-journal copy of a compacted stream is the caller (#630):
        // the target has to inherit the prefix the source deleted, or the copy
        // renumbers every surviving event and detaches it from its snapshot.
        const raiseCompactionMark = journal.raiseCompactionMark?.bind(journal);
        try {
          // Reached only when the harness declared the capability, so this is a
          // declaration-versus-reality check, not a conformance requirement.
          assert(
            raiseCompactionMark !== undefined,
            'harness does not declare capabilities.compactionMark: false, so the journal must implement raiseCompactionMark',
          );
          await raiseCompactionMark!(persistenceId, 4);
          assertEqual(await journal.highestSeq(persistenceId), 4, 'the mark becomes the high-water mark');
          assertEqual(await journal.read(persistenceId, 1), [], 'no events are invented');
          // The mark is what `expectedSeq` is checked against, so a writer that
          // believes the stream is empty is rejected rather than renumbering it.
          const error = (await expectThrows(
            () => journal.append(persistenceId, [{ event: 'x' }], 0),
            'JournalConcurrencyError',
            'append below the seeded mark',
          )) as JournalConcurrencyError;
          assertEqual(error.actualSeq, 4, 'the rejection reports the seeded mark');
          const written = await journal.append(persistenceId, [{ event: 'e5' }], 4);
          assertEqual(
            written.map((e) => e.sequenceNr),
            [5],
            'append continues the source numbering',
          );
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'raiseCompactionMark is monotonic and never deletes events',
      skip: compactionMarkSkip,
      async run(harness) {
        const journal = await harness.make();
        const persistenceId = harness.pid('monotonic-mark');
        const raiseCompactionMark = journal.raiseCompactionMark?.bind(journal);
        try {
          assert(
            raiseCompactionMark !== undefined,
            'harness does not declare capabilities.compactionMark: false, so the journal must implement raiseCompactionMark',
          );
          await journal.append(persistenceId, [{ event: 'e1' }, { event: 'e2' }, { event: 'e3' }], 0);
          // Below the head: a sequence number handed out once may never be
          // handed out again, so this must not rewind anything.
          await raiseCompactionMark!(persistenceId, 1);
          assertEqual(await journal.highestSeq(persistenceId), 3, 'a lower mark does not rewind the head');
          assertEqual((await journal.read(persistenceId, 1)).length, 3, 'raising a mark deletes nothing');

          await raiseCompactionMark!(persistenceId, 10);
          assertEqual(await journal.highestSeq(persistenceId), 10, 'a higher mark is adopted');
          // Idempotent, so re-running an interrupted migration is free.
          await raiseCompactionMark!(persistenceId, 10);
          assertEqual(await journal.highestSeq(persistenceId), 10, 'repeating the same mark is a no-op');
          const written = await journal.append(persistenceId, [{ event: 'e11' }], 10);
          assertEqual(
            written.map((e) => e.sequenceNr),
            [11],
            'append continues from the raised mark',
          );
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'delete is idempotent and tolerates an unknown persistence id',
      async run(harness) {
        const journal = await harness.make();
        const persistenceId = harness.pid('delete-idempotent');
        try {
          await journal.delete(harness.pid('never-written-delete'), 5); // must not throw
          await journal.append(persistenceId, [{ event: 'a' }, { event: 'b' }], 0);
          await journal.delete(persistenceId, 2);
          await journal.delete(persistenceId, 2);
          assertEqual(await journal.read(persistenceId, 1), [], 'repeated delete leaves the stream empty');
          assertEqual(await journal.highestSeq(persistenceId), 2, 'repeated delete does not move the mark');
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'persistenceIds reports ids that hold events',
      async run(harness) {
        const journal = await harness.make();
        const first = harness.pid('ids-first');
        const second = harness.pid('ids-second');
        try {
          await journal.append(first, [{ event: 'a' }], 0);
          await journal.append(second, [{ event: 'a' }], 0);
          await journal.append(first, [{ event: 'b' }], 1);
          const ids = await journal.persistenceIds();
          assert(ids.includes(first), `persistenceIds includes ${first}`);
          assert(ids.includes(second), `persistenceIds includes ${second}`);
          // Distinct, not one entry per event.
          assertEqual(ids.filter((id) => id === first).length, 1, 'ids are distinct');
        } finally {
          await closeQuietly(journal);
        }
      },
    },
    {
      name: 'an append whose acknowledgement was lost is committed once, and its retry is refused as a conflict',
      async run(harness) {
        // The write lands and the caller is told it failed — a timeout after
        // the commit (#1024).  A caller that retries at the same expected
        // sequence must be refused by the conditional write, not handed a
        // second copy of the batch: that is the property every recovery and
        // every `PersistentActor` restart leans on, and only the backend can
        // provide it.
        const inner = await harness.make();
        const journalFaults = FaultInjectingJournalOptions.create()
          .withFailOn('append')
          .withFailOnce()
          .withFailurePoint('after-operation');
        const journal = new FaultInjectingJournal(inner, journalFaults);
        const persistenceId = harness.pid('lost-acknowledgement');
        try {
          await expectThrows(
            () => journal.append(persistenceId, [{ event: 'e1' }, { event: 'e2' }], 0),
            'InjectedFaultError',
            'the scripted append',
          );
          await expectThrows(
            () => journal.append(persistenceId, [{ event: 'e1' }, { event: 'e2' }], 0),
            'JournalConcurrencyError',
            'retrying the committed append at the old head',
          );
          assertEqual(await journal.highestSeq(persistenceId), 2, 'highestSeq counts the committed batch once');
          const stored = await journal.read<string>(persistenceId, 1);
          assertEqual(
            stored.map((e) => e.event),
            ['e1', 'e2'],
            'the batch is stored exactly once',
          );
          const next = await journal.append(persistenceId, [{ event: 'e3' }], 2);
          assertEqual(
            next.map((e) => e.sequenceNr),
            [3],
            'an append at the re-read head continues the stream',
          );
        } finally {
          await closeQuietly(inner);
        }
      },
    },
    {
      name: 'close is idempotent',
      async run(harness) {
        const journal = await harness.make();
        await journal.append(harness.pid('close'), [{ event: 'a' }], 0);
        // `close` is documented as best-effort and idempotent — a second call
        // (e.g. CoordinatedShutdown after an explicit close) must not throw.
        await closeQuietly(journal);
        await closeQuietly(journal);
      },
    },
    // The by-tag read side under a late commit (#957): a slow writer's event
    // stamped behind a consumer's position still has to reach it, once.
    ...lateCommitContractScenarios(),
  ];
}
