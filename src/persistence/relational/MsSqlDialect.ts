import type { JournalTableNames, SqlDialect } from './SqlDialect.js';

/**
 * Microsoft SQL Server dialect — `@pN` named placeholders, `MERGE` upserts,
 * and error numbers 2627 / 2601 for a duplicate key.
 *
 * T-SQL diverges from the other dialects in four ways that all had to be
 * encoded rather than worked around:
 *
 *   - **No `IF NOT EXISTS` on DDL.** Table and index creation are guarded with
 *     `IF OBJECT_ID(…) IS NULL` / a `sys.indexes` lookup instead.
 *   - **No `LIMIT`.** Row limiting uses the ANSI
 *     `OFFSET 0 ROWS FETCH NEXT n ROWS ONLY` tail, which is why `rowLimit` is
 *     part of `SqlDialect` at all.
 *   - **No upsert clause.** `MERGE` covers it, always `WITH (HOLDLOCK)`: without
 *     that hint two concurrent merges can both take the `NOT MATCHED` branch
 *     and one fails on the primary key.
 *   - **Index keys are capped.** `NVARCHAR(n)` counts 2n bytes toward a key, so
 *     the tags table's four-column key needs 1036 bytes — over the 900-byte
 *     clustered limit but inside the 1700-byte nonclustered one, hence
 *     `PRIMARY KEY NONCLUSTERED` there (SQL Server 2016+).
 *
 * Identifiers in dialect-owned statements are bracket-quoted.  `timestamp` is a
 * deprecated *type* alias in T-SQL, so leaving it bare in a column definition
 * invites the parser to read it as a type; bracketing sidesteps that whole
 * class of keyword collision.  The statements shared with the other dialects
 * reference columns in unambiguous positions and stay unquoted.
 */

/**
 * Column type for a persistence id / tag — 510 index-key bytes at
 * NVARCHAR(255), unchanged by the collation, which is metadata rather than
 * width.
 *
 * The `COLLATE` is the load-bearing half (#707).  Left off, the column
 * inherits the database default — `SQL_Latin1_General_CP1_CI_AS` on a stock
 * instance, which is case-*insensitive*.  A persistence id is not just a
 * value: it is the *name of a stream* and half of the events primary key, so
 * a folding collation makes `Alice` and `alice` one entity here and two on
 * Postgres, SQLite, Mongo and DynamoDB.  An actor started as `Alice` then
 * recovers `alice`'s events and appends into `alice`'s stream — and
 * `RelationalDurableStateStore` keys its `load`, its revision CAS and its
 * `DELETE` on the same column, so there the collision overwrites another
 * entity's state.  `assertValidPersistenceId` cannot catch it: both ids pass
 * any character allow-list, because what differs is the *comparison*, not
 * the id.
 *
 * `Latin1_General_100_BIN2` compares by Unicode code point, which is what
 * every other backend already does.  The `Latin1_General` half only picks a
 * code page for non-Unicode types; on `NVARCHAR` it is inert, so this is a
 * full-Unicode ordinal comparison and not a Western-European restriction.
 * Version 100 has shipped since SQL Server 2008, well below the 2016 floor
 * the tags table's nonclustered key already imposes.
 */
const KEY_TEXT = 'NVARCHAR(255) COLLATE Latin1_General_100_BIN2';
/** Payloads are unbounded JSON. */
const PAYLOAD_TEXT = 'NVARCHAR(MAX)';

/** `IF OBJECT_ID(…) IS NULL CREATE TABLE …` — T-SQL's `CREATE TABLE IF NOT EXISTS`. */
function createTable(table: string, body: string): string {
  return `IF OBJECT_ID(N'[${table}]', N'U') IS NULL
         CREATE TABLE [${table}] (
${body}
         )`;
}

/** Guarded `CREATE INDEX` — T-SQL has no `IF NOT EXISTS` for indexes either. */
function createIndex(index: string, table: string, columns: string): string {
  return `IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'${index}' AND object_id = OBJECT_ID(N'[${table}]'))
         CREATE INDEX [${index}] ON [${table}] (${columns})`;
}

export const msSqlDialect: SqlDialect = {
  name: 'mssql',

  placeholder: (index) => `@p${index + 1}`,

  rowLimit: (count) => `OFFSET 0 ROWS FETCH NEXT ${count} ROWS ONLY`,

  journalDdl: (tables: JournalTableNames) => [
    createTable(
      tables.events,
      `           [persistence_id] ${KEY_TEXT} NOT NULL,
           [sequence_nr]    BIGINT NOT NULL,
           [payload]        ${PAYLOAD_TEXT} NOT NULL,
           [tags]           ${PAYLOAD_TEXT} NULL,
           [timestamp]      BIGINT NOT NULL,
           CONSTRAINT [PK_${tables.events}] PRIMARY KEY ([persistence_id], [sequence_nr])`,
    ),
    createIndex(`idx_${tables.events}_pid`, tables.events, '[persistence_id]'),
    createTable(
      tables.tags,
      // NONCLUSTERED: the four-column key is 1036 bytes, past the 900-byte
      // clustered limit and inside the 1700-byte nonclustered one.
      `           [persistence_id] ${KEY_TEXT} NOT NULL,
           [sequence_nr]    BIGINT NOT NULL,
           [tag]            ${KEY_TEXT} NOT NULL,
           [timestamp]      BIGINT NOT NULL,
           CONSTRAINT [PK_${tables.tags}] PRIMARY KEY NONCLUSTERED ([tag], [timestamp], [persistence_id], [sequence_nr])`,
    ),
    createIndex(`idx_${tables.tags}_pid_seq`, tables.tags, '[persistence_id], [sequence_nr]'),
    createTable(
      tables.meta,
      `           [persistence_id] ${KEY_TEXT} NOT NULL,
           [deleted_to]     BIGINT NOT NULL,
           CONSTRAINT [PK_${tables.meta}] PRIMARY KEY ([persistence_id])`,
    ),
  ],

  snapshotDdl: (table) => [
    createTable(
      table,
      `           [persistence_id] ${KEY_TEXT} NOT NULL,
           [sequence_nr]    BIGINT NOT NULL,
           [payload]        ${PAYLOAD_TEXT} NOT NULL,
           [timestamp]      BIGINT NOT NULL,
           CONSTRAINT [PK_${table}] PRIMARY KEY ([persistence_id], [sequence_nr])`,
    ),
  ],

  durableStateDdl: (table) => [
    createTable(
      table,
      `           [persistence_id] ${KEY_TEXT} NOT NULL,
           [revision]       BIGINT NOT NULL,
           [payload]        ${PAYLOAD_TEXT} NOT NULL,
           [timestamp]      BIGINT NOT NULL,
           CONSTRAINT [PK_${table}] PRIMARY KEY ([persistence_id])`,
    ),
  ],

  storageIdentityDdl: (table) => [
    // `identity` is deliberately left on the database default: it holds a
    // minted UUID that is only ever read back by `[singleton] = @p1`, never
    // compared as a string, so a folding collation cannot merge two of
    // them (#707).
    createTable(
      table,
      `           [singleton] INT NOT NULL,
           [identity]  NVARCHAR(64) NOT NULL,
           CONSTRAINT [PK_${table}] PRIMARY KEY ([singleton])`,
    ),
  ],

  // `sys.columns` is keyed on `object_id`, so the table name is resolved by
  // `OBJECT_ID(@p1)` — which takes a parameter and resolves in the connected
  // user's default schema, exactly as every unqualified table name in this
  // dialect does.  An unknown table makes `OBJECT_ID` null and the read comes
  // back empty rather than failing, which is the behaviour the advisory wants.
  columnCollationsSql: () =>
    `SELECT c.name AS column_name, c.collation_name AS collation_name
           FROM sys.columns c
          WHERE c.object_id = OBJECT_ID(@p1)`,

  // No `INSERT IGNORE` / `ON CONFLICT DO NOTHING` in T-SQL.  `INSERT … SELECT …
  // WHERE NOT EXISTS` is the portable equivalent; the caller ignores the row
  // count, and a genuine race here is impossible because the events row for the
  // same (persistence_id, sequence_nr) would have conflicted first.
  insertTagSql: (tagsTable) =>
    `INSERT INTO [${tagsTable}] ([persistence_id], [sequence_nr], [tag], [timestamp])
         SELECT @p1, @p2, @p3, @p4
          WHERE NOT EXISTS (SELECT 1 FROM [${tagsTable}]
                             WHERE [tag] = @p3 AND [timestamp] = @p4
                               AND [persistence_id] = @p1 AND [sequence_nr] = @p2)`,

  // The `WHEN MATCHED AND …` guard is what makes the mark monotonic; T-SQL has
  // no `GREATEST` before SQL Server 2022, and this reads better than a `CASE`.
  upsertDeletedToSql: (metaTable) =>
    `MERGE INTO [${metaTable}] WITH (HOLDLOCK) AS target
         USING (SELECT @p1 AS [persistence_id], @p2 AS [deleted_to]) AS source
            ON target.[persistence_id] = source.[persistence_id]
          WHEN MATCHED AND target.[deleted_to] < source.[deleted_to]
               THEN UPDATE SET [deleted_to] = source.[deleted_to]
          WHEN NOT MATCHED
               THEN INSERT ([persistence_id], [deleted_to])
                    VALUES (source.[persistence_id], source.[deleted_to]);`,

  upsertSnapshotSql: (snapshotsTable) =>
    `MERGE INTO [${snapshotsTable}] WITH (HOLDLOCK) AS target
         USING (SELECT @p1 AS [persistence_id], @p2 AS [sequence_nr]) AS source
            ON target.[persistence_id] = source.[persistence_id]
           AND target.[sequence_nr] = source.[sequence_nr]
          WHEN MATCHED THEN UPDATE SET [payload] = @p3, [timestamp] = @p4
          WHEN NOT MATCHED
               THEN INSERT ([persistence_id], [sequence_nr], [payload], [timestamp])
                    VALUES (@p1, @p2, @p3, @p4);`,

  pruneSnapshotsStatement: (snapshotsTable) => ({
    // `TOP (@p2)` accepts a parameter when parenthesized, and a named parameter
    // can be referenced twice — so the persistence id is bound once.
    sql: `DELETE FROM [${snapshotsTable}] WHERE [persistence_id] = @p1 AND [sequence_nr] NOT IN (
             SELECT TOP (@p2) [sequence_nr] FROM [${snapshotsTable}]
              WHERE [persistence_id] = @p1 ORDER BY [sequence_nr] DESC)`,
    params: (persistenceId, keepN) => [persistenceId, keepN],
  }),

  // A plain INSERT rather than a MERGE or `WHERE NOT EXISTS`: both of those
  // would still have to handle the duplicate-key race, so letting the primary
  // key report it is both shorter and correct under concurrency.
  insertStateSql: (table) =>
    `INSERT INTO [${table}] ([persistence_id], [revision], [payload], [timestamp])
         VALUES (@p1, @p2, @p3, @p4)`,

  stateInsertConflictSignal: 'duplicate-key-error',

  /**
   * 2627 is a primary-key / unique-constraint violation, 2601 a duplicate key
   * in a unique index.
   */
  isDuplicateKeyError: (error) => hasErrorNumber(error, new Set([2627, 2601])),
  // 1205 is the deadlock victim ("chosen as the deadlock victim; rerun the
  // transaction"); 1222 is a lock-request timeout (#479).
  isSerializationConflictError: (error) => hasErrorNumber(error, new Set([1205, 1222])),
};

/**
 * True when the error carries one of `numbers` as its T-SQL error number.
 * The `mssql` driver surfaces the number on the error itself, but wraps the
 * tedious error for some failures, so the original is checked too.
 */
function hasErrorNumber(error: unknown, numbers: ReadonlySet<number>): boolean {
  const candidate = error as { number?: unknown; originalError?: { info?: { number?: unknown } } };
  if (typeof candidate.number === 'number' && numbers.has(candidate.number)) return true;
  const original = candidate.originalError?.info?.number;
  return typeof original === 'number' && numbers.has(original);
}
