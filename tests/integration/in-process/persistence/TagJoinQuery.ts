/**
 * Shared by `FakePgPool` and `FakeMariaDbPool` so the indexed tag query
 * `RelationalQuery` emits (#391) behaves identically in both — which is the
 * point of the statement being dialect-neutral in the first place.  Only the
 * placeholder spelling differs between the two, and that is exactly what these
 * matchers ignore.
 *
 * **What this does not model, deliberately.**  It is a join, not a database.
 * Two divergences from a real server are worth knowing before reading a green
 * test as proof:
 *
 *   - **Collation.**  Tags are compared with JavaScript `===`, i.e. case- and
 *     accent-sensitively.  Since #707 the dialects pin a binary collation on
 *     `tag`, so that is what a table they created does too — but the fake
 *     agrees with the DDL by coincidence, not by construction: it never reads
 *     the collation, so it would keep agreeing if the clause were dropped.
 *     Two real servers still diverge from it — one whose table predates the
 *     pin, and `utf8mb4_bin` itself, which is PAD SPACE and so still equates
 *     `'order '` with `'order'`.  Neither is visible in the results —
 *     `RelationalQuery` re-checks every row against the events table's CSV
 *     `tags` column — but both are real, and only the live Docker suite can
 *     see them.
 *   - **Query planning.**  Nothing here proves the server *uses* the tags
 *     primary key rather than scanning.  What the fast suite can assert is that
 *     the JOIN was issued at all instead of the journal-walking fallback, and
 *     the tests do assert exactly that, on the pool's statement log.
 */

/** A row of the tags join table, as both fakes store it. */
export type TagIndexRow = {
  persistence_id: string;
  sequence_nr: number;
  tag: string;
  timestamp: number;
};

/** A row of the events table, as both fakes store it. */
export type JoinedEventRow = {
  persistence_id: string;
  sequence_nr: number;
  payload: string;
  tags: string | null;
  timestamp: number;
};

/**
 * The statement shape `RelationalQuery` builds, in either dialect.  Anchored on
 * the `e.`-qualified select list so it cannot be confused with the journal's own
 * unqualified `SELECT persistence_id, sequence_nr, payload, tags, timestamp`,
 * which both fakes already answer with a per-persistence-id read.
 */
const TAG_JOIN_PATTERN =
  /^SELECT (DISTINCT )?e\.persistence_id, e\.sequence_nr, e\.payload, e\.tags, e\.timestamp FROM (\w+) t JOIN (\w+) e ON /i;

/** True when `sql` is the indexed tag query rather than one of the journal's own. */
export function isTagJoinQuery(sql: string): boolean {
  return TAG_JOIN_PATTERN.test(sql);
}

/**
 * Answer the indexed tag query against in-memory row arrays.
 *
 * `tagRowsOf` / `eventRowsOf` are passed rather than the arrays themselves
 * because each fake keys its storage by table name, and the table names are in
 * the statement — which is what keeps a configured `eventsTable` working here
 * the same way it works everywhere else in these fakes.
 */
export function runTagJoinQuery(
  sql: string,
  parameters: ReadonlyArray<unknown>,
  tagRowsOf: (table: string) => ReadonlyArray<TagIndexRow>,
  eventRowsOf: (table: string) => ReadonlyArray<JoinedEventRow>,
): JoinedEventRow[] {
  const match = TAG_JOIN_PATTERN.exec(sql);
  if (match === null) throw new Error(`runTagJoinQuery: not a tag-join statement: ${sql}`);
  const distinct = match[1] !== undefined;
  const tagsTable = match[2]!;
  const eventsTable = match[3]!;

  // `IN (…)` carries one placeholder per tag and the timestamp bound last; the
  // single-tag form is just the arity-1 case with a different operator.
  const inList = /WHERE t\.tag IN \(([^)]*)\)/i.exec(sql);
  const tagCount = inList === null ? 1 : inList[1]!.split(',').length;
  const wanted = new Set(parameters.slice(0, tagCount).map(String));
  const fromTimestamp = Number(parameters[tagCount]);

  const events = eventRowsOf(eventsTable);
  const joined: JoinedEventRow[] = [];
  const seen = new Set<string>();
  for (const tagRow of tagRowsOf(tagsTable)) {
    if (!wanted.has(tagRow.tag)) continue;
    if (tagRow.timestamp < fromTimestamp) continue;
    const event = events.find((row) => row.persistence_id === tagRow.persistence_id && row.sequence_nr === tagRow.sequence_nr);
    // An inner join drops a tag row whose event is gone.  `RelationalJournal`
    // deletes tags before events precisely so this window cannot lose an event.
    if (event === undefined) continue;
    // The key below separates the two columns with NUL, because it is the one
    // character a persistence id cannot contain (`assertValidPersistenceId`
    // refuses every C0 byte) — so `('a1', 2)` and `('a', 12)` cannot
    // concatenate into the same key.  It is written as an escape and not as
    // the byte: a literal NUL here made git report the whole file as
    // `Binary files … differ`, which is how a comment-only change to it once
    // shipped with no reviewable diff (#1508).
    if (distinct) {
      const key = `${event.persistence_id}\u0000${event.sequence_nr}`;
      if (seen.has(key)) continue;
      seen.add(key);
    }
    joined.push({ ...event });
  }

  joined.sort(
    (a, b) =>
      a.timestamp - b.timestamp
      || (a.persistence_id < b.persistence_id ? -1 : a.persistence_id > b.persistence_id ? 1 : 0)
      || a.sequence_nr - b.sequence_nr,
  );
  return joined;
}
