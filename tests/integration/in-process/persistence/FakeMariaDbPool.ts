/**
 * In-process fake of the `mariadb` Pool API — enough SQL to exercise the
 * MariaDB backends in `bun test` without a live server.  Counterpart to
 * FakePgPool, with MariaDB's result shapes:
 *   - SELECT  → an array of row objects.
 *   - DML     → an OK-packet `{ affectedRows, insertId, warningStatus }`.
 * Duplicate-key INSERTs throw an error with `errno = 1062` /
 * `code = 'ER_DUP_ENTRY'`, driving the journal/durable-state CAS.  BIGINT
 * columns are returned as `bigint` (as the connector can), exercising the
 * backends' `Number(...)` coercion.  Transactions go through
 * `getConnection()` + `beginTransaction/commit/rollback` (no-ops here).
 *
 * Real behaviour is covered by the live Docker suite; this is the
 * dependency-free unit counterpart.
 */
import type {
  MariaDbConnectionLike,
  MariaDbPoolLike,
  MariaDbResult,
  MariaDbRow,
} from '../../../../src/persistence/journals/MariaDbClient.js';
import { pagePersistenceIds } from './PersistenceIdPaging.js';
import { isTagJoinQuery, runTagJoinQuery } from './TagJoinQuery.js';

type EventRow = { persistence_id: string; sequence_nr: number; payload: string; tags: string | null; timestamp: number };
type TagRow = { persistence_id: string; sequence_nr: number; tag: string; timestamp: number };
type SnapRow = { persistence_id: string; sequence_nr: number; payload: string; timestamp: number };
type StateRow = { persistence_id: string; revision: number; payload: string; timestamp: number };

class MariaDbDupError extends Error {
  readonly errno = 1062;
  readonly code = 'ER_DUP_ENTRY';
  constructor(message: string) {
    super(message);
    this.name = 'MariaDbDupError';
  }
}

const ok = (affectedRows: number): MariaDbResult => ({ affectedRows, insertId: 0, warningStatus: 0 });
const norm = (sql: string): string => sql.replace(/\s+/g, ' ').trim();
/**
 * What a stock MariaDB puts on a character column that names no collation —
 * and a folding one, which is the whole of #707.  Modelling it (rather than
 * reporting "no collation") is what lets the startup advisory's catalogue read
 * be exercised here at all: the identity columns come back with the pin the
 * DDL wrote, `payload` and `tags` with this, and the advisory has to tell
 * those apart.
 */
const SERVER_DEFAULT_COLLATION = 'utf8mb4_general_ci';
/** Character columns of one `CREATE TABLE`, as `column -> declared collation`. */
const CHARACTER_COLUMNS = /(\w+)\s+(?:VARCHAR\(\d+\)|LONGTEXT|TEXT)(?:\s+COLLATE\s+(\w+))?/gi;
/** Everything else the DDL declares — a catalogue reports those with no collation. */
const NON_CHARACTER_COLUMNS = /(\w+)\s+(?:BIGINT|INT)\b/gi;
const tableFrom = (sql: string, kw: string): string => {
  const map = new RegExp(`${kw}\\s+(?:IGNORE\\s+INTO\\s+|IF NOT EXISTS\\s+)?([A-Za-z_][A-Za-z0-9_]*)`, 'i').exec(sql);
  if (!map) throw new Error(`FakeMariaDbPool: cannot parse table after ${kw} in: ${sql}`);
  return map[1]!;
};

export class FakeMariaDbPool implements MariaDbPoolLike {
  private readonly events = new Map<string, EventRow[]>();
  private readonly tags = new Map<string, TagRow[]>();
  private readonly snaps = new Map<string, SnapRow[]>();
  private readonly states = new Map<string, Map<string, StateRow>>();
  /** Compaction high-water mark: meta table name → persistence_id → deleted_to. */
  private readonly meta = new Map<string, Map<string, number>>();
  /** Catalogue: table → column → collation, as the DDL declared it (#1412). */
  private readonly collations = new Map<string, Map<string, string | null>>();
  ended = false;
  readonly log: string[] = [];

  async query(text: string, values: ReadonlyArray<unknown> = []): Promise<MariaDbResult> {
    const sql = norm(text);
    this.log.push(sql);
    const valuesArray = values as unknown[];

    if (/^CREATE TABLE/i.test(sql)) {
      this.recordCollations(tableFrom(sql, 'TABLE'), sql);
      return ok(0);
    }

    // The startup collation advisory's catalogue read (#1412).  Answered
    // rather than rejected because the probe swallows a failure by design, so
    // a fake that threw here would leave the whole path unexercised in the
    // fast pass — which is exactly how the identity columns' pin could regress
    // without anything noticing.
    if (/^SELECT COLUMN_NAME AS column_name/i.test(sql)) {
      const declared = this.collations.get(String(valuesArray[0])) ?? new Map<string, string | null>();
      return [...declared].map(([column_name, collation_name]) => ({ column_name, collation_name }));
    }

    if (/^SELECT COALESCE\(MAX\(sequence_nr\), 0\) AS hi FROM/i.test(sql)) {
      const table = tableFrom(sql, 'FROM');
      const hi = (this.events.get(table) ?? [])
        .filter((r) => r.persistence_id === valuesArray[0])
        .reduce((map, r) => Math.max(map, r.sequence_nr), 0);
      return [{ hi: BigInt(hi) }];
    }

    // ---- meta (compaction high-water mark) ----
    if (/^INSERT INTO \w+\s*\(persistence_id, deleted_to\)/i.test(sql)) {
      const table = tableFrom(sql, 'INTO');
      const map = this.meta.get(table) ?? (this.meta.set(table, new Map()), this.meta.get(table)!);
      const [persistence_id, deletedTo] = valuesArray as [string, number];
      // ON DUPLICATE KEY UPDATE deleted_to = GREATEST(existing, incoming)
      map.set(persistence_id, Math.max(map.get(persistence_id) ?? 0, deletedTo));
      return ok(1);
    }
    if (/^SELECT COALESCE\(deleted_to, 0\) AS d FROM/i.test(sql)) {
      const table = tableFrom(sql, 'FROM');
      const value = this.meta.get(table)?.get(valuesArray[0] as string);
      return value === undefined ? [] : [{ d: BigInt(value) }];
    }

    if (/^INSERT INTO \w+\s*\(persistence_id, sequence_nr, payload, tags, timestamp\)/i.test(sql)) {
      const table = tableFrom(sql, 'INTO');
      const arr = this.events.get(table) ?? (this.events.set(table, []), this.events.get(table)!);
      const [persistence_id, sequence_nr, payload, tags, timestamp] = valuesArray as [
        string,
        number,
        string,
        string | null,
        number,
      ];
      if (arr.some((r) => r.persistence_id === persistence_id && r.sequence_nr === sequence_nr)) {
        throw new MariaDbDupError(`duplicate (${persistence_id}, ${sequence_nr})`);
      }
      arr.push({ persistence_id, sequence_nr, payload, tags, timestamp });
      return ok(1);
    }

    if (/^INSERT IGNORE INTO \w+\s*\(persistence_id, sequence_nr, tag, timestamp\)/i.test(sql)) {
      const table = tableFrom(sql, 'INTO');
      const arr = this.tags.get(table) ?? (this.tags.set(table, []), this.tags.get(table)!);
      const [persistence_id, sequence_nr, tag, timestamp] = valuesArray as [string, number, string, number];
      const dup = arr.some(
        (r) => r.tag === tag && r.timestamp === timestamp && r.persistence_id === persistence_id && r.sequence_nr === sequence_nr,
      );
      if (!dup) arr.push({ persistence_id, sequence_nr, tag, timestamp });
      return ok(dup ? 0 : 1);
    }

    if (/^SELECT persistence_id, sequence_nr, payload, tags, timestamp FROM/i.test(sql)) {
      const table = tableFrom(sql, 'FROM');
      const hasUpper = sql.includes('sequence_nr <= ?');
      const [persistenceId, from, to] = valuesArray as [string, number, number?];
      const rows: MariaDbRow[] = (this.events.get(table) ?? [])
        .filter(
          (r) => r.persistence_id === persistenceId && r.sequence_nr >= from && (!hasUpper || r.sequence_nr <= (to as number)),
        )
        .sort((a, b) => a.sequence_nr - b.sequence_nr)
        .map((r) => ({ ...r, sequence_nr: BigInt(r.sequence_nr), timestamp: BigInt(r.timestamp) }));
      return rows;
    }

    // #391 — the indexed tag query's JOIN against the tags table.  The statement
    // is byte-identical to the one FakePgPool answers apart from the
    // placeholders, which is why the emulation is shared.
    if (isTagJoinQuery(sql)) {
      return runTagJoinQuery(
        sql,
        valuesArray,
        (table) => this.tags.get(table) ?? [],
        (table) => this.events.get(table) ?? [],
      ).map((r) => ({ ...r, sequence_nr: BigInt(r.sequence_nr), timestamp: BigInt(r.timestamp) }));
    }

    if (/^SELECT DISTINCT persistence_id FROM/i.test(sql)) {
      const table = tableFrom(sql, 'FROM');
      const distinct = [...new Set((this.events.get(table) ?? []).map((r) => r.persistence_id))];
      return pagePersistenceIds(sql, distinct, valuesArray).map((persistence_id) => ({ persistence_id }));
    }

    if (/^DELETE FROM/i.test(sql)) {
      const table = tableFrom(sql, 'FROM');
      if (/sequence_nr <= \?/i.test(sql)) {
        const [persistenceId, toSeq] = valuesArray as [string, number];
        const tagArr = this.tags.get(table);
        if (tagArr)
          this.tags.set(
            table,
            tagArr.filter((r) => !(r.persistence_id === persistenceId && r.sequence_nr <= toSeq)),
          );
        const evArr = this.events.get(table);
        if (evArr)
          this.events.set(
            table,
            evArr.filter((r) => !(r.persistence_id === persistenceId && r.sequence_nr <= toSeq)),
          );
        const snapArr = this.snaps.get(table);
        if (snapArr)
          this.snaps.set(
            table,
            snapArr.filter((r) => !(r.persistence_id === persistenceId && r.sequence_nr <= toSeq)),
          );
        return ok(0);
      }
      if (/NOT IN/i.test(sql)) {
        const [persistenceId, , keepN] = valuesArray as [string, string, number];
        const arr = (this.snaps.get(table) ?? [])
          .filter((r) => r.persistence_id === persistenceId)
          .sort((a, b) => b.sequence_nr - a.sequence_nr);
        const keep = new Set(arr.slice(0, keepN).map((r) => r.sequence_nr));
        this.snaps.set(
          table,
          (this.snaps.get(table) ?? []).filter((r) => r.persistence_id !== persistenceId || keep.has(r.sequence_nr)),
        );
        return ok(0);
      }
      const st = this.states.get(table);
      if (st) st.delete(valuesArray[0] as string);
      return ok(0);
    }

    // ---- snapshots ----
    if (/^INSERT INTO \w+\s*\(persistence_id, sequence_nr, payload, timestamp\)/i.test(sql)) {
      const table = tableFrom(sql, 'INTO');
      const arr = this.snaps.get(table) ?? (this.snaps.set(table, []), this.snaps.get(table)!);
      const [persistence_id, sequence_nr, payload, timestamp] = valuesArray as [string, number, string, number];
      const existing = arr.find((r) => r.persistence_id === persistence_id && r.sequence_nr === sequence_nr);
      if (existing) {
        existing.payload = payload;
        existing.timestamp = timestamp;
        return ok(2);
      } // ON DUPLICATE KEY UPDATE
      arr.push({ persistence_id, sequence_nr, payload, timestamp });
      return ok(1);
    }
    if (/^SELECT persistence_id, sequence_nr, payload, timestamp FROM/i.test(sql)) {
      const table = tableFrom(sql, 'FROM');
      const before = sql.includes('sequence_nr < ?');
      const [persistenceId, seq] = valuesArray as [string, number?];
      const rows = (this.snaps.get(table) ?? [])
        .filter((r) => r.persistence_id === persistenceId && (!before || r.sequence_nr < (seq as number)))
        .sort((a, b) => b.sequence_nr - a.sequence_nr);
      const row = rows[0];
      return row ? [{ ...row, sequence_nr: BigInt(row.sequence_nr), timestamp: BigInt(row.timestamp) }] : [];
    }

    // ---- durable_state ----
    if (/^INSERT INTO \w+\s*\(persistence_id, revision, payload, timestamp\)/i.test(sql)) {
      const table = tableFrom(sql, 'INTO');
      const st = this.states.get(table) ?? (this.states.set(table, new Map()), this.states.get(table)!);
      const [persistence_id, revision, payload, timestamp] = valuesArray as [string, number, string, number];
      if (st.has(persistence_id)) throw new MariaDbDupError(`duplicate key ${persistence_id}`);
      st.set(persistence_id, { persistence_id, revision, payload, timestamp });
      return ok(1);
    }
    if (/^UPDATE \w+ SET revision/i.test(sql)) {
      const table = tableFrom(sql, 'UPDATE');
      const st = this.states.get(table) ?? new Map<string, StateRow>();
      const [revision, payload, timestamp, persistence_id, expected] = valuesArray as [number, string, number, string, number];
      const cur = st.get(persistence_id);
      if (!cur || cur.revision !== expected) return ok(0);
      st.set(persistence_id, { persistence_id, revision, payload, timestamp });
      return ok(1);
    }
    if (/^SELECT revision, payload, timestamp FROM/i.test(sql)) {
      const table = tableFrom(sql, 'FROM');
      const cur = this.states.get(table)?.get(valuesArray[0] as string);
      return cur ? [{ revision: BigInt(cur.revision), payload: cur.payload, timestamp: BigInt(cur.timestamp) }] : [];
    }
    if (/^SELECT revision FROM/i.test(sql)) {
      const table = tableFrom(sql, 'FROM');
      const cur = this.states.get(table)?.get(valuesArray[0] as string);
      return cur ? [{ revision: BigInt(cur.revision) }] : [];
    }

    throw new Error(`FakeMariaDbPool: unrecognised statement: ${sql}`);
  }

  /**
   * Remember what collation each column of a `CREATE TABLE` was declared with,
   * so the catalogue read above answers what a server would.  A character
   * column with no `COLLATE` clause inherits the (folding) server default;
   * everything else has no collation at all.
   */
  private recordCollations(table: string, sql: string): void {
    // `IF NOT EXISTS` is a no-op on a table that already exists — which is
    // exactly the #707 trap the advisory reports, so the fake has to model it:
    // a table created before the pin keeps the collation it was created with,
    // however often the store re-issues its DDL.
    if (this.collations.has(table)) return;
    const declared = new Map<string, string | null>();
    for (const [, column, collation] of sql.matchAll(CHARACTER_COLUMNS)) {
      declared.set(column!, collation ?? SERVER_DEFAULT_COLLATION);
    }
    for (const [, column] of sql.matchAll(NON_CHARACTER_COLUMNS)) declared.set(column!, null);
    this.collations.set(table, declared);
  }

  async getConnection(): Promise<MariaDbConnectionLike> {
    const self = this;
    return {
      query: (text: string, values?: ReadonlyArray<unknown>) => self.query(text, values),
      beginTransaction: async () => {
        /* no-op */
      },
      commit: async () => {
        /* no-op */
      },
      rollback: async () => {
        /* no-op */
      },
      release: () => {
        /* no-op */
      },
    };
  }

  async end(): Promise<void> {
    this.ended = true;
  }
}
