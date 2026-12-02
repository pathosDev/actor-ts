/**
 * #961 — every append batch stays inside one partition, event rows first.
 * #1168 — `repairStream` is the way out of the claim-before-write window.
 *
 * `append` used to push an event's tag-index rows into the events batch, so an
 * event with two tags made one unlogged batch over three partitions in two
 * tables, which Cassandra may apply in part: an event without its tag rows (a
 * projection blind to it) or tag rows without their event (a projection
 * delivering something the stream does not have).  And a process that died
 * after `append` claimed its range but before the events landed left a head no
 * event stood behind, which recovery refuses forever with nothing in-tree to
 * move it back.
 *
 * Bound against the in-process fake: no Cassandra was available when this
 * was written, and the live suite under `tests/integration/brokers/cassandra/`
 * does not cover either path yet.
 */
import { describe, expect, test } from 'bun:test';
import { CassandraJournal } from '../../../../src/persistence/journals/CassandraJournal.js';
import { CassandraJournalOptions } from '../../../../src/persistence/journals/CassandraJournalOptions.js';
import {
  DEFAULT_CASSANDRA_METADATA_TABLE,
} from '../../../../src/persistence/journals/CassandraJournalOptions.js';
import { DEFAULT_CASSANDRA_TAG_INDEX_TABLE, type CassandraBatchQuery } from '../../../../src/persistence/journals/CassandraClient.js';
import { DEFAULT_EVENTS_TABLE } from '../../../../src/persistence/Constants.js';
import { FakeCassandraClient } from './FakeCassandraClient.js';

const EVENTS = `ks.${DEFAULT_EVENTS_TABLE}`;
const TAGS = `ks.${DEFAULT_CASSANDRA_TAG_INDEX_TABLE}`;
const METADATA = `ks.${DEFAULT_CASSANDRA_METADATA_TABLE}`;

/** A fake that keeps every batch it was handed, as the statements in it. */
class BatchRecordingClient extends FakeCassandraClient {
  readonly batches: CassandraBatchQuery[][] = [];
  failBatchesInto: string | null = null;

  override async batch(queries: ReadonlyArray<CassandraBatchQuery>, options?: { prepare?: boolean; logged?: boolean; consistency?: number }): Promise<void> {
    this.batches.push([...queries]);
    if (this.failBatchesInto !== null && queries.some((query) => tableOf(query) === this.failBatchesInto)) {
      throw new Error('write timeout');
    }
    await super.batch(queries, options);
  }
}

const tableOf = (statement: CassandraBatchQuery): string => /INTO ([\w.]+)/.exec(statement.query)![1]!;

/** The partition key a statement writes: `(persistence_id, partition_nr)` for events, `(tag)` for the index. */
const partitionOf = (statement: CassandraBatchQuery): string => {
  const params = statement.params ?? [];
  return tableOf(statement) === EVENTS ? `${tableOf(statement)}:${params[0]}:${params[1]}` : `${tableOf(statement)}:${params[0]}`;
};

function journalOn(client: FakeCassandraClient, partitionSize = 100): CassandraJournal {
  const journalOptions = CassandraJournalOptions.create()
    .withKeyspace('ks')
    .withAutoCreateKeyspace(true)
    .withClient(client)
    .withPartitionSize(partitionSize)
    .withUseTagIndex(true);
  return new CassandraJournal(journalOptions);
}

/** Move the head as a claim that committed before its events did would have. */
async function claimWithoutEvents(client: FakeCassandraClient, persistenceId: string, from: number, to: number): Promise<void> {
  await client.execute(
    `UPDATE ${METADATA} SET max_sequence_nr = ?, updated_at = ? WHERE persistence_id = ? IF max_sequence_nr = ?`,
    [to, Date.now(), persistenceId, from],
  );
}

describe('CassandraJournal.append batches stay inside one partition (#961)', () => {
  test('an event with two tags is three batches, the event row first', async () => {
    const client = new BatchRecordingClient();
    const journal = journalOn(client);
    await journal.append('order-1', [{ event: { n: 1 }, tags: ['a', 'b'] }], 0);

    expect(client.batches.map((batch) => batch.map(partitionOf))).toEqual([
      [`${EVENTS}:order-1:0`],
      [`${TAGS}:a`],
      [`${TAGS}:b`],
    ]);
  });

  test('every batch of a multi-event append names one partition, and no tag batch precedes an event batch', async () => {
    const client = new BatchRecordingClient();
    const journal = journalOn(client, 2);
    const tags = ['a', 'b'];
    await journal.append('order-1', [{ event: 1, tags }, { event: 2, tags }, { event: 3, tags }], 0);

    for (const batch of client.batches) expect(new Set(batch.map(partitionOf)).size).toBe(1);
    const kinds = client.batches.map((batch) => tableOf(batch[0]!));
    expect(kinds).toEqual([EVENTS, EVENTS, TAGS, TAGS]);
    // Two event partitions of size two, and each tag partition holds all three of its rows.
    expect(client.batches.map((batch) => batch.length)).toEqual([2, 1, 3, 3]);
  });

  test('a failed event batch sends no tag batch, so no tag row names an event that did not land', async () => {
    const client = new BatchRecordingClient();
    client.failBatchesInto = EVENTS;
    const journal = journalOn(client);
    await expect(journal.append('order-1', [{ event: 1, tags: ['a'] }], 0)).rejects.toThrow(/batch failed/);
    // The events batch failed first, so no tag batch was even sent.
    expect(client.countRows(TAGS)).toBe(0);
    expect(client.batches.every((batch) => tableOf(batch[0]!) === EVENTS)).toBe(true);
  });
});

describe('CassandraJournal.repairStream (#1168)', () => {
  test('a head claimed past the last event is rewound to it, and the stream takes appends again', async () => {
    const client = new FakeCassandraClient();
    const journal = journalOn(client);
    await journal.append('order-1', [{ event: 1 }, { event: 2 }, { event: 3 }], 0);
    await claimWithoutEvents(client, 'order-1', 3, 5);
    expect(await journal.highestSeq('order-1')).toBe(5);

    const repair = await journal.repairStream('order-1');

    expect(repair).toEqual({ persistenceId: 'order-1', previousHead: 5, head: 3, removedEvents: 0, tagRowsWritten: 0 });
    expect(await journal.highestSeq('order-1')).toBe(3);
    await journal.append('order-1', [{ event: 4 }], 3);
    expect((await journal.read('order-1', 1)).map((event) => event.sequenceNr)).toEqual([1, 2, 3, 4]);
  });

  test('an event stranded after a hole is removed with its tag rows, so a projection never delivers it', async () => {
    const client = new FakeCassandraClient();
    const journal = journalOn(client);
    await journal.append('order-1', [{ event: 1, tags: ['a'] }, { event: 2, tags: ['a'] }], 0);
    await claimWithoutEvents(client, 'order-1', 2, 4);
    // The claimed batch landed in part: 4 arrived, 3 did not.
    await client.execute(
      `INSERT INTO ${EVENTS} (persistence_id, partition_nr, sequence_nr, timestamp, payload, tags) VALUES (?, ?, ?, ?, ?, ?)`,
      ['order-1', 0, 4, 1_000, '{"v":1,"tree":4}', ['a']],
    );
    await client.execute(
      `INSERT INTO ${TAGS} (tag, timestamp, persistence_id, sequence_nr, payload, tags) VALUES (?, ?, ?, ?, ?, ?)`,
      ['a', 1_000, 'order-1', 4, '{"v":1,"tree":4}', ['a']],
    );

    const repair = await journal.repairStream('order-1');

    expect(repair.head).toBe(2);
    expect(repair.removedEvents).toBe(1);
    expect(client.countRows(EVENTS)).toBe(2);
    expect(client.countRows(TAGS)).toBe(2);
  });

  test('tag rows an append never wrote are rewritten for the events kept', async () => {
    const client = new FakeCassandraClient();
    const journal = journalOn(client);
    await journal.append('order-1', [{ event: 1, tags: ['a', 'b'] }, { event: 2, tags: ['a'] }], 0);
    // As if the process died after the event batch and before the tag batches.
    for (const [tag, seq] of [['a', 1], ['b', 1], ['a', 2]] as const) {
      const [row] = (await client.execute(`SELECT timestamp FROM ${EVENTS} WHERE persistence_id = ? AND partition_nr = ? AND sequence_nr = ?`, ['order-1', 0, seq])).rows as Array<{ timestamp: number }>;
      await client.execute(`DELETE FROM ${TAGS} WHERE tag = ? AND timestamp = ? AND persistence_id = ? AND sequence_nr = ?`, [tag, Number(row!.timestamp), 'order-1', seq]);
    }
    expect(client.countRows(TAGS)).toBe(0);

    const repair = await journal.repairStream('order-1');

    expect(repair).toEqual({ persistenceId: 'order-1', previousHead: 2, head: 2, removedEvents: 0, tagRowsWritten: 3 });
    expect(client.countRows(TAGS)).toBe(3);
  });

  test('a stream whose events were all deleted is left alone', async () => {
    const client = new FakeCassandraClient();
    const journal = journalOn(client);
    await journal.append('order-1', [{ event: 1 }, { event: 2 }], 0);
    await journal.delete('order-1', 2);

    const repair = await journal.repairStream('order-1');

    expect(repair).toEqual({ persistenceId: 'order-1', previousHead: 2, head: 2, removedEvents: 0, tagRowsWritten: 0 });
    expect(await journal.highestSeq('order-1')).toBe(2);
  });
});
