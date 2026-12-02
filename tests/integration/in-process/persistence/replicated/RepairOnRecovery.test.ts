/**
 * #1168 — a `ReplicatedEventSourcedActor` recovery runs the journal's repair
 * hook, as `PersistentActor`'s does.
 *
 * `CassandraJournal` claims an append's sequence range before the events land,
 * so a process that dies in between leaves a head no event stands behind.  A
 * `PersistentActor` then fails every `persist` against it; a replica fails
 * worse.  `_appendOne` reads the head and appends above it, so the next event
 * lands *past* the stranded range and the stream carries a hole from then on.
 * `repairOnRecovery` exists to rewind such a head before anything is read or
 * written, and it only does that through `Journal.prepareRecovery` — which the
 * replicated recovery did not call.
 *
 * Bound against the in-process fake; the journal half runs against a live
 * cluster in `tests/integration/brokers/cassandra/scenarios/05-stream-repair.ts`.
 */
import { describe, expect, test } from 'bun:test';
import type { ActorRef } from '../../../../../src/ActorRef.js';
import { ActorSystem } from '../../../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../../../src/ActorSystemOptions.js';
import { Cluster } from '../../../../../src/cluster/Cluster.js';
import { ClusterOptions } from '../../../../../src/cluster/ClusterOptions.js';
import { NodeAddress } from '../../../../../src/cluster/NodeAddress.js';
import { InMemoryTransport } from '../../../../../src/cluster/Transport.js';
import { LogLevel } from '../../../../../src/Logger.js';
import { gracefulStop } from '../../../../../src/pattern/GracefulStop.js';
import { CassandraJournal } from '../../../../../src/persistence/journals/CassandraJournal.js';
import {
  CassandraJournalOptions,
  DEFAULT_CASSANDRA_METADATA_TABLE,
} from '../../../../../src/persistence/journals/CassandraJournalOptions.js';
import { PersistenceExtensionId } from '../../../../../src/persistence/PersistenceExtension.js';
import {
  ReplicatedEventSourcedActor,
  type ReplicatedEventEnvelope,
} from '../../../../../src/persistence/ReplicatedEventSourcedActor.js';
import { InMemorySnapshotStore } from '../../../../../src/persistence/snapshot-stores/InMemorySnapshotStore.js';
import { RecordingLogger } from '../../../../../src/testkit/RecordingLogger.js';
import { assertCompletesWithin } from '../../../../util/AsyncAssertions.js';
import { awaitCondition } from '../../../../util/AwaitCondition.js';
import { FakeCassandraClient } from '../FakeCassandraClient.js';

type AddCommand = { readonly kind: 'add'; readonly amount: number };
type Command = AddCommand;

type AddedEvent = { readonly kind: 'added'; readonly amount: number };
type Event = AddedEvent;

type State = { readonly value: number };

const WAIT = { timeoutMs: 3_000, intervalMs: 5 } as const;

/** Bounds a teardown step, so a wedged actor fails the test rather than the runner. */
const TEARDOWN_BUDGET_MS = 2_000;

const METADATA = `ks.${DEFAULT_CASSANDRA_METADATA_TABLE}`;

type Observations = {
  readonly persisted: number[];
  readonly recovered: State[];
};

class Counter extends ReplicatedEventSourcedActor<Command, Event, State> {
  readonly persistenceId = 'repair-replicated';

  constructor(private readonly observations: Observations) {
    super();
  }

  initialState(): State {
    return { value: 0 };
  }

  onEvent(state: State, event: Event): State {
    return { value: state.value + event.amount };
  }

  override onRecoveryComplete(state: State): void {
    this.observations.recovered.push(state);
  }

  async onCommand(_state: State, command: Command): Promise<void> {
    await this.persist({ kind: 'added', amount: command.amount });
    this.observations.persisted.push(command.amount);
  }
}

/** Move the head as a claim that committed before its events did would have. */
async function claimWithoutEvents(client: FakeCassandraClient, persistenceId: string, from: number, to: number): Promise<void> {
  await client.execute(
    `UPDATE ${METADATA} SET max_sequence_nr = ?, updated_at = ? WHERE persistence_id = ? IF max_sequence_nr = ?`,
    [to, Date.now(), persistenceId, from],
  );
}

async function spawnRecovered(
  system: ActorSystem,
  observations: Observations,
  actorName: string,
): Promise<ActorRef<Command | ReplicatedEventEnvelope<Event>>> {
  const before = observations.recovered.length;
  const ref = system.spawn(() => new Counter(observations), actorName);
  await awaitCondition(() => observations.recovered.length === before + 1, { ...WAIT, label: `${actorName} recovered` });
  return ref;
}

async function persistAll(
  ref: ActorRef<Command | ReplicatedEventEnvelope<Event>>,
  observations: Observations,
  amounts: ReadonlyArray<number>,
): Promise<void> {
  for (const amount of amounts) ref.tell({ kind: 'add', amount });
  const last = amounts[amounts.length - 1]!;
  await awaitCondition(() => observations.persisted.includes(last), { ...WAIT, label: `add(${last}) was persisted` });
}

describe('ReplicatedEventSourcedActor over a journal with repairOnRecovery on (#1168)', () => {
  test('recovery rewinds a head the claim window stranded, warns, and the next event closes up behind it', async () => {
    const client = new FakeCassandraClient();
    const journalOptions = CassandraJournalOptions.create()
      .withKeyspace('ks')
      .withAutoCreateKeyspace(true)
      .withClient(client)
      .withPartitionSize(100)
      .withRepairOnRecovery(true);
    const journal = new CassandraJournal(journalOptions);
    const log = new RecordingLogger(LogLevel.Debug);
    const systemOptions = ActorSystemOptions.create().withLogger(log).withLogLevel(LogLevel.Debug);
    const system = ActorSystem.create('replicated-repair-on-recovery', systemOptions);
    system.extension(PersistenceExtensionId).configure({ journal, snapshotStore: new InMemorySnapshotStore() });
    const clusterOptions = ClusterOptions.create()
      .withHost('h')
      .withPort(83_401)
      .withTransport(new InMemoryTransport(new NodeAddress('replicated-repair-on-recovery', 'h', 83_401)))
      .withGossipIntervalMs(30);
    const cluster = await Cluster.join(system, clusterOptions);
    try {
      const observations: Observations = { persisted: [], recovered: [] };
      const first = await spawnRecovered(system, observations, 'first');
      await persistAll(first, observations, [1, 2]);
      expect(await gracefulStop(first, TEARDOWN_BUDGET_MS)).toBe(true);

      // The crash: a claim of 3..4 committed, its events never landed.
      await claimWithoutEvents(client, 'repair-replicated', 2, 4);

      const second = await spawnRecovered(system, observations, 'second');
      expect(observations.recovered[1]).toEqual({ value: 3 });
      await persistAll(second, observations, [3]);

      const stream = await journal.read<ReplicatedEventEnvelope<Event>>('repair-replicated', 1);
      expect(stream.map((e) => e.sequenceNr)).toEqual([1, 2, 3]);
      expect(stream.map((e) => e.event.event.amount)).toEqual([1, 2, 3]);
      await log.expectLogged('warn', /'repair-replicated'.*rewound to 2/);
      expect(await gracefulStop(second, TEARDOWN_BUDGET_MS)).toBe(true);
    } finally {
      await assertCompletesWithin(cluster.leave(), TEARDOWN_BUDGET_MS, 'cluster.leave() settled');
      await assertCompletesWithin(system.terminate(), TEARDOWN_BUDGET_MS, 'system.terminate() settled');
    }
  }, 15_000);
});
