/**
 * Narrow interface over the subset of the DataStax `cassandra-driver` API
 * that the journal, the snapshot store and the sharding remember-entities
 * store actually use.  Kept separate so tests can supply an in-memory
 * stand-in without pulling in the real driver, and so the driver itself
 * stays an *optional* peer dependency.
 */
import { lazyImportModule } from '../../util/LazyImport.js';
import { DEFAULT_CASSANDRA_REPLICATION_CLASS, DEFAULT_CASSANDRA_REPLICATION_FACTOR } from '../Constants.js';
import { assertSafeIdentifier } from '../storage/SqlIdentifier.js';

export type CassandraRowResult = {
  readonly rows: Array<Record<string, unknown>>;
};

export type CassandraBatchQuery = {
  readonly query: string;
  readonly params?: ReadonlyArray<unknown>;
};

export interface CassandraClientLike {
  connect(): Promise<void>;
  shutdown(): Promise<void>;
  execute(
    query: string,
    params?: ReadonlyArray<unknown>,
    options?: { prepare?: boolean; consistency?: number; serialConsistency?: number },
  ): Promise<CassandraRowResult>;
  batch(
    queries: ReadonlyArray<CassandraBatchQuery>,
    options?: { prepare?: boolean; logged?: boolean; consistency?: number },
  ): Promise<void>;
}

export type CassandraConnection = {
  /** Node(s) to seed the cluster topology from. */
  readonly contactPoints: ReadonlyArray<string>;
  /**
   * Local DC — required for DCAwareRoundRobinPolicy.  Defaults to `datacenter1`
   * (`DEFAULT_CASSANDRA_LOCAL_DATA_CENTER`).
   */
  readonly localDataCenter?: string;
  /**
   * Keyspace that qualifies every statement (`keyspace.table`); the client is
   * never bound to it with `USE`.  Must already exist, or pass
   * `autoCreateKeyspace: true`.
   */
  readonly keyspace: string;
  /** Optional username/password for PLAIN auth. */
  readonly credentials?: { username: string; password: string };
  /** Port — defaults to 9042 (`DEFAULT_CASSANDRA_PORT`). */
  readonly port?: number;
  /**
   * If true, create the keyspace on startup — `SimpleStrategy` at replication
   * factor 1 unless `replication` says otherwise.  Dev-friendly default.
   */
  readonly autoCreateKeyspace?: boolean;
  /** Replication options used by autoCreateKeyspace.  Ignored otherwise. */
  readonly replication?: {
    /** Default `SimpleStrategy` (`DEFAULT_CASSANDRA_REPLICATION_CLASS`). */
    readonly class?: 'SimpleStrategy' | 'NetworkTopologyStrategy';
    /** For SimpleStrategy only.  Default 1 (`DEFAULT_CASSANDRA_REPLICATION_FACTOR`). */
    readonly replicationFactor?: number;
    /** For NetworkTopologyStrategy, map of DC → replication factor. */
    readonly dataCenters?: Readonly<Record<string, number>>;
  };
  /**
   * CQL consistency level to use for all reads and writes.  Pass the numeric
   * value from `cassandra-driver`'s `types.consistencies` — `LOCAL_QUORUM` (6)
   * is the level to reach for on a multi-DC keyspace.
   *
   * **Unset, the level is the driver's**, not the framework's: all three
   * stores built on this connection — the journal, the snapshot store and the
   * remember-entities store — branch on the field being absent and send no
   * `consistency` at all, so `cassandra-driver`'s own default applies.  That
   * is deliberate and is why `reference.conf` publishes the key as a
   * *comment* rather than a value (#872) — a published number would pin a
   * level nothing here chose.  The remember-entities store has no key there
   * at all: nothing builds it from config, so its level arrives only through
   * its options (#1491).
   */
  readonly consistency?: number;
};

/**
 * CQL port a Cassandra or Scylla node listens on when nothing named one, and
 * the data center `DCAwareRoundRobinPolicy` treats as local.
 *
 * Both live here rather than beside one options type because they are
 * defaults of {@link CassandraConnection}, which the journal's, the snapshot
 * store's and the remember-entities store's option families all extend — and
 * because {@link createCassandraClient} below is the single place either is
 * read.  Same placement and same argument as `DEFAULT_MONGO_DATABASE` in
 * `MongoClient.ts` and `DEFAULT_D1_BASE_URL` in `D1Client.ts`.
 *
 * `9042` is Cassandra's registered CQL native-transport port and `datacenter1`
 * is the name a single-node `cassandra.yaml` ships with, so both are the value
 * a local cluster answers on rather than a tuning choice.  `reference.conf`
 * publishes them under both Cassandra blocks (#872).
 */
export const DEFAULT_CASSANDRA_PORT = 9042;
export const DEFAULT_CASSANDRA_LOCAL_DATA_CENTER = 'datacenter1';

/**
 * Side table an indexed `eventsByTag` query reads when nothing named one.
 *
 * Lives beside {@link tagIndexDdl} rather than in `CassandraJournalOptions.ts`
 * with the journal's other table names because the DDL helper is a second read
 * site — it is exported for operators applying the schema by hand, and it is
 * called without a table name — so a constant in the options file would have to
 * be imported *back* into this one, against the direction every other
 * `XxxClient.ts` edge runs.
 */
export const DEFAULT_CASSANDRA_TAG_INDEX_TABLE = 'events_by_tag';

/**
 * DDL for the `events_by_tag` side table populated by `CassandraJournal`
 * when `useTagIndex` is set (#44).  Returned as a runnable CQL string
 * so operators applying the schema by hand (or running migrations on
 * pre-existing keyspaces) can reuse the journal's exact shape.
 *
 * `keyspace` and `tagIndexTable` default to the journal's own defaults
 * — pass them explicitly if you've customised either.
 *
 * Both are interpolated as CQL identifiers, which cannot be bound, so both
 * are validated first (security audit #616) — the guard the journal's own
 * `qualified()` has always applied, now also on the exported helper.
 */
export function tagIndexDdl(args: { readonly keyspace: string; readonly tagIndexTable?: string }): string {
  const table = args.tagIndexTable ?? DEFAULT_CASSANDRA_TAG_INDEX_TABLE;
  return (
    `CREATE TABLE IF NOT EXISTS ${assertSafeIdentifier(args.keyspace, 'keyspace')}`
    + `.${assertSafeIdentifier(table, 'tag index table')} (`
    + ` tag text,`
    + ` timestamp bigint,`
    + ` persistence_id text,`
    + ` sequence_nr bigint,`
    + ` payload text,`
    + ` tags set<text>,`
    + ` PRIMARY KEY ((tag), timestamp, persistence_id, sequence_nr)`
    + ` ) WITH CLUSTERING ORDER BY (timestamp ASC, persistence_id ASC, sequence_nr ASC)`
  );
}

/**
 * Escape a CQL string literal by doubling every single quote — the only
 * escape CQL defines inside `'…'`.
 *
 * Data-center names land in the replication map as `text` *values*, not as
 * identifiers, so {@link assertSafeIdentifier} is the wrong guard for them:
 * its charset rejects the hyphen that `Ec2Snitch`-derived names carry by
 * default (`us-east`, `eu-west-1`).  Escaping keeps those working while
 * closing the injection path a name containing a quote would open.
 */
function escapeCqlStringLiteral(value: string): string {
  return value.replaceAll("'", "''");
}

/**
 * Narrow a replication factor to an integer before it is spliced into CQL.
 *
 * Numbers are not bindable in DDL either, so the factor is concatenated in
 * verbatim.  TypeScript types both `dataCenters` values and
 * `replicationFactor` as `number`, which makes this look like dead code — it
 * is not: the connection object is routinely assembled from environment
 * variables or a parsed JSON/values file, where nothing enforces the declared
 * type.  Hence the check is written over `unknown`.  Zero is accepted on
 * purpose — a `NetworkTopologyStrategy` map may legitimately list a data
 * center with no replicas.
 */
function assertReplicationFactor(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`invalid ${what} ${JSON.stringify(value)} — must be a non-negative integer`);
  }
  return value;
}

/**
 * Build the default keyspace-bootstrap statement — used by autoCreateKeyspace.
 *
 * Runs *before* the store's own `qualified()` guard (CassandraJournal and
 * CassandraSnapshotStore both call this from `doStart()` ahead of
 * `ensureTables()`), and `CassandraRememberEntitiesStore.start()` calls it
 * with no guard of its own at all — so a hostile keyspace would otherwise
 * reach the cluster inside one `CREATE KEYSPACE` before anything rejected it
 * (security audit #616).  Validate here, at the choke point.
 *
 * A `NetworkTopologyStrategy` with no data center is refused here too, by
 * name, for code and config alike: rendered, it is a statement with a trailing
 * comma and no replica map, which Cassandra rejects with a syntax error that
 * names nothing the operator set.  Here rather than in the config reader,
 * which only reads what the block says.
 */
export function keyspaceDdl(connection: CassandraConnection): string {
  const keyspace = assertSafeIdentifier(connection.keyspace, 'keyspace');
  const replicationClass = connection.replication?.class ?? DEFAULT_CASSANDRA_REPLICATION_CLASS;
  if (replicationClass === 'NetworkTopologyStrategy') {
    const dataCenters = connection.replication?.dataCenters ?? {};
    if (Object.keys(dataCenters).length === 0) {
      throw new Error(
        `keyspace ${keyspace}: NetworkTopologyStrategy needs at least one data center — set `
          + 'replication.dataCenters (replication.data-centers in HOCON); with none the CREATE KEYSPACE '
          + 'statement is not valid CQL',
      );
    }
    const pairs = Object.entries(dataCenters)
      .map(([dataCenter, replicationFactor]) => {
        const replicas = assertReplicationFactor(
          replicationFactor,
          `replication factor for data center ${JSON.stringify(dataCenter)}`,
        );
        return `'${escapeCqlStringLiteral(dataCenter)}': ${replicas}`;
      })
      .join(', ');
    return `CREATE KEYSPACE IF NOT EXISTS ${keyspace} WITH replication = { 'class': 'NetworkTopologyStrategy', ${pairs} }`;
  }
  const replicationFactor = assertReplicationFactor(
    connection.replication?.replicationFactor ?? DEFAULT_CASSANDRA_REPLICATION_FACTOR,
    'replicationFactor',
  );
  return `CREATE KEYSPACE IF NOT EXISTS ${keyspace} WITH replication = { 'class': 'SimpleStrategy', 'replication_factor': ${replicationFactor} }`;
}

/**
 * Dynamically import the official DataStax driver and construct a client.
 * Kept behind `await` so the import only happens when the user actually
 * creates a Cassandra journal.  If the user constructs their own client
 * elsewhere they can bypass this entirely.
 */
export async function createCassandraClient(connection: CassandraConnection): Promise<CassandraClientLike> {
  /**
   * The module shape the lazy import is cast to.
   *
   * `FakeCassandraClient` satisfies it by construction, so no suite under
   * `bun test` would notice a renamed `Client` export — it would break on
   * first connect with everything still green. What checks it is the live
   * suite, `tests/integration/brokers/cassandra/`, which installs the real
   * driver from `tests/integration/brokers/package.json` and asserts this
   * shape against it in `scenarios/01-driver-shape.ts`, down to the
   * `[applied]` marker `CassandraJournal.executeConditional` decodes.
   *
   * It has to be checked there rather than by a real-module import in
   * `tests/unit/ci/OptionalPeerModuleShapes.test.ts`, because the driver
   * cannot be a root devDependency: 4.9.0 hard-pins `adm-zip: ~0.5.10` and
   * GHSA-xcpc-8h2w-3j85 is fixed only in 0.6.0, so a root entry turns
   * `bun run lint:audit` red. The brokers manifest is absent from the root
   * `node_modules` by design, which keeps that closure out of the audit's
   * surface without suppressing anything. #676.
   *
   * Measured against `cassandra-driver` 4.9.0, three divergences remain. All
   * three are this stub being *looser* than the module, none is reachable
   * from the call sites here, and each would need the exported
   * {@link CassandraClientLike} and every fake implementing it to move with
   * it — so they are recorded rather than fixed in passing:
   *
   *   - `Client`'s real constructor takes `DseClientOptions`, not `unknown`,
   *     so the option bag assembled below is type-checked by nothing;
   *   - `Client.batch` takes a *mutable* `Array`, so the `ReadonlyArray` this
   *     stub promises is not in fact accepted (`append` passes a mutable one);
   *   - `Client.batch` resolves a `ResultSet`, not `void` — every caller here
   *     discards it.
   *
   * A `type` and not an `interface`, deliberately: `Client` is a
   * constructor-typed *property*, which AGENTS.md exempts from the
   * function-head rule, and every sibling module stub in `src/` is written
   * the same way (`PgModule`, `MongoModule`, `DynamoDbSdkModule`,
   * `MsSqlModule`, `S3SdkModule`, `GrpcModule`, `PromClientLike`). A bare
   * construct signature — `interface X { new (…): Y }`, as in
   * `tests/unit/cluster/ClusterTlsStartupWarning.test.ts` — is the shape that
   * takes an `interface`.
   */
  type CassandraDriver = {
    Client: new (
      options: unknown,
    ) => CassandraClientLike & {
      connect(): Promise<void>;
    };
  };
  // `cassandra-driver` is an OPTIONAL peer dependency — lazy-imported through
  // the shared helper so the missing-dependency message matches the other
  // backends (Postgres/MariaDB) instead of hand-rolling its own wording.
  const driver = await lazyImportModule<CassandraDriver>('cassandra-driver', {
    context: 'The Cassandra/ScyllaDB persistence backends',
    installHint: 'npm install cassandra-driver',
  });
  const options: Record<string, unknown> = {
    contactPoints: connection.contactPoints,
    localDataCenter: connection.localDataCenter ?? DEFAULT_CASSANDRA_LOCAL_DATA_CENTER,
    protocolOptions: { port: connection.port ?? DEFAULT_CASSANDRA_PORT },
  };
  if (connection.credentials) options.credentials = connection.credentials;
  // We deliberately don't set `keyspace` here — we may need to CREATE it first.
  const client = new driver.Client(options);
  return client;
}
