/**
 * `repairStream`, `repairOnRecovery` and the compaction marks behind them
 * (#1168), against a real cluster.
 *
 * `append` claims its sequence range on the metadata row with a Paxos round
 * before it writes a single event, so a process that dies in between leaves a
 * head no event stands behind.  The in-process suites bind the repair against
 * `FakeCassandraClient`; what only a server can answer is whether the
 * statements the repair issues are real CQL and real lightweight transactions:
 *
 *   - the **conditional rewind** — `UPDATE … IF max_sequence_nr = ?` — and the
 *     `[applied]` marker it is decoded through;
 *   - the **`compaction_marks` table** — its DDL, the `INSERT … IF NOT EXISTS`
 *     a stream's first append seeds it with, and the conditional raise
 *     `delete` and `raiseCompactionMark` make;
 *   - the **crash itself**, produced the way production produces it: a client
 *     that stops answering the moment the claim has committed, so the release
 *     the journal attempts is lost too.
 */
import type {
  CassandraBatchQuery,
  CassandraClientLike,
  CassandraRowResult,
} from '../../../../../src/persistence/journals/CassandraClient.js';
import { assert, assertEqual } from '../../lib/persistence-contract/Assert.js';
import type { BrokerScenario } from '../../lib/Scenario.js';
import { makeClient, makeJournal, type CassandraContext } from '../Runner.js';

type ExecuteOptions = { prepare?: boolean; consistency?: number; serialConsistency?: number };

/**
 * A real client whose process "dies" right after the claim commits: the claim
 * reaches the server, and every statement after it fails without being sent.
 */
class DiesAfterClaim implements CassandraClientLike {
  private dead = false;

  constructor(private readonly inner: CassandraClientLike) {}

  connect(): Promise<void> {
    return this.inner.connect();
  }
  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  async execute(query: string, params?: ReadonlyArray<unknown>, options?: ExecuteOptions): Promise<CassandraRowResult> {
    if (this.dead) throw new Error('process died after its claim');
    const result = await this.inner.execute(query, params, options);
    if (/^(INSERT INTO|UPDATE) \S+\.metadata .*\bIF\b/.test(query.trim().replace(/\s+/g, ' '))) this.dead = true;
    return result;
  }

  async batch(
    queries: ReadonlyArray<CassandraBatchQuery>,
    options?: { prepare?: boolean; logged?: boolean; consistency?: number },
  ): Promise<void> {
    if (this.dead) throw new Error('process died after its claim');
    await this.inner.batch(queries, options);
  }
}

/** Run one append through a client that dies once its claim has committed. */
async function crashAppend(context: CassandraContext, persistenceId: string, events: number, expectedSeq: number): Promise<void> {
  const dying = new DiesAfterClaim(await makeClient(context));
  const journal = makeJournal(context, { client: dying });
  try {
    const entries = Array.from({ length: events }, (_unused, index) => ({ event: { n: expectedSeq + index + 1 } }));
    let failed = false;
    try {
      await journal.append(persistenceId, entries, expectedSeq);
    } catch {
      failed = true;
    }
    assert(failed, 'the append whose process died after its claim did not report success');
  } finally {
    // `close` does not shut down an injected client; the inner one is ours.
    await journal.close();
    await dying.shutdown();
  }
}

export const scenario: BrokerScenario<CassandraContext> = {
  name: 'journal — a stranded head is repaired, a compacted one is not (#1168)',
  async run(context) {
    const journal = makeJournal(context);
    try {
      // 1. A crash mid-stream: three events, then a claim of 4..5 that never landed.
      const midStream = context.pid('repair:mid-stream');
      await journal.append(midStream, [{ event: { n: 1 } }, { event: { n: 2 } }, { event: { n: 3 } }], 0);
      await crashAppend(context, midStream, 2, 3);
      assertEqual(await journal.highestSeq(midStream), 5, 'the crashed claim moved the head past the events');
      const midRepair = await journal.repairStream(midStream);
      assertEqual(midRepair.head, 3, 'the head is rewound to the last event');
      assertEqual(midRepair.compactionMark, 0, 'the first append seeded the compaction mark at 0');
      await journal.append(midStream, [{ event: { n: 4 } }], 3);
      assertEqual(
        (await journal.read(midStream, 1)).map((event) => event.sequenceNr),
        [1, 2, 3, 4],
        'the repaired stream takes appends again, with no hole',
      );

      // 2. A stream whose very first append crashed: a head and no event at all.
      const firstAppend = context.pid('repair:first-append');
      await crashAppend(context, firstAppend, 2, 0);
      assertEqual(await journal.highestSeq(firstAppend), 2, 'the crashed first claim left a head');
      assertEqual((await journal.read(firstAppend, 1)).length, 0, 'and no event behind it');
      const firstRepair = await journal.repairStream(firstAppend);
      assertEqual(firstRepair.head, 0, 'the mark tells it from a compacted stream, so it is rewound to 0');
      await journal.append(firstAppend, [{ event: { n: 1 } }], 0);
      assertEqual(await journal.highestSeq(firstAppend), 1, 'the stream starts over at 1');

      // 3. A full compaction is not a hole: the head stays at the mark.
      const compacted = context.pid('repair:compacted');
      await journal.append(compacted, [{ event: { n: 1 } }, { event: { n: 2 } }], 0);
      await journal.delete(compacted, 2);
      const compactedRepair = await journal.repairStream(compacted);
      assertEqual(compactedRepair.compactionMark, 2, 'delete recorded its mark before deleting');
      assertEqual(compactedRepair.head, 2, 'a fully compacted stream keeps its head');

      // 4. A head raiseCompactionMark lifted past the last event: repairOnRecovery leaves it.
      const raised = context.pid('repair:raised');
      await journal.append(raised, [{ event: { n: 1 } }], 0);
      await journal.raiseCompactionMark(raised, 6);
      const repairing = makeJournal(context, { repairOnRecovery: true });
      try {
        assertEqual(await repairing.prepareRecovery(raised), undefined, 'a deliberate mark is not repaired');
        assertEqual(await repairing.highestSeq(raised), 6, 'the raised head stands');

        // 5. …while a stranded head is, from recovery, with a warning naming both heads.
        const recovering = context.pid('repair:on-recovery');
        await journal.append(recovering, [{ event: { n: 1 } }, { event: { n: 2 } }], 0);
        await crashAppend(context, recovering, 3, 2);
        const warning = await repairing.prepareRecovery(recovering);
        assert(warning !== undefined && warning.includes('rewound to 2'), `the repair is described: ${warning}`);
        assertEqual(await repairing.highestSeq(recovering), 2, 'recovery rewound the stranded head');
      } finally {
        await repairing.close();
      }
    } finally {
      await journal.close();
    }
  },
};
