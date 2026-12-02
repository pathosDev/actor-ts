/**
 * What a node remembers of the clusters it has belonged to (#1549).
 *
 * `new-cluster-enabled = off` stops a node from founding a cluster, but only
 * once a deployment remembered to set it, and only on nodes that read the
 * changed configuration.  Formation memory closes the gap from the node's own
 * side: the first time it is `up` in a cluster, founded or joined, it writes a
 * record to a store of its own, and a later start that finds that record and
 * nobody to join refuses to found a new cluster — with
 * {@link NewClusterRefusedError} — instead of coming up as a cluster of one
 * beside the one it used to be part of.
 *
 * A `DurableStateStore` rather than DistributedData: replicated data is held
 * in memory and is empty on exactly the node about to form the second
 * cluster.  A node-local store — the SQLite one on the pod's volume — is what
 * a restarted former member still has.
 */
import type { DurableStateStore } from '../../persistence/DurableStateStore.js';

/** The record a node keeps once it has been a member. */
export type FormationRecord = {
  /**
   * How many clusters this node has founded under this system name.  Zero for
   * a node that only ever joined one; raised by one each time it self-elects,
   * so a founding that the override let through shows as a new epoch.
   */
  readonly epoch: number;
  /** When the cluster this node last belonged to was formed, as far as it saw — wall-clock milliseconds. */
  readonly formedAt: number;
  /**
   * The node that formed it: this node after a self-election, otherwise the
   * leader at the moment this node came up — the oldest member it could see.
   */
  readonly formedBy: string;
  /** When this node last came up as a member, wall-clock milliseconds. */
  readonly lastMembershipAt: number;
};

/**
 * Thrown by `bootstrapCluster` when the node remembers a cluster, finds nobody
 * to join, and was not told it may found a new one.  The system is shut down
 * before it is thrown, as for every refused bootstrap.
 */
export class NewClusterRefusedError extends Error {
  constructor(
    /** The system name the record is kept under. */
    readonly systemName: string,
    /** What the node remembered. */
    readonly remembered: FormationRecord,
    allowKey: string,
  ) {
    super(
      `bootstrap: this node has been a member of cluster "${systemName}" (formed by ${remembered.formedBy}, `
        + `last up ${new Date(remembered.lastMembershipAt).toISOString()}) and found nobody to join — refusing to `
        + 'form a new cluster beside it.  If the old cluster is really gone and a new one is wanted, start this '
        + `node once with ${allowKey} = on.`,
    );
    this.name = 'NewClusterRefusedError';
  }
}

/** The persistence id a system's formation record is stored under. */
export function formationPersistenceId(systemName: string): string {
  return `cluster-bootstrap|${systemName}`;
}

/** One system's formation record in one store. */
export class FormationMemory {
  private revision = 0;

  constructor(
    private readonly store: DurableStateStore,
    private readonly systemName: string,
  ) {}

  /** The record, or `null` when this node has never been a member. */
  async read(): Promise<FormationRecord | null> {
    const loaded = await this.store.load<FormationRecord>(formationPersistenceId(this.systemName));
    if (!loaded.isSome()) {
      this.revision = 0;
      return null;
    }
    const record = loaded.value;
    this.revision = record.revision;
    return record.state;
  }

  /**
   * Record that this node is up in a cluster.  `selfElected` says whether it
   * founded it; `formedBy` names the founder otherwise.  Answers the record
   * written.
   */
  async rememberMembership(args: {
    readonly previous: FormationRecord | null;
    readonly selfElected: boolean;
    readonly selfAddress: string;
    readonly formedBy: string;
    readonly now: number;
  }): Promise<FormationRecord> {
    const { previous, selfElected, now } = args;
    const record: FormationRecord = selfElected
      ? { epoch: (previous?.epoch ?? 0) + 1, formedAt: now, formedBy: args.selfAddress, lastMembershipAt: now }
      : {
          epoch: previous?.epoch ?? 0,
          // A rejoin of the cluster it already knew keeps that cluster's formation.
          formedAt: previous !== null && previous.formedBy === args.formedBy ? previous.formedAt : now,
          formedBy: args.formedBy,
          lastMembershipAt: now,
        };
    const written = await this.store.upsert(formationPersistenceId(this.systemName), this.revision, record);
    this.revision = written.revision;
    return record;
  }
}
