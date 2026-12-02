import type { Journal } from '../Journal.js';
import { JournalConcurrencyError, type JournalEntry, type PersistentEvent } from '../JournalTypes.js';
import { decodePayload, encodePayload } from '../storage/PayloadCodec.js';
import { assertSafeIdentifier } from '../storage/SqlIdentifier.js';
import { assertValidPersistenceId } from '../storage/PersistenceIdValidator.js';
import { assertValidEntryTags } from '../storage/TagValidator.js';
import type { SerializerSource } from '../../serialization/Serializer.js';
import { DEFAULT_EVENTS_TABLE } from '../Constants.js';
import { expandPlaceholders, type JournalTableNames, type SqlDialect } from './SqlDialect.js';
import { RelationalStore, type RelationalStoreConfig } from './RelationalStore.js';
import type { SqlExecutor, SqlPool } from './SqlPool.js';

type EventRow = {
  persistence_id: string;
  sequence_nr: string | number | bigint;
  payload: string;
  tags: string | null;
  timestamp: string | number | bigint;
};

export interface RelationalJournalConfig extends RelationalStoreConfig {
  /** Events table.  Default `'events'`. */
  readonly eventsTable?: string;
  /** Tags join table.  Default `` `${eventsTable}_tags` ``. */
  readonly tagsTable?: string;
}

/**
 * Everything an indexed tag query needs from the journal it reads — handed out
 * by {@link RelationalJournal.openForQuery}.
 *
 * It is four things rather than one because that is how many access barriers
 * sit between a query object and the tags table: the pool is behind
 * `LazyStore.ensureOpen` (protected), `tables` is private to `RelationalJournal`,
 * and `dialect` and `serializer` are protected on `RelationalStore`.  Bundling
 * them keeps the widening to a single method instead of four loosened members.
 */
export type RelationalQueryAccess = {
  readonly pool: SqlPool;
  readonly tables: JournalTableNames;
  readonly dialect: SqlDialect;
  readonly serializer?: SerializerSource;
};

/**
 * Journal over any SQL database, parameterized by `SqlDialect`.
 *
 * Three tables: events keyed on `(persistence_id, sequence_nr)`, a tags join
 * table for indexed tag queries, and a metadata table holding the compaction
 * high-water mark.
 *
 * **Optimistic concurrency** is enforced twice over, deliberately.  `append`
 * reads the head and inserts inside one transaction, which handles the
 * ordinary case; a writer that slips between the read and the insert trips the
 * primary key, and that duplicate-key error is translated back into a
 * `JournalConcurrencyError`.  The backstop is what makes the contract correct
 * rather than merely likely — and it is why a dialect whose transport cannot
 * offer real transaction isolation (an HTTP-fronted SQLite such as libSQL or
 * Cloudflare D1) can still implement the journal safely.
 *
 * **The high-water mark never rewinds.**  After a full compaction the events
 * table reports `MAX(sequence_nr) = 0`, but `deleted_to` still holds the
 * highest sequence number ever written, so a recovered actor appending at its
 * pre-compaction head is accepted instead of being rejected as stale.
 *
 * No in-process event bus: a relational store spans processes, so `events` is
 * left undefined and the query layer falls back to polling.
 */
export class RelationalJournal extends RelationalStore implements Journal {
  /**
   * The append runs inside `pool.withTransaction` (#959).  A subclass whose
   * transport has no real transaction behind that call overrides this — D1.
   */
  readonly atomicBatchAppend: boolean = true;
  private readonly tables: JournalTableNames;
  private readonly statements: {
    readonly head: string;
    readonly deletedTo: string;
    readonly insertEvent: string;
    readonly insertTag: string;
    readonly readFrom: string;
    readonly readRange: string;
    readonly deleteTags: string;
    readonly deleteEvents: string;
    readonly upsertDeletedTo: string;
    readonly persistenceIds: string;
  };

  constructor(config: RelationalJournalConfig) {
    super(config);
    const events = assertSafeIdentifier(config.eventsTable ?? DEFAULT_EVENTS_TABLE, 'events table');
    const tags = assertSafeIdentifier(config.tagsTable ?? `${events}_tags`, 'tags table');
    const meta = assertSafeIdentifier(`${events}_meta`, 'meta table');
    this.tables = { events, tags, meta };

    // Expanded once here rather than per call: table names are fixed at
    // construction, so the hot path does no string work.
    const expand = (sql: string): string => expandPlaceholders(sql, config.dialect);
    this.statements = {
      head: expand(`SELECT COALESCE(MAX(sequence_nr), 0) AS hi FROM ${events} WHERE persistence_id = ?`),
      deletedTo: expand(`SELECT COALESCE(deleted_to, 0) AS d FROM ${meta} WHERE persistence_id = ?`),
      insertEvent: expand(`INSERT INTO ${events}(persistence_id, sequence_nr, payload, tags, timestamp) VALUES (?, ?, ?, ?, ?)`),
      insertTag: config.dialect.insertTagSql(tags),
      readFrom: expand(
        `SELECT persistence_id, sequence_nr, payload, tags, timestamp FROM ${events} WHERE persistence_id = ? AND sequence_nr >= ? ORDER BY sequence_nr ASC`,
      ),
      readRange: expand(
        `SELECT persistence_id, sequence_nr, payload, tags, timestamp FROM ${events} WHERE persistence_id = ? AND sequence_nr >= ? AND sequence_nr <= ? ORDER BY sequence_nr ASC`,
      ),
      deleteTags: expand(`DELETE FROM ${tags} WHERE persistence_id = ? AND sequence_nr <= ?`),
      deleteEvents: expand(`DELETE FROM ${events} WHERE persistence_id = ? AND sequence_nr <= ?`),
      upsertDeletedTo: config.dialect.upsertDeletedToSql(meta),
      persistenceIds: `SELECT DISTINCT persistence_id FROM ${events}`,
    };
  }

  protected ddl(): string[] {
    return this.dialect.journalDdl(this.tables);
  }

  /**
   * All three, not just `events`: a `tagsTable` pointed at a new table beside
   * a legacy `events` is exactly the mixed state the collation probe exists to
   * name, and the meta table's `persistence_id` keys the compaction mark.
   */
  protected ownedTables(): ReadonlyArray<string> {
    return [this.tables.events, this.tables.tags, this.tables.meta];
  }

  async append<E>(
    persistenceId: string,
    entries: ReadonlyArray<JournalEntry<E>>,
    expectedSeq: number,
  ): Promise<PersistentEvent<E>[]> {
    if (entries.length === 0) return [];
    assertValidPersistenceId(persistenceId, 'RelationalJournal.append');
    assertValidEntryTags(entries);
    const pool = await this.ensureOpen();
    const now = Date.now();
    try {
      return await pool.withTransaction(async (transaction) => {
        const actualSeq = await this.readHead(transaction, persistenceId);
        if (actualSeq !== expectedSeq) {
          throw new JournalConcurrencyError(persistenceId, expectedSeq, actualSeq);
        }
        const written: PersistentEvent<E>[] = [];
        let seq = actualSeq;
        for (const entry of entries) {
          seq++;
          const tags = entry.tags;
          const tagString = tags && tags.length ? tags.join(',') : null;
          await transaction.query(this.statements.insertEvent, [
            persistenceId,
            seq,
            encodePayload(entry.event, this.serializer),
            tagString,
            now,
          ]);
          // No empty-tag filter here: `assertValidEntryTags` above rejected
          // the append outright, so the list cannot hold one.  The filter used
          // to live here *instead* of at the choke point, which left the CSV
          // column on the line above carrying the empty member the tags table
          // dropped — one append recorded two different ways (#740).
          if (tags) {
            for (const tag of tags) {
              await transaction.query(this.statements.insertTag, [persistenceId, seq, tag, now]);
            }
          }
          written.push({
            persistenceId,
            sequenceNr: seq,
            event: entry.event,
            timestamp: now,
            tags: tags ? [...tags] : undefined,
          });
        }
        return written;
      });
    } catch (e) {
      if (e instanceof JournalConcurrencyError) throw e;
      // A concurrent writer claimed the same (persistenceId, seq) between our
      // head read and the insert.  Report the now-current head so the caller
      // can re-read and retry.
      if (this.dialect.isDuplicateKeyError(e)) {
        const actual = await this.highestSeq(persistenceId).catch(() => expectedSeq);
        throw new JournalConcurrencyError(persistenceId, expectedSeq, actual);
      }
      // The engine may also abort the loser to resolve contention *before* the
      // primary key is checked — MariaDB does exactly that (#479).  Same race,
      // so it owes the caller the same JournalConcurrencyError; but unlike a
      // duplicate key, a contention abort is not proof of one.  Only translate
      // when the head actually moved, so an ordinary lock-wait timeout against
      // an unrelated long transaction stays the storage failure it is.
      if (this.dialect.isSerializationConflictError(e)) {
        const actual = await this.highestSeq(persistenceId).catch(() => expectedSeq);
        if (actual !== expectedSeq) {
          throw new JournalConcurrencyError(persistenceId, expectedSeq, actual);
        }
      }
      this.fail('append', e);
    }
  }

  async read<E>(persistenceId: string, fromSeq: number, toSeq?: number): Promise<PersistentEvent<E>[]> {
    const pool = await this.ensureOpen();
    try {
      const result =
        toSeq === undefined
          ? await pool.query(this.statements.readFrom, [persistenceId, fromSeq])
          : await pool.query(this.statements.readRange, [persistenceId, fromSeq, toSeq]);
      return (result.rows as unknown as EventRow[]).map((row) => ({
        persistenceId: row.persistence_id,
        sequenceNr: Number(row.sequence_nr),
        event: decodePayload(row.payload, this.serializer) as E,
        timestamp: Number(row.timestamp),
        tags: row.tags ? String(row.tags).split(',') : undefined,
      }));
    } catch (e) {
      this.fail('read', e);
    }
  }

  async highestSeq(persistenceId: string): Promise<number> {
    const pool = await this.ensureOpen();
    try {
      return await this.readHead(pool, persistenceId);
    } catch (e) {
      this.fail('highestSeq', e);
    }
  }

  async delete(persistenceId: string, toSeq: number): Promise<void> {
    const pool = await this.ensureOpen();
    try {
      // Tags first: a crash mid-delete then leaves events without tag rows
      // rather than tag rows pointing at deleted events, which the JOIN-based
      // query path would silently miss.
      await pool.query(this.statements.deleteTags, [persistenceId, toSeq]);
      await pool.query(this.statements.deleteEvents, [persistenceId, toSeq]);
      // Record the high-water mark so `highestSeq` and the append concurrency
      // check don't rewind once the highest events are compacted away.
      await pool.query(this.statements.upsertDeletedTo, [persistenceId, toSeq]);
    } catch (e) {
      this.fail('delete', e);
    }
  }

  /**
   * The same `deleted_to` upsert `delete` ends with, without the two DELETEs
   * in front of it.  Every dialect spells it monotonically (`GREATEST`,
   * `MAX`, a `MERGE` guarded on `<`), so a mark already at or above
   * `throughSeq` is left alone by the statement itself.
   */
  async raiseCompactionMark(persistenceId: string, throughSeq: number): Promise<void> {
    const pool = await this.ensureOpen();
    try {
      await pool.query(this.statements.upsertDeletedTo, [persistenceId, throughSeq]);
    } catch (e) {
      this.fail('raiseCompactionMark', e);
    }
  }

  async persistenceIds(): Promise<string[]> {
    const pool = await this.ensureOpen();
    try {
      const result = await pool.query(this.statements.persistenceIds);
      return (result.rows as ReadonlyArray<{ persistence_id: string }>).map((row) => row.persistence_id);
    } catch (e) {
      this.fail('persistenceIds', e);
    }
  }

  async persistenceIdsPaginated(afterPersistenceId: string | undefined, limit: number): Promise<string[]> {
    const pool = await this.ensureOpen();
    try {
      const result = await pool.query(
        this.persistenceIdPageSql(afterPersistenceId !== undefined, limit),
        afterPersistenceId === undefined ? [] : [afterPersistenceId],
      );
      return (result.rows as ReadonlyArray<{ persistence_id: string }>).map((row) => row.persistence_id);
    } catch (e) {
      this.fail('persistenceIdsPaginated', e);
    }
  }

  /**
   * Open the store and hand the query layer what it needs to read the tags
   * join table — the one seam `RelationalQuery` has into an otherwise private
   * surface, mirroring `MongoJournal.openForQuery`.
   *
   * Awaiting `ensureOpen` here is the point, not a side effect: the table names
   * are only useful once the DDL that created those tables has run, and a query
   * is very often the *first* call against a freshly constructed journal.
   *
   * An accessor rather than loosening the four members it exposes, and rather
   * than the `as unknown as { … }` cast `SqliteQuery` resorts to — that cast
   * reads fields without opening the store and goes silently stale the moment
   * one is renamed, because nothing type-checks the shape it asserts.
   */
  async openForQuery(): Promise<RelationalQueryAccess> {
    const pool = await this.ensureOpen();
    return { pool, tables: this.tables, dialect: this.dialect, serializer: this.serializer };
  }

  /* --------------------------- internals -------------------------------- */

  /**
   * One ascending page of persistence ids, with or without the cursor
   * predicate.
   *
   * Built per call rather than expanded once in the constructor like every
   * other statement here, because the row cap is *part of the statement text*:
   * `SqlDialect.rowLimit` returns a clause, not a parameter, since T-SQL caps
   * rows with `OFFSET … FETCH NEXT` where the others use `LIMIT` and there is
   * no single placeholder shape spanning both.  `resolvePageSize` is what
   * makes that safe — the count is floored to an integer before it ever
   * reaches here — and the persistence id itself stays bound.
   *
   * `ORDER BY` is required, not cosmetic: without it the cursor comparison
   * and the row order are two different orders and the walk skips ids.
   */
  private persistenceIdPageSql(hasCursor: boolean, limit: number): string {
    const cursor = hasCursor ? 'WHERE persistence_id > ? ' : '';
    return expandPlaceholders(
      `SELECT DISTINCT persistence_id FROM ${this.tables.events} ${cursor}`
        + `ORDER BY persistence_id ASC ${this.dialect.rowLimit(limit)}`,
      this.dialect,
    );
  }

  /** Highest sequence number ever written — the events head or the compaction mark. */
  private async readHead(runner: SqlExecutor, persistenceId: string): Promise<number> {
    const head = await runner.query(this.statements.head, [persistenceId]);
    const stored = (head.rows[0] as { hi: string | number | bigint } | undefined)?.hi ?? 0;
    const mark = await runner.query(this.statements.deletedTo, [persistenceId]);
    const deletedTo = (mark.rows[0] as { d: string | number | bigint } | undefined)?.d ?? 0;
    return Math.max(Number(stored), Number(deletedTo));
  }
}
