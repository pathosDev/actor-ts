/**
 * #1168, proposal 2 — the opt-in self-repair on recovery.
 *
 * `repairStream` is the offline way out of the claim-before-write window: a
 * process that died after `append` claimed its range and before the events
 * landed leaves a head no event stands behind, and the next `persist` of
 * every later incarnation fails with a `JournalConcurrencyError` against it.
 * `repairOnRecovery` runs the same repair from the recovering actor, through
 * `Journal.prepareRecovery`, and only when the head has no event behind it.
 *
 * Bound against the in-process fake; the journal half runs against a live
 * cluster in `tests/integration/brokers/cassandra/scenarios/05-stream-repair.ts`.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { ActorRef } from '../../../../src/ActorRef.js';
import { ActorSystem } from '../../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../../src/ActorSystemOptions.js';
import { LogLevel } from '../../../../src/Logger.js';
import { gracefulStop } from '../../../../src/pattern/GracefulStop.js';
import { InMemorySnapshotStore, PersistenceExtensionId, PersistentActor } from '../../../../src/persistence/index.js';
import { CassandraJournal } from '../../../../src/persistence/journals/CassandraJournal.js';
import {
  CassandraJournalOptions,
  DEFAULT_CASSANDRA_METADATA_TABLE,
} from '../../../../src/persistence/journals/CassandraJournalOptions.js';
import { RecordingLogger } from '../../../../src/testkit/RecordingLogger.js';
import { FakeCassandraClient } from './FakeCassandraClient.js';

const METADATA = `ks.${DEFAULT_CASSANDRA_METADATA_TABLE}`;

function journalOn(client: FakeCassandraClient, repairOnRecovery: boolean): CassandraJournal {
  const journalOptions = CassandraJournalOptions.create()
    .withKeyspace('ks')
    .withAutoCreateKeyspace(true)
    .withClient(client)
    .withPartitionSize(100)
    .withRepairOnRecovery(repairOnRecovery);
  return new CassandraJournal(journalOptions);
}

/** Move the head as a claim that committed before its events did would have. */
async function claimWithoutEvents(client: FakeCassandraClient, persistenceId: string, from: number, to: number): Promise<void> {
  await client.execute(
    `UPDATE ${METADATA} SET max_sequence_nr = ?, updated_at = ? WHERE persistence_id = ? IF max_sequence_nr = ?`,
    [to, Date.now(), persistenceId, from],
  );
}

describe('CassandraJournal.prepareRecovery (#1168)', () => {
  test('with repairOnRecovery on, a head with no event behind it is rewound and described', async () => {
    const client = new FakeCassandraClient();
    const journal = journalOn(client, true);
    await journal.append('order-1', [{ event: 1 }, { event: 2 }], 0);
    await claimWithoutEvents(client, 'order-1', 2, 4);

    const warning = await journal.prepareRecovery('order-1');

    expect(warning).toContain('4');
    expect(warning).toContain('rewound to 2');
    expect(await journal.highestSeq('order-1')).toBe(2);
    await journal.append('order-1', [{ event: 3 }], 2);
    expect((await journal.read('order-1', 1)).map((event) => event.sequenceNr)).toEqual([1, 2, 3]);
  });

  test('off by default: the same stream is left as it is', async () => {
    const client = new FakeCassandraClient();
    const journalOptions = CassandraJournalOptions.create().withKeyspace('ks').withAutoCreateKeyspace(true).withClient(client);
    const journal = new CassandraJournal(journalOptions);
    await journal.append('order-1', [{ event: 1 }, { event: 2 }], 0);
    await claimWithoutEvents(client, 'order-1', 2, 4);

    expect(await journal.prepareRecovery('order-1')).toBeUndefined();
    expect(await journal.highestSeq('order-1')).toBe(4);
  });

  test('a healthy stream, a new one and a fully compacted one need nothing', async () => {
    const client = new FakeCassandraClient();
    const journal = journalOn(client, true);
    await journal.append('healthy', [{ event: 1 }, { event: 2 }], 0);
    await journal.append('compacted', [{ event: 1 }, { event: 2 }], 0);
    await journal.delete('compacted', 2);

    expect(await journal.prepareRecovery('healthy')).toBeUndefined();
    expect(await journal.prepareRecovery('never-written')).toBeUndefined();
    // No event left to measure the head against, so nothing is rewound.
    expect(await journal.prepareRecovery('compacted')).toBeUndefined();
    expect(await journal.highestSeq('healthy')).toBe(2);
    expect(await journal.highestSeq('compacted')).toBe(2);
  });
});

/* ------------------------------ through an actor ------------------------------ */

type PersistCommand = { readonly kind: 'persist'; readonly value: number; readonly replyTo: ActorRef<number> };
type TallyCommand = PersistCommand;

class Tally extends PersistentActor<TallyCommand, number, number> {
  readonly persistenceId = 'tally-1';
  initialState(): number {
    return 0;
  }
  onEvent(state: number, event: number): number {
    return state + event;
  }
  async onCommand(state: number, command: TallyCommand): Promise<void> {
    await this.persist(command.value, () => {
      command.replyTo.tell(state + command.value);
    });
  }
}

const systems: ActorSystem[] = [];
afterEach(async () => {
  for (const system of systems.splice(0)) await system.terminate();
});

describe('a PersistentActor over a journal with repairOnRecovery on (#1168)', () => {
  test('recovers a stream the claim window broke, warns what was rewound, and persists again', async () => {
    const client = new FakeCassandraClient();
    const journal = journalOn(client, true);
    await journal.append('tally-1', [{ event: 5 }, { event: 7 }], 0);
    await claimWithoutEvents(client, 'tally-1', 2, 3);

    const log = new RecordingLogger(LogLevel.Debug);
    const options = ActorSystemOptions.create().withLogger(log).withLogLevel(LogLevel.Debug);
    const system = ActorSystem.create('cassandra-repair-on-recovery', options);
    systems.push(system);
    system.extension(PersistenceExtensionId).setJournal(journal);
    system.extension(PersistenceExtensionId).setSnapshotStore(new InMemorySnapshotStore());

    const ref = system.spawn(Tally, 'tally') as ActorRef<TallyCommand>;
    // Without the repair this persist fails against head 3 on every attempt.
    const total = await ref.ask<number>({ kind: 'persist', value: 1 }, 4_000);

    expect(total).toBe(13);
    expect((await journal.read('tally-1', 1)).map((event) => event.sequenceNr)).toEqual([1, 2, 3]);
    await log.expectLogged('warn', /'tally-1'.*rewound to 2/);
    expect(await gracefulStop(ref, 4_000)).toBe(true);
  }, 15_000);
});
