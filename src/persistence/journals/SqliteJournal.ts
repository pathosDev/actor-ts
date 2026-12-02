import { getSqliteDriver, type SqliteDb, type SqliteStatement } from '../../runtime/sqlite/index.js';
import { InProcessJournalEventBus, type JournalEventBus } from '../JournalEventBus.js';
import type { Journal } from '../Journal.js';
import { JournalConcurrencyError, JournalError, type JournalEntry, type PersistentEvent } from '../JournalTypes.js';
import type { SerializerSource } from '../../serialization/Serializer.js';
import { decodePayload, encodePayload } from '../storage/PayloadCodec.js';
import { assertSafeIdentifier } from '../storage/SqlIdentifier.js';
import { assertValidPersistenceId } from '../storage/PersistenceIdValidator.js';
import { assertValidEntryTags } from '../storage/TagValidator.js';
import { DEFAULT_EVENTS_TABLE, STORAGE_IDENTITY_TABLE } from '../Constants.js';
import { applySqliteBusyTimeout } from './SqliteClient.js';
import { SqliteJournalOptionsValidator } from './SqliteJournalOptions.js';
import type { SqliteJournalOptions, SqliteJournalOptionsType } from './SqliteJournalOptions.js';
import type { StorageLocality } from '../StorageLocality.js';

type Statements = {
  insert: SqliteStatement;
  insertTag: SqliteStatement;
  readAll: SqliteStatement;
  readRange: SqliteStatement;
  highestSeq: SqliteStatement;
  /** Highest deleted sequence number per pid — the high-water mark that survives compaction. */
  deletedTo: SqliteStatement;
  /** Upsert the high-water mark on delete (monotonic — never lowers it). */
  upsertDeletedTo: SqliteStatement;
  deleteUpTo: SqliteStatement;
  deleteTagsUpTo: SqliteStatement;
  persistenceIds: SqliteStatement;
  /** First page of ids, ascending — `LIMIT ?`. */
  persistenceIdsFirstPage: SqliteStatement;
  /** Page of ids strictly after a cursor, ascending — `WHERE … > ? LIMIT ?`. */
  persistenceIdsPageAfter: SqliteStatement;
  /** Used by the tags-table backfill at startup. */
  countTags: SqliteStatement;
  /** Iterates events that still have CSV tags but no row in the tag table. */
  rowsWithCsvTags: SqliteStatement;
};

/**
 * Journal backed by SQLite — zero-dependency, single-file persistence.
 *
 * Works on all three runtimes via the `SqliteDriver` abstraction in
 * `src/runtime/sqlite/` — Bun (`bun:sqlite`), Node (`better-sqlite3`, or the
 * built-in `node:sqlite` when it is not installed) and Deno (`node:sqlite`).
 * Every driver shares the same prepared-statement + transaction shape, so the
 * journal code itself is unchanged across runtimes.
 *
 * Construction is lazy: the native DB is opened on the first `append` /
 * `read` / `highestSeq` / `delete` / `persistenceIds` call.  This keeps
 * `new SqliteJournal(SqliteJournalOptions.create().withPath(path))`
 * sync-friendly (matches the pre-abstraction shape) while still
 * supporting the async driver-resolution flow Node requires.
 *
 * A failed open is not remembered (#1473): it closes the handle it opened,
 * and the next call opens afresh — the rule `LazyStore` follows for the
 * pool-backed stores.  A locked file at first use used to fail the journal
 * for the life of the process.
 */
export class SqliteJournal implements Journal {
  private readonly options: SqliteJournalOptionsType;
  /** The database {@link init} opens: a file or `':memory:'`, checked at construction (#1492). */
  private readonly path: string;
  private readonly table: string;
  private readonly closed = { value: false };
  /**
   * In-process event bus — published-to inside `append` so the query
   * layer can do sub-poll-interval push delivery in the same process.
   * Cross-process subscribers (separate Bun/Node instance reading
   * the same SQLite file) still need to poll; that's the inherent
   * limit of in-process notifications.
   */
  readonly events: JournalEventBus = new InProcessJournalEventBus();
  /** A local file (or `:memory:`) no other node can reach (#1356). */
  readonly storageLocality: StorageLocality = 'node-local';
  /** One SQLite transaction per append (#959). */
  readonly atomicBatchAppend: boolean = true;
  private cachedStorageIdentity: string | null = null;

  /** Identity of the database file — see `STORAGE_IDENTITY_TABLE` for why it is unprefixed (#1358). */
  async storageIdentity(): Promise<string> {
    if (this.cachedStorageIdentity !== null) return this.cachedStorageIdentity;
    await this.ensureOpen();
    const database = this.db!;
    database
      .prepare(`INSERT OR IGNORE INTO ${STORAGE_IDENTITY_TABLE}(singleton, identity) VALUES (1, ?)`)
      .run(crypto.randomUUID());
    const row = database.prepare(`SELECT identity FROM ${STORAGE_IDENTITY_TABLE} WHERE singleton = 1`).get() as
      | { identity: string }
      | null
      | undefined;
    if (row == null || typeof row.identity !== 'string' || row.identity.length === 0) {
      throw new JournalError('SqliteJournal.storageIdentity: identity row missing after insert');
    }
    this.cachedStorageIdentity = row.identity;
    return row.identity;
  }

  private db: SqliteDb | null = null;
  private statements: Statements | null = null;
  private initPromise: Promise<void> | null = null;

  constructor(options: SqliteJournalOptions = {}) {
    const resolvedOptions = options as SqliteJournalOptionsType;
    new SqliteJournalOptionsValidator().validate(resolvedOptions);
    this.options = resolvedOptions;
    // The validator refuses an absent, empty or remote path, so what is left
    // is the database to open — there is no default behind it.
    this.path = resolvedOptions.path as string;
    // Table name is interpolated into DDL/DML (can't be bound) — validate it
    // so a config-sourced identifier can't inject SQL (security audit #6).
    // The `_tags` sibling is derived from this validated name, so it's safe too.
    this.table = assertSafeIdentifier(resolvedOptions.eventsTable ?? DEFAULT_EVENTS_TABLE, 'events table');
  }

  /** The configured payload serializer — read by `SqliteQuery` so tag reads decode like the journal. */
  get serializer(): SerializerSource | undefined {
    return this.options.serializer;
  }

  async append<E>(
    persistenceId: string,
    entries: ReadonlyArray<JournalEntry<E>>,
    expectedSeq: number,
  ): Promise<PersistentEvent<E>[]> {
    assertValidPersistenceId(persistenceId, 'SqliteJournal.append');
    assertValidEntryTags(entries);
    await this.ensureOpen();
    if (entries.length === 0) return [];
    const db = this.db!;
    const statements = this.statements!;
    const now = Date.now();
    const txn = (items: ReadonlyArray<JournalEntry<E>>): PersistentEvent<E>[] =>
      this.inWriteTransaction(db, () => {
        const row = statements.highestSeq.get(persistenceId) as { hi: number | null } | undefined;
        const del = (statements.deletedTo.get(persistenceId) as { d: number | null } | undefined)?.d ?? 0;
        const actualSeq = Math.max(row?.hi ?? 0, del);
        if (actualSeq !== expectedSeq) {
          throw new JournalConcurrencyError(persistenceId, expectedSeq, actualSeq);
        }
        const out: PersistentEvent<E>[] = [];
        let seq = actualSeq;
        for (const entry of items) {
          seq++;
          const tags = entry.tags;
          const payload = encodePayload(entry.event, this.options.serializer);
          const tagString = tags && tags.length ? tags.join(',') : null;
          statements.insert.run(persistenceId, seq, payload, tagString, now);
          // Also populate the tags join table so SqliteQuery's
          // tag-search can do an indexed lookup instead of a CSV scan.
          // Both inserts run inside the same transaction — partial
          // writes are impossible.
          //
          // No empty-tag filter here: `assertValidEntryTags` above rejected the
          // append outright, so the list reaching this loop cannot hold one.
          // The filter used to live here *instead* of at the choke point, which
          // meant the CSV column on the line above kept the empty member the
          // join table dropped — the same append recorded two different ways
          // (#740).
          if (tags) {
            for (const tag of tags) {
              statements.insertTag.run(persistenceId, seq, tag, now);
            }
          }
          out.push({
            persistenceId: persistenceId,
            sequenceNr: seq,
            event: entry.event,
            timestamp: now,
            tags: tags ? [...tags] : undefined,
          });
        }
        return out;
      });
    let written: PersistentEvent<E>[];
    try {
      written = txn(entries);
    } catch (e) {
      if (e instanceof JournalConcurrencyError) throw e;
      throw new JournalError(`SqliteJournal.append failed: ${(e as Error).message}`, e);
    }
    // Publish AFTER the transaction commits so subscribers that
    // re-read see the events they were notified about.
    for (const pe of written) this.events.publish(pe as PersistentEvent<unknown>);
    return written;
  }

  async read<E>(persistenceId: string, fromSeq: number, toSeq?: number): Promise<PersistentEvent<E>[]> {
    await this.ensureOpen();
    const statements = this.statements!;
    try {
      const rows =
        toSeq === undefined
          ? (statements.readAll.all(persistenceId, fromSeq) as Array<{
              persistence_id: string;
              sequence_nr: number;
              payload: string;
              tags: string | null;
              timestamp: number;
            }>)
          : (statements.readRange.all(persistenceId, fromSeq, toSeq) as Array<{
              persistence_id: string;
              sequence_nr: number;
              payload: string;
              tags: string | null;
              timestamp: number;
            }>);
      return rows.map((r) => ({
        persistenceId: r.persistence_id,
        sequenceNr: r.sequence_nr,
        event: decodePayload(r.payload, this.options.serializer) as E,
        timestamp: r.timestamp,
        tags: r.tags ? r.tags.split(',') : undefined,
      }));
    } catch (e) {
      throw new JournalError(`SqliteJournal.read failed: ${(e as Error).message}`, e);
    }
  }

  async highestSeq(persistenceId: string): Promise<number> {
    await this.ensureOpen();
    try {
      const row = this.statements!.highestSeq.get(persistenceId) as { hi: number | null } | undefined;
      const del = (this.statements!.deletedTo.get(persistenceId) as { d: number | null } | undefined)?.d ?? 0;
      // Highest ever = max of the surviving events and the compaction high-water
      // mark, so the counter never rewinds after a full delete.
      return Math.max(row?.hi ?? 0, del);
    } catch (e) {
      throw new JournalError(`SqliteJournal.highestSeq failed: ${(e as Error).message}`, e);
    }
  }

  async delete(persistenceId: string, toSeq: number): Promise<void> {
    await this.ensureOpen();
    try {
      // Order matters: delete from the tags-table FIRST so that a
      // crash mid-delete leaves an inconsistent state where tags exist
      // for events that don't — recoverable via a manual cleanup or a
      // future backfill.  Doing it the other way around would produce
      // events with missing tags, which the JOIN-based query path
      // would silently miss.
      this.statements!.deleteTagsUpTo.run(persistenceId, toSeq);
      this.statements!.deleteUpTo.run(persistenceId, toSeq);
      // Record the high-water mark so highestSeq / the append concurrency check
      // don't rewind once the highest events are compacted away.
      this.statements!.upsertDeletedTo.run(persistenceId, toSeq);
    } catch (e) {
      throw new JournalError(`SqliteJournal.delete failed: ${(e as Error).message}`, e);
    }
  }

  /**
   * The same upsert `delete` ends with, without the two DELETEs in front of
   * it — `MAX(deleted_to, excluded.deleted_to)` makes it monotonic on its own.
   */
  async raiseCompactionMark(persistenceId: string, throughSeq: number): Promise<void> {
    await this.ensureOpen();
    try {
      this.statements!.upsertDeletedTo.run(persistenceId, throughSeq);
    } catch (e) {
      throw new JournalError(`SqliteJournal.raiseCompactionMark failed: ${(e as Error).message}`, e);
    }
  }

  async persistenceIds(): Promise<string[]> {
    await this.ensureOpen();
    try {
      const rows = this.statements!.persistenceIds.all() as Array<{ persistence_id: string }>;
      return rows.map((r) => r.persistence_id);
    } catch (e) {
      throw new JournalError(`SqliteJournal.persistenceIds failed: ${(e as Error).message}`, e);
    }
  }

  async persistenceIdsPaginated(afterPersistenceId: string | undefined, limit: number): Promise<string[]> {
    await this.ensureOpen();
    try {
      const rows = (
        afterPersistenceId === undefined
          ? this.statements!.persistenceIdsFirstPage.all(limit)
          : this.statements!.persistenceIdsPageAfter.all(afterPersistenceId, limit)
      ) as Array<{ persistence_id: string }>;
      return rows.map((r) => r.persistence_id);
    } catch (e) {
      throw new JournalError(`SqliteJournal.persistenceIdsPaginated failed: ${(e as Error).message}`, e);
    }
  }

  /**
   * Open the database now instead of on the first operation (#1473) — the
   * same single-flight open every operation runs, so it is idempotent, shared
   * with an operation racing it, retried after a failure, and rejected once
   * the journal is closed.
   */
  async start(): Promise<void> {
    await this.ensureOpen();
  }

  async close(): Promise<void> {
    if (this.closed.value) return;
    this.closed.value = true;
    try {
      this.db?.close();
    } catch {
      /* ignore */
    }
  }

  /* --------------------------- internals -------------------------------- */

  private async ensureOpen(): Promise<void> {
    if (this.closed.value) throw new JournalError('SqliteJournal is closed');
    if (this.db && this.statements) return;
    if (!this.initPromise) {
      this.initPromise = this.init().catch((e: unknown) => {
        // Not remembered: the next call opens afresh.
        this.initPromise = null;
        throw e;
      });
    }
    await this.initPromise;
    // A close() while this caller waited has closed the handle it would use.
    if (this.closed.value) throw new JournalError('SqliteJournal is closed');
  }

  /**
   * Run `body` in a transaction that takes the write lock at the boundary.
   *
   * Deliberately NOT `SqliteDb.transaction(body)`, and the difference is what
   * makes `busy_timeout` reach this path at all (#124).  Every driver
   * implements that helper as a plain deferred `BEGIN`, and an append reads
   * the head sequence number before it inserts — so the connection is holding
   * SHARED and has to upgrade to RESERVED at the first write.  SQLite treats
   * that upgrade as a would-be deadlock and returns `SQLITE_BUSY`
   * *without consulting the busy handler at all*, so the configured timeout is
   * silently skipped.  Measured against a competing writer with an 800 ms
   * timeout set: deferred read-then-write failed in 1 ms, the same statements
   * under `BEGIN IMMEDIATE` waited 956 ms.  (A deferred transaction whose
   * first statement is a write does honour the timeout — 940 ms — which is why
   * the tag backfill below can keep using the driver helper.)
   *
   * `adaptSqliteDatabase` reached the same conclusion from the correctness
   * side; the two now agree, which also shrinks the delta for #491.
   */
  private inWriteTransaction<T>(db: SqliteDb, body: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = body();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      // Best-effort: SQLite may have rolled back already (a constraint failure
      // can do it), and that must not mask the original error.  A failed
      // `BEGIN IMMEDIATE` also lands here with nothing to undo.
      try {
        db.exec('ROLLBACK');
      } catch {
        /* already rolled back */
      }
      throw e;
    }
  }

  private async init(): Promise<void> {
    const driver = this.options.driver ?? (await getSqliteDriver());
    // A close() while the driver resolved: opening now would leave a handle
    // nobody closes.
    if (this.closed.value) throw new JournalError('SqliteJournal is closed');
    const db = driver.open(this.path);
    let statements: Statements;
    try {
      statements = this.prepareDatabase(db);
    } catch (e) {
      // A failed open holds nothing: this handle is referenced by nobody else.
      try {
        db.close();
      } catch {
        /* the open's own failure is the one to report */
      }
      throw e;
    }
    // Published only now — `ensureOpen` takes a set `db` and `statements` to mean
    // open, and until the DDL and the tag backfill have both succeeded the
    // journal is not.
    this.db = db;
    this.statements = statements;
  }

  /** Busy timeout, schema, prepared statements and the tag backfill, on a freshly opened handle. */
  private prepareDatabase(db: SqliteDb): Statements {
    // Before the DDL, not after: `CREATE TABLE` takes the write lock itself,
    // so a second process starting against the same file is the first thing
    // that can hit SQLITE_BUSY.
    applySqliteBusyTimeout(db, this.options.busyTimeoutMs);
    const tagsTable = `${this.table}_tags`;
    const metaTable = `${this.table}_meta`;
    db.exec(`
      CREATE TABLE IF NOT EXISTS ${this.table} (
        persistence_id TEXT NOT NULL,
        sequence_nr    INTEGER NOT NULL,
        payload        TEXT NOT NULL,
        tags           TEXT,
        timestamp      INTEGER NOT NULL,
        PRIMARY KEY (persistence_id, sequence_nr)
      );
      CREATE INDEX IF NOT EXISTS idx_${this.table}_pid ON ${this.table}(persistence_id);
      CREATE TABLE IF NOT EXISTS ${tagsTable} (
        persistence_id TEXT NOT NULL,
        sequence_nr    INTEGER NOT NULL,
        tag            TEXT NOT NULL,
        timestamp      INTEGER NOT NULL,
        PRIMARY KEY (tag, timestamp, persistence_id, sequence_nr)
      );
      CREATE INDEX IF NOT EXISTS idx_${tagsTable}_pid_seq ON ${tagsTable}(persistence_id, sequence_nr);
      CREATE TABLE IF NOT EXISTS ${metaTable} (
        persistence_id TEXT PRIMARY KEY,
        deleted_to     INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ${STORAGE_IDENTITY_TABLE} (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        identity  TEXT NOT NULL
      );
    `);
    if (this.options.wal) db.exec('PRAGMA journal_mode = WAL;');

    const statements: Statements = {
      insert: db.prepare(
        `INSERT INTO ${this.table}(persistence_id, sequence_nr, payload, tags, timestamp) VALUES (?, ?, ?, ?, ?)`,
      ),
      insertTag: db.prepare(
        `INSERT OR IGNORE INTO ${tagsTable}(persistence_id, sequence_nr, tag, timestamp) VALUES (?, ?, ?, ?)`,
      ),
      readAll: db.prepare(
        `SELECT persistence_id, sequence_nr, payload, tags, timestamp FROM ${this.table} WHERE persistence_id = ? AND sequence_nr >= ? ORDER BY sequence_nr ASC`,
      ),
      readRange: db.prepare(
        `SELECT persistence_id, sequence_nr, payload, tags, timestamp FROM ${this.table} WHERE persistence_id = ? AND sequence_nr >= ? AND sequence_nr <= ? ORDER BY sequence_nr ASC`,
      ),
      highestSeq: db.prepare(`SELECT MAX(sequence_nr) AS hi FROM ${this.table} WHERE persistence_id = ?`),
      deletedTo: db.prepare(`SELECT deleted_to AS d FROM ${metaTable} WHERE persistence_id = ?`),
      upsertDeletedTo: db.prepare(
        `INSERT INTO ${metaTable}(persistence_id, deleted_to) VALUES (?, ?)
         ON CONFLICT(persistence_id) DO UPDATE SET deleted_to = MAX(deleted_to, excluded.deleted_to)`,
      ),
      deleteUpTo: db.prepare(`DELETE FROM ${this.table} WHERE persistence_id = ? AND sequence_nr <= ?`),
      deleteTagsUpTo: db.prepare(`DELETE FROM ${tagsTable} WHERE persistence_id = ? AND sequence_nr <= ?`),
      persistenceIds: db.prepare(`SELECT DISTINCT persistence_id FROM ${this.table}`),
      // Ascending by persistence_id so the cursor below compares in the same
      // order the page is sorted in.  SQLite's default BINARY collation makes
      // that the same order `persistenceIdPage` produces in JS, which is what
      // lets the in-memory reference stand in as the oracle for this path.
      persistenceIdsFirstPage: db.prepare(
        `SELECT DISTINCT persistence_id FROM ${this.table} ORDER BY persistence_id ASC LIMIT ?`,
      ),
      persistenceIdsPageAfter: db.prepare(
        `SELECT DISTINCT persistence_id FROM ${this.table} WHERE persistence_id > ? ` + `ORDER BY persistence_id ASC LIMIT ?`,
      ),
      countTags: db.prepare(`SELECT COUNT(*) AS n FROM ${tagsTable}`),
      rowsWithCsvTags: db.prepare(
        `SELECT persistence_id, sequence_nr, tags, timestamp FROM ${this.table} WHERE tags IS NOT NULL AND tags <> ''`,
      ),
    };

    // Backfill — for databases written by SqliteJournal v0 (before
    // this commit) the tags table doesn't exist yet, OR exists empty
    // because the user upgraded the dependency.  Populate it from
    // the CSV column once.  Idempotent: if the tags table already
    // has rows, this skips entirely.
    this.backfillTagsTableIfNeeded(db, statements);
    return statements;
  }

  /**
   * One-shot backfill of the tags join table from the legacy CSV
   * `tags` column.  Runs at most once per init — when `event_tags`
   * is empty AND the `events` table still has tagged rows we'd
   * otherwise leave un-indexed.  Re-running is a no-op (the count
   * check skips it) and the underlying inserts use `INSERT OR
   * IGNORE` as a defence-in-depth so a partial backfill that gets
   * interrupted can be resumed without duplicate-key errors.  A failure
   * fails the open, which closes the handle and tries again on the next
   * call (#1473).
   */
  private backfillTagsTableIfNeeded(db: SqliteDb, statements: Statements): void {
    const tagsCount = (statements.countTags.get() as { n: number } | undefined)?.n ?? 0;
    if (tagsCount > 0) return;

    type CsvRow = {
      persistence_id: string;
      sequence_nr: number;
      tags: string;
      timestamp: number;
    };
    const rows = statements.rowsWithCsvTags.all() as CsvRow[];
    if (rows.length === 0) return;

    const fill = db.transaction((items: CsvRow[]) => {
      for (const row of items) {
        // The empty-member filter stays, and only here.  These rows were
        // written before `assertValidTags` rejected an empty tag (#740), so a
        // legacy CSV really can carry `'orders,'` — and the tags table's `tag`
        // column is NOT NULL and part of the primary key, so an `''` member
        // would index the whole stream under one useless key.  Dropping it on
        // backfill is not a rewrite: `read` still returns the CSV verbatim, so
        // the stored event keeps the tag list it was written with.
        const tagList = row.tags.split(',').filter((t) => t.length > 0);
        for (const tag of tagList) {
          statements.insertTag.run(row.persistence_id, row.sequence_nr, tag, row.timestamp);
        }
      }
    });
    fill(rows);
  }
}
