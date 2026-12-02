import { Member } from './Member.js';
import type { NodeAddress } from './NodeAddress.js';
import type { Option } from '../util/Option.js';
import { markFrameworkMessage } from '../util/FrameworkMessage.js';

/* -------------------------------- Self events ------------------------------ */

/** Fired on the local node when its own member transitions to Up. */
export class SelfUp {
  constructor(public readonly member: Member) {}
}

/**
 * Fired on the local node when its own member has been removed.
 * After this event fires, the local cluster instance is effectively
 * dead — call `system.terminate()` to clean up.  The tombstone
 * behaviour described on {@link MemberRemoved} also applies: peers
 * keep this node's address as a `removed` tombstone until their
 * `tombstoneTtlMs` (default 24 h) expires (#75).
 */
export class SelfRemoved {
  constructor(public readonly member: Member) {}
}

/** Fired on the local node when the cluster leader has changed. */
export class LeaderChanged {
  constructor(public readonly leader: Option<Member>) {}
}

/* --------------------------- Subscription snapshot ------------------------- */

/**
 * The cluster as it stands at the moment of subscription — the single event a
 * `replayMode: 'snapshot'` subscriber receives before the live stream starts
 * (#161).
 *
 * The other replay form (`'events'`, still the default) states the same
 * membership as the events that would have produced it: one `MemberJoined` per
 * member plus the status event each has already reached.  That form suits a
 * listener that only reacts to deltas, because it needs no separate
 * initial-state branch; it costs one callback per member, and it never says
 * where the replay ends.  This one is the opposite trade, and the reason it
 * exists.
 *
 * `unreachable` is a **subset** of `members`, not a disjoint set: an
 * unreachable peer is still a member, and excluding it would make
 * `members.length` mean something different depending on the cluster's health.
 *
 * There is no `seenBy`.  Akka's is the set of members that have observed the
 * current gossip version, which presumes a versioned whole; gossip here merges
 * member records individually, so there is no such version to have been seen.
 *
 * Never published on the event stream: it describes one subscriber's starting
 * point, not something that happened to the cluster.
 */
export class CurrentClusterState {
  constructor(
    /** Every current member — tombstones excluded — in address order. */
    public readonly members: ReadonlyArray<Member>,
    /** The members of {@link members} whose status is `unreachable`. */
    public readonly unreachable: ReadonlyArray<Member>,
    public readonly leader: Option<Member>,
  ) {}
}

/* ------------------------------- Member events ----------------------------- */

/** A member was added to the cluster (first time we see it). */
export class MemberJoined {
  constructor(public readonly member: Member) {}
}

/** A member transitioned to the Up state and is ready to receive work. */
export class MemberUp {
  constructor(public readonly member: Member) {}
}

/** A joining member has been tentatively upgraded to WeaklyUp. */
export class MemberWeaklyUp {
  constructor(public readonly member: Member) {}
}

/** Heartbeats have been missed; the member may still come back. */
export class MemberUnreachable {
  constructor(public readonly member: Member) {}
}

/** Previously-unreachable member responded again. */
export class MemberReachable {
  constructor(public readonly member: Member) {}
}

/**
 * This node's own failure detector changed its verdict about one peer (#161).
 *
 * Two things separate it from {@link MemberUnreachable} / {@link
 * MemberReachable}, and both matter when the question is *what can this node
 * actually see*:
 *
 * - **It is always a local observation.**  Member status travels in gossip, so
 *   `MemberUnreachable` also fires for a peer that *someone else* has stopped
 *   hearing from while this node's own heartbeats to it arrive normally.
 * - **It does not depend on the member's status.**  `MemberUnreachable` is
 *   only emitted for a member that was `up`; a peer that falls silent while
 *   `joining`, `weakly-up` or `leaving` produces no reachability event at all,
 *   it simply gets downed later.
 *
 * Emitted on transition only, and never for a peer that has been healthy since
 * this node first saw it — the interesting edges are the fall and every
 * recovery after it.  The verdict is recomputed once per detector tick
 * (`heartbeatIntervalMs`) and turns negative at `unreachableAfterMs`, so this
 * fires well ahead of any downing decision.
 *
 * The edges belong to one run of the peer (#1100).  A peer that is downed and
 * removed takes its verdict with it, and the run that comes back at its address
 * starts healthy and is silent until it falls silent itself — a re-incarnation
 * is not a recovery.  A per-peer gauge driven by this event therefore also
 * needs `MemberRemoved` and `MemberUp`; the failure-detector page shows how.
 *
 * It carries no observer set.  *"Which other nodes also cannot reach X"* would
 * need an observer→subject table on the wire, and gossip carries a flat member
 * list — see #161 for the follow-up that would have to add one.
 */
export class ReachabilityChanged {
  constructor(
    public readonly address: NodeAddress,
    /** `true` when the detector has started hearing from the peer again. */
    public readonly reachable: boolean,
  ) {}
}

/** Confirmed down — taken out of the cluster and shards re-assigned. */
export class MemberDown {
  constructor(public readonly member: Member) {}
}

/** Member is leaving gracefully (after calling cluster.leave()). */
export class MemberLeft {
  constructor(public readonly member: Member) {}
}

/**
 * Member removed from the cluster.  Fires on two distinct paths:
 *
 *   - **Definitive removal** — `handleLeave` (peer sent `leave`)
 *     and `evaluateDowning` (force-down via a `DowningProvider`)
 *     mark the address as a **tombstone**: the entry stays in the
 *     local `members` map with `status === 'removed'` and a
 *     `removedAt` timestamp, so stale gossip from a slow peer
 *     can't resurrect the address.  The tombstone is reclaimed
 *     by `tombstonePruneTick` once `tombstoneTtlMs` (default 24 h)
 *     has elapsed — see #75 for the full lifecycle.
 *   - **FD-driven** — the failure detector's elapsed-time
 *     `unreachable → down → removed` cascade, which runs when no
 *     downing provider is configured and
 *     `failure-detector.auto-down = on`, the default (#1426).  It leaves a
 *     tombstone like the paths above, so a peer that still carries the
 *     member cannot gossip it back (#1834).
 *
 * Public APIs (`getMembers`, `upMembers`, `reachableMembers`) skip
 * `removed` entries, so most user code stays unaffected.  Code that
 * iterates the raw membership view directly should check
 * `member.status !== 'removed'` (or use `member.isReachable()`,
 * which already returns false for `removed`).  An attempt to
 * `Cluster.join` on the same `host:port` after `MemberRemoved` will
 * still work — the framework detects the new incarnation via
 * `mergeMember`'s wall-clock version epoch and supersedes the
 * tombstone.  See `tests/cluster.test.ts` → "a node that
 * gracefully left can rejoin on the same address".
 */
export class MemberRemoved {
  constructor(public readonly member: Member) {}
}

/** One region participating in a sharded type, as carried by {@link ShardMapChanged}. */
export type ShardMapRegion = {
  /** `<node>|<path>` — the same key the coordinator uses in the shard map. */
  readonly key: string;
  readonly address: string;
  readonly path: string;
  readonly proxy: boolean;
  readonly shardCount: number;
};

/**
 * Shard ownership map recomputed.  Published by every node's region whenever
 * the coordinator reallocates, so a listener sees the same map wherever it
 * subscribes — the coordinator itself only runs on the leader.
 *
 * Bursty by nature (a fresh cluster places every shard at once), so the
 * coordinator coalesces a burst into one broadcast; `version` counts
 * broadcasts, not individual assignments.
 */
export class ShardMapChanged {
  constructor(
    public readonly type: string,
    /** shardId → region key. */
    public readonly shards: ReadonlyMap<number, string>,
    public readonly version: number,
    public readonly regions: ReadonlyArray<ShardMapRegion> = [],
  ) {}
}

/**
 * A `ShardRegion` on this node finished registering with the coordinator for
 * its type, so it can now be allocated shards (#1317).
 *
 * **Membership convergence is not a proxy for this and never was.**  A region
 * registers with the coordinator that runs on the *leader*, over a retry timer
 * of its own; a cluster can be fully converged while a region is still
 * unregistered, which is why eleven test sites used to sit on a fixed sleep
 * with no condition to poll.  Beyond tests it is the question a readiness
 * probe asks: whether a region this node just started can route.
 *
 * Published node-locally, like {@link ShardMapChanged} and for the same
 * reason: it describes something that happened on *this* node.  Bridge it with
 * `cluster.eventStream.bridge(ShardRegionRegistered)` to watch every node's
 * registrations from one place — it originates on a single node, so it is a
 * sound thing to bridge.
 *
 * Fires on the *transition*.  The coordinator re-acknowledges on every
 * re-registration (a leader change re-registers every region), and an event
 * per acknowledgment would report a state change that did not happen.
 */
export class ShardRegionRegistered {
  constructor(
    /** The sharded type name this region serves. */
    public readonly type: string,
    /** Whether the registered region is a proxy — a proxy is never allocated shards. */
    public readonly proxy: boolean,
  ) {}
  toString(): string {
    return `ShardRegionRegistered(${this.type}${this.proxy ? ', proxy' : ''})`;
  }
}

/**
 * Why a coordinator refused a region's registration.
 *
 * Closed, and deliberately coarse: it is a metric label, so every value here
 * is a time series an operator carries forever — the same reasoning as
 * `GOSSIP_REFUSAL_REASONS`.  One value today, because a `numShards` mismatch
 * is the only thing a coordinator refuses over (#633).
 */
export const SHARD_REGISTRATION_REFUSAL_REASONS = ['num-shards-mismatch'] as const;

/** One of {@link SHARD_REGISTRATION_REFUSAL_REASONS}. */
export type ShardRegistrationRefusalReason = (typeof SHARD_REGISTRATION_REFUSAL_REASONS)[number];

/**
 * The coordinator refused this node's region for a sharded type (#1300).
 *
 * The refusal used to be one `log.error` and nothing else: no event, no
 * counter, no queryable state.  That matters more than a missing diagnostic
 * usually does, because a refused region keeps running and keeps accepting
 * traffic for the type, and everything it accepts buffers — so an unnoticed
 * refusal ends in a node out of memory, and the only thing standing between a
 * misconfigured rolling deploy and that outcome was whether somebody grepped
 * for one error string.
 *
 * Published node-locally on the refused node, which is the node that has the
 * problem.  `cluster.eventStream.bridge(ShardRegionRegistrationRefused)`
 * collects them cluster-wide — a refusal originates on a single node, so it
 * is a sound thing to bridge.
 */
export class ShardRegionRegistrationRefused {
  constructor(
    /** The sharded type name whose registration was refused. */
    public readonly type: string,
    public readonly reason: ShardRegistrationRefusalReason,
    /** The shard count this node is configured with. */
    public readonly regionNumShards: number,
    /** The shard count the coordinator governs the type with. */
    public readonly coordinatorNumShards: number,
  ) {}
  toString(): string {
    return (
      `ShardRegionRegistrationRefused(${this.type}, ${this.reason},`
      + ` region=${this.regionNumShards}, coordinator=${this.coordinatorNumShards})`
    );
  }
}

/**
 * A peer's effective value for a setting the deployment asked to be checked
 * disagrees with this node's (#844).
 *
 * Carries **both** values, deliberately: a bare "diverged" sends the operator
 * back to the log line the event is supposed to replace, and the pair is what
 * says which of the two nodes is the misconfigured one.  `fact` is the name
 * the value was published under — by convention the HOCON path whose effective
 * value it is, which is where an operator goes to change it.
 *
 * Published node-locally on **both** nodes, since each compares what the other
 * gossips against what it resolved for itself — so unlike
 * {@link ShardRegionRegistrationRefused}, whose refusal originates on one node,
 * a bridged stream carries two of these per disagreeing pair.
 *
 * Reported at most once per fact per peer per node lifetime.  By the time it
 * fires the divergence has already been in effect for as long as both nodes
 * have been up; what the operator needs is the pointer, not one event per
 * gossip round.
 */
export class MemberConfigurationMismatch {
  constructor(
    /** The peer whose claim disagrees. */
    public readonly member: Member,
    /** The published name of the setting — by convention its HOCON path. */
    public readonly fact: string,
    /** The effective value on THIS node. */
    public readonly localValue: string,
    /** The effective value the peer claims. */
    public readonly remoteValue: string,
    /**
     * Whether `actor-ts.cluster.configuration-compatibility-check.enforce` was
     * on, i.e. whether the peer is also barred from this node's placement
     * candidates rather than only reported.
     */
    public readonly enforced: boolean,
  ) {}
  toString(): string {
    return (
      `MemberConfigurationMismatch(${this.member.address}, ${this.fact},`
      + ` local=${this.localValue}, remote=${this.remoteValue},`
      + ` ${this.enforced ? 'enforced' : 'warned'})`
    );
  }
}

/**
 * A periodic sample of this node's membership view — the only event here that
 * is not a transition (#842).
 *
 * It exists because "how big is the cluster right now" had three answers and
 * none of them was the framework's own: the DevTools `stats` stream (needs the
 * DevTools server and a websocket client), the `cluster_members_up` gauge
 * (needs a metrics adapter, and is a pull surface with no callback), and a
 * polling loop the application writes itself.  `system.eventStream` is the one
 * surface every actor already has, and `publish-stats-interval` is the cadence
 * it is sampled at.  Off by default: a timer in every clustered process for a
 * feature most deployments will not subscribe to is not a default.
 *
 * The field set mirrors DevTools' `ClusterStatsSummary` deliberately, so the
 * two never grow into different vocabularies for one question — but the
 * *populations* differ, and that is not an oversight: this one counts the live
 * member map, while the dashboard additionally retains recently departed nodes
 * so a cluster of three that lost one still reads "2 / 3 up".  The numbers may
 * therefore disagree during the minutes after a node leaves, and the honest
 * reading is that the dashboard is answering "what was here", this event
 * "what is here".
 *
 * **Never replayed on subscribe.**  Every other member of this union states a
 * change, so replaying it reconstructs a subscriber's starting point; this one
 * states a measurement, and a replayed measurement is simply stale.
 */
export class ClusterStatsPublished {
  constructor(
    /** Members in the live map — `removed` tombstones excluded. */
    public readonly members: number,
    /** Of those, the ones whose status is `up`. */
    public readonly up: number,
    /** Of those, the ones whose status is `unreachable`. */
    public readonly unreachable: number,
    /** The lowest-addressed `up` member, or none while there is no leader. */
    public readonly leader: Option<Member>,
    /**
     * The node this sample is about.  Redundant to a local subscriber and
     * load-bearing to a remote one: the event is node-local, so an
     * application that bridges it cluster-wide has nothing else to key on.
     */
    public readonly selfAddress: NodeAddress,
  ) {}
  toString(): string {
    return (
      `ClusterStatsPublished(${this.selfAddress}, members=${this.members},` + ` up=${this.up}, unreachable=${this.unreachable})`
    );
  }
}

/**
 * This node founded a cluster (#1549): it self-elected, and the bootstrap's
 * formation memory recorded the founding as `epoch` — the count of clusters
 * this node has founded under its system name.  Published once, after the
 * record is written, and only by a bootstrapped node with formation memory.
 *
 * The seed of island detection (#1176): two nodes of one system name that
 * meet carrying different founders or epochs are a fork.  Node-local, like
 * {@link ClusterStatsPublished}; an application that bridges it cluster-wide
 * keys on `formedBy`.  Never replayed on subscribe.
 */
export class ClusterFormed {
  constructor(
    public readonly epoch: number,
    public readonly formedBy: NodeAddress,
  ) {}
  toString(): string {
    return `ClusterFormed(epoch=${this.epoch}, formedBy=${this.formedBy})`;
  }
}

export type ClusterEvent =
  | SelfUp
  | SelfRemoved
  | LeaderChanged
  | CurrentClusterState
  | ClusterStatsPublished
  | MemberJoined
  | MemberUp
  | MemberWeaklyUp
  | MemberUnreachable
  | MemberReachable
  | ReachabilityChanged
  | MemberDown
  | MemberLeft
  | MemberRemoved
  | ShardMapChanged
  | ShardRegionRegistered
  | ShardRegionRegistrationRefused
  | MemberConfigurationMismatch
  | ClusterFormed;

// The framework's own messages, exempt from the message-boundary check
// (#1386): each crosses the boundaries it needs to by its own mechanism.
markFrameworkMessage(
  SelfUp,
  SelfRemoved,
  LeaderChanged,
  CurrentClusterState,
  MemberJoined,
  MemberUp,
  MemberWeaklyUp,
  MemberUnreachable,
  MemberReachable,
  ReachabilityChanged,
  MemberDown,
  MemberLeft,
  MemberRemoved,
  ShardMapChanged,
  ShardRegionRegistered,
  ShardRegionRegistrationRefused,
  MemberConfigurationMismatch,
  ClusterStatsPublished,
  ClusterFormed,
);
