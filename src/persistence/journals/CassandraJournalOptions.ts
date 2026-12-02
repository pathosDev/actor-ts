import { StoreSerializerOptionsBuilder, type StoreSerializerOptionsBase } from '../storage/StoreSerializerOptions.js';
import { OptionsValidator } from '../../util/OptionsValidator.js';
import type { CassandraClientLike, CassandraConnection } from './CassandraClient.js';

/**
 * The journal-specific halves of the Cassandra schema, and the two tuning
 * values that shape it, when nothing named one.
 *
 * Here rather than in `src/persistence/Constants.ts` because each is the
 * built-in default of a {@link CassandraJournalOptionsType} field and
 * `CassandraJournal` is the only file that reads it — the co-location rule's
 * first case.  The two names the journal shares with everything else stay in
 * `Constants.ts` where they already were (`DEFAULT_EVENTS_TABLE`, and
 * `DEFAULT_CASSANDRA_TAG_INDEX_TABLE` in `CassandraClient.ts`, which has a
 * second read site in `tagIndexDdl`).
 *
 * Named at all because `reference.conf` publishes all four (#872), and a
 * published default with no constant behind it is a value written down twice
 * with nothing comparing the copies.
 */
export const DEFAULT_CASSANDRA_METADATA_TABLE = 'metadata';
export const DEFAULT_CASSANDRA_ALL_IDS_TABLE = 'all_persistence_ids';
export const DEFAULT_CASSANDRA_COMPACTION_MARKS_TABLE = 'compaction_marks';

/**
 * Rows per Cassandra partition before the journal rolls over to a new one.
 * Bounds a partition for a long-lived stream, which is the size Cassandra
 * itself is sensitive to — big enough that a normal entity never rolls over,
 * small enough that a hot stream's partitions stay readable.
 */
export const DEFAULT_CASSANDRA_PARTITION_SIZE = 500_000;

/**
 * Whether an append claims its sequence range with a lightweight transaction
 * (#475).  On, because off is a silent lost write: a Cassandra `INSERT` is an
 * upsert, so two writers that both read head `N` both pass the `expectedSeq`
 * check, both write at `N+1`, and both are told they succeeded.  The Paxos
 * round-trip is what gives Cassandra the `JournalConcurrencyError` contract
 * every other backend gets from a primary key.
 */
export const DEFAULT_CASSANDRA_LIGHTWEIGHT_TRANSACTIONS = true;

/**
 * Whether recovery repairs a stream whose head has no event behind it (#1168).
 * Off, because a stream whose events were deleted, or whose head
 * `raiseCompactionMark` raised, before the journal recorded those marks in
 * its `compaction_marks` table carries no record of it — and the repair
 * cannot tell such a head from the claim-before-write crash it exists for.
 */
export const DEFAULT_CASSANDRA_REPAIR_ON_RECOVERY = false;

export interface CassandraJournalOptionsType extends CassandraConnection, StoreSerializerOptionsBase {
  /** Table name for events.  Default: `events`. */
  readonly eventsTable?: string;
  /** Table tracking the highest sequence number per pid.  Default: `metadata`. */
  readonly metadataTable?: string;
  /** Lookup table for `persistenceIds()`.  Default: `all_persistence_ids`. */
  readonly allIdsTable?: string;
  /** Tag-index side table populated when `useTagIndex` is set.  Default: `events_by_tag`. */
  readonly tagIndexTable?: string;
  /**
   * Table recording, per pid, the sequence number through which events were
   * deleted or marked compacted on purpose — what lets `repairStream` tell a
   * compacted stream from a crashed claim.  Default: `compaction_marks`.
   */
  readonly compactionMarksTable?: string;
  /**
   * Rows per partition before rolling over to a new one.  Keeps Cassandra
   * partitions bounded.  Default: 500_000 — a good balance between write
   * amplification and read-scan cost for long-lived streams.
   */
  readonly partitionSize?: number;
  /** Auto-create the events/metadata/all-ids tables on first connect. */
  readonly autoCreateTables?: boolean;
  /**
   * Opt in to maintaining an `events_by_tag` side table for indexed
   * `eventsByTag` queries (#44).  When set, every `append` writes one
   * extra row per `(event, tag)` pair to the side table inside the same
   * batch as the primary `events` insert; `CassandraQuery.currentEventsBy
   * Tag` then walks a single tag-partition instead of scanning the
   * whole journal client-side.
   *
   * Off by default to keep existing schemas compatible — operators
   * opting in must run the side-table DDL on their cluster (the journal
   * issues `CREATE TABLE IF NOT EXISTS` when `autoCreateTables` is also
   * true; otherwise the DDL in {@link CassandraClient.tagIndexDdl} can
   * be applied manually).
   *
   * **Caveat:** `delete(toSeq)` does NOT propagate to the side table —
   * deleting from `events_by_tag` would require either a secondary
   * index on `persistence_id` or pre-reading the event's tags (extra
   * round-trips on the hot path).  Operators with delete-heavy
   * workloads should rely on Cassandra TTLs or accept stale tag
   * entries (queries dedupe via the primary key, so they're harmless
   * — just storage overhead).
   */
  readonly useTagIndex?: boolean;
  /**
   * Serialize concurrent appends with a Cassandra **lightweight
   * transaction** (Paxos) that claims the sequence range on the `metadata`
   * row before any event is written (#475).  Default: `true`.
   *
   * Without it the append path is a plain read-modify-write: two writers
   * that both read head `N` both pass the `expectedSeq` check and both
   * `INSERT` at `sequence_nr = N+1`.  A Cassandra `INSERT` is an upsert, so
   * the later write silently overwrites the earlier one and *both* callers
   * are told their event was persisted.  The relational backends can't lose
   * that race — their primary key rejects the loser — so the LWT is what
   * gives Cassandra the same `JournalConcurrencyError` contract.
   *
   * The cost is **one Paxos round-trip per `append`**, not per event: the
   * claim is a single conditional statement on the metadata row, while the
   * events themselves still go out in the same unlogged per-partition
   * batch.  Turn it off only if you genuinely guarantee a single writer per
   * persistence id and want that round-trip back — a losing concurrent
   * append then loses its event with no error.
   */
  readonly lightweightTransactions?: boolean;
  /**
   * Serial consistency for the LWT claim's Paxos phase.  Ignored when
   * `lightweightTransactions` is off.  Pass the numeric value from
   * `cassandra-driver`'s `types.consistencies` — `localSerial` (9) or
   * `serial` (8).
   *
   * Left unset the driver picks cluster-wide `SERIAL`, which needs a quorum
   * of replicas across **every** datacenter — so on a multi-DC keyspace each
   * append pays a cross-DC round-trip, quietly undoing the local-DC-only
   * write path that `consistency: LOCAL_QUORUM` buys.  Set `localSerial` (9)
   * to keep Paxos inside the local DC, at the cost of losing linearizability
   * against writers in another DC (fine when a pid is only ever written from
   * one DC — the usual sharding layout).
   */
  readonly serialConsistency?: number;
  /**
   * Repair a stream on recovery when its head has no event behind it — the
   * state `append`'s claim-before-write order leaves when the process dies
   * after the claim and before the events (#1168).  Default: `false`.
   *
   * Every later incarnation of that entity otherwise fails its next `persist`
   * against the stranded head, forever.  With this on, the recovering actor
   * has the journal run {@link CassandraJournal.repairStream} first: the head
   * is rewound to the last event it can account for, events stranded above it
   * are deleted, and the actor logs a warning naming both heads.  The batch
   * the crash cut off is lost — what every other backend guarantees for a
   * failed append.
   *
   * Checked with one read of the head's own event row, so a healthy stream
   * costs one query per recovery.  Off by default because a stream compacted
   * before its journal recorded compaction marks (see `compactionMarksTable`)
   * carries no record of it, and a head `raiseCompactionMark` raised past the
   * last event on purpose then looks exactly like the crash and would be
   * rewound too.  Streams written since are told apart.
   */
  readonly repairOnRecovery?: boolean;
  /**
   * Inject a pre-built client instead of letting the journal instantiate
   * `cassandra-driver` itself — useful for tests and when the host already
   * owns the client lifecycle.
   */
  readonly client?: CassandraClientLike;
}

/**
 * Fluent builder for {@link CassandraJournalOptionsType}:
 *
 *     new CassandraJournal(
 *       CassandraJournalOptions.create()
 *         .withContactPoints(['10.0.0.1'])
 *         .withKeyspace('app')
 *         .withUseTagIndex(true),
 *     )
 *
 * Carries `withX` methods for the shared {@link CassandraConnection}
 * fields too — the connection mixin is not built on its own; each
 * concrete store exposes its connection surface directly.
 */
export class CassandraJournalOptionsBuilder extends StoreSerializerOptionsBuilder<CassandraJournalOptionsType> {
  /** Start a fresh builder.  Equivalent to `new CassandraJournalOptionsBuilder()`. */
  static create(): CassandraJournalOptionsBuilder {
    return new CassandraJournalOptionsBuilder();
  }

  /* --- shared CassandraConnection fields --- */

  /** Node(s) to seed the cluster topology from. */
  withContactPoints(contactPoints: ReadonlyArray<string>): this {
    return this.set('contactPoints', contactPoints);
  }

  /** Local DC — required for DCAwareRoundRobinPolicy.  Defaults to `datacenter1`. */
  withLocalDataCenter(localDataCenter: string): this {
    return this.set('localDataCenter', localDataCenter);
  }

  /**
   * Keyspace that qualifies every statement (`keyspace.table`); the client is
   * never bound to it with `USE`.  Must already exist, or pass
   * `withAutoCreateKeyspace(true)`.
   */
  withKeyspace(keyspace: string): this {
    return this.set('keyspace', keyspace);
  }

  /** Username/password for PLAIN auth. */
  withCredentials(username: string, password: string): this {
    return this.set('credentials', { username, password });
  }

  /** Port — defaults to 9042. */
  withPort(port: number): this {
    return this.set('port', port);
  }

  /** If true, create the keyspace on startup (simple strategy, rf=1). */
  withAutoCreateKeyspace(autoCreateKeyspace = true): this {
    return this.set('autoCreateKeyspace', autoCreateKeyspace);
  }

  /** Replication options used by autoCreateKeyspace.  Ignored otherwise. */
  withReplication(replication: NonNullable<CassandraJournalOptionsType['replication']>): this {
    return this.set('replication', replication);
  }

  /**
   * CQL consistency level for all reads and writes.  Unset leaves the level to
   * the driver rather than defaulting to one here; `LOCAL_QUORUM` is 6.
   */
  withConsistency(consistency: number): this {
    return this.set('consistency', consistency);
  }

  /* --- journal-specific fields --- */

  /** Table name for events.  Default: `events`. */
  withEventsTable(eventsTable: string): this {
    return this.set('eventsTable', eventsTable);
  }

  /** Table tracking the highest sequence number per pid.  Default: `metadata`. */
  withMetadataTable(metadataTable: string): this {
    return this.set('metadataTable', metadataTable);
  }

  /** Lookup table for `persistenceIds()`.  Default: `all_persistence_ids`. */
  withAllIdsTable(allIdsTable: string): this {
    return this.set('allIdsTable', allIdsTable);
  }

  /** Tag-index side table populated when `useTagIndex` is set.  Default: `events_by_tag`. */
  withTagIndexTable(tagIndexTable: string): this {
    return this.set('tagIndexTable', tagIndexTable);
  }

  /** Table recording each pid's deliberate compaction mark.  Default: `compaction_marks`. */
  withCompactionMarksTable(compactionMarksTable: string): this {
    return this.set('compactionMarksTable', compactionMarksTable);
  }

  /** Rows per partition before rolling over to a new one.  Default: 500_000. */
  withPartitionSize(partitionSize: number): this {
    return this.set('partitionSize', partitionSize);
  }

  /** Auto-create the events/metadata/all-ids tables on first connect. */
  withAutoCreateTables(autoCreateTables = true): this {
    return this.set('autoCreateTables', autoCreateTables);
  }

  /** Opt in to maintaining an `events_by_tag` side table for indexed `eventsByTag` queries (#44). */
  withUseTagIndex(useTagIndex = true): this {
    return this.set('useTagIndex', useTagIndex);
  }

  /** Serialize concurrent appends with a lightweight transaction on the metadata row (#475).  Default: `true`. */
  withLightweightTransactions(lightweightTransactions = true): this {
    return this.set('lightweightTransactions', lightweightTransactions);
  }

  /** Serial consistency for the LWT claim — `localSerial` (9) keeps Paxos inside the local DC. */
  withSerialConsistency(serialConsistency: number): this {
    return this.set('serialConsistency', serialConsistency);
  }

  /** Repair a stream on recovery when its head has no event behind it (#1168).  Default: `false`. */
  withRepairOnRecovery(repairOnRecovery = true): this {
    return this.set('repairOnRecovery', repairOnRecovery);
  }

  /** Inject a pre-built client instead of letting the journal instantiate `cassandra-driver` itself. */
  withClient(client: CassandraClientLike): this {
    return this.set('client', client);
  }
}

/** Validates resolved {@link CassandraJournalOptionsType} settings. */
export class CassandraJournalOptionsValidator extends OptionsValidator<CassandraJournalOptionsType> {
  constructor() {
    super('CassandraJournalOptions');
  }
  protected rules(_s: Partial<CassandraJournalOptionsType>): void {
    this.port('port'); // real Cassandra CQL port (default 9042)
    this.positiveInt('partitionSize');
  }
}

/**
 * Accepted input for any Cassandra-journal constructor: the fluent
 * {@link CassandraJournalOptionsBuilder} OR a plain {@link CassandraJournalOptionsType} object.
 */
export type CassandraJournalOptions = CassandraJournalOptionsBuilder | Partial<CassandraJournalOptionsType>;
/** Value alias so `CassandraJournalOptions.create()` / `new CassandraJournalOptions()` resolve to the builder. */
export const CassandraJournalOptions = CassandraJournalOptionsBuilder;
