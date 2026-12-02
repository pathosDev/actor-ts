import { match, P } from 'ts-pattern';
import { Actor } from '../../Actor.js';
import type { ActorRef } from '../../ActorRef.js';
import type { Cancellable } from '../../Scheduler.js';
import { ConfigKeys } from '../../config/ConfigKeys.js';
import {
  CONFLICT_RELEASE_MAX_ATTEMPTS,
  CONFLICT_RELEASE_RETRY_INTERVAL_MS,
  COORDINATOR_REGISTRATION_GOSSIP_ROUNDS,
  MAX_PENDING_SHARD_HOME_REQUESTS,
  MAX_REMEMBERED_ENTITIES_PER_SHARD,
  MAX_REMEMBERED_ENTITY_ID_LENGTH,
  MAX_WALL_CLOCK_SKEW_MS,
  REMEMBERED_ENTITIES_CHUNK_BYTES,
  SHARD_MAP_PUBLISH_DELAY_MS,
} from '../Constants.js';
import { DeadLetter } from '../../SystemMessages.js';
import { DEFAULT_REGISTER_RETRY_INTERVAL_MS } from './ShardingOptions.js';
import {
  DEFAULT_ACQUIRE_RETRY_INTERVAL_MS,
  DEFAULT_COORDINATOR_STATE_LOAD_TIMEOUT_MS,
  DEFAULT_HAND_OFF_TIMEOUT_MS,
  DEFAULT_REBALANCE_ABSOLUTE_LIMIT,
  DEFAULT_REBALANCE_INTERVAL_MS,
  DEFAULT_REBALANCE_RELATIVE_LIMIT,
  DEFAULT_REGION_STALE_AFTER_MS,
} from './ShardCoordinatorOptions.js';
import type { ShardCoordinatorOptions, ShardCoordinatorOptionsType } from './ShardCoordinatorOptions.js';
import { LeaderChanged, MemberRemoved } from '../ClusterEvents.js';
import type { Member } from '../Member.js';
import { NodeAddress, type NodeAddressData } from '../NodeAddress.js';
import type { EnvelopeMessage } from '../Protocol.js';
import { RemoteActorRef } from '../RemoteActorRef.js';
import { sanitizeNodeAddressForLog, sanitizeWireKindForLog, sanitizeWireTextForLog } from '../WireValidation.js';
import { HashAllocationStrategy } from './AllocationStrategy.js';
import type { CoordinatorStateData, RegionInfoData } from './CoordinatorState.js';
import { AuthenticatedShardingMessage, isShardingMessage, isShardToken } from './ShardingProtocol.js';
import type {
  BeginHandOffAcknowledgment,
  ClusterShardingStats,
  EntityStarted,
  EntityStopped,
  GetClusterShardingStats,
  GetRememberedEntities,
  GetShardHome,
  HandOffComplete,
  RegionEvicted,
  RegionHeartbeat,
  RegionTerminated,
  RegisterAcknowledgment,
  RegisterRefused,
  RegisterRegion,
  RegistrationRequest,
  ShardingMessage,
  ShardLocation,
  ShardMapUpdate,
  ShardRegionStats,
} from './ShardingProtocol.js';

/* ----------------------- internal mailbox events ----------------------- */
/**
 * The coordinator's commands to itself.
 *
 * The lease-aware path uses internal events instead of inline awaits so
 * cluster-event triggers can't interleave their `reconcile` calls with
 * an in-flight `lease.acquire()`.  Mirrors the same pattern used in
 * `ClusterSingletonManager` (#38).
 *
 * Classes, every one of them, matched by `instanceof` (#1267).  They were
 * plain `{ kind }` objects matched by their string, so anything that reached
 * the mailbox unattributed and spelled one — a frame delivered through generic
 * path resolution, with only the envelope trust policy's `/system` refusal in
 * front of it — was obeyed: `coordinator-state-loaded` rewrote the shard map,
 * `request-registrations` made the coordinator dial addresses of the sender's
 * choosing.  An instance can only be minted inside this module.  The `kind`
 * field stays, for logs and debuggers; nothing dispatches on it.
 */
abstract class CoordinatorEventBase {}

class ReconcileEvent extends CoordinatorEventBase {
  readonly kind = 'reconcile' as const;
}

class LeaseAcquireResultEvent extends CoordinatorEventBase {
  readonly kind = 'lease-acquire-result' as const;
  constructor(
    readonly got: boolean,
    readonly error?: Error,
  ) {
    super();
  }
}

class LeaseLostEvent extends CoordinatorEventBase {
  readonly kind = 'lease-lost' as const;
  constructor(readonly reason: string) {
    super();
  }
}

class AcquireRetryEvent extends CoordinatorEventBase {
  readonly kind = 'acquire-retry' as const;
}

/** Where one region lives — all a {@link RegistrationRequest} needs to reach it. */
type RegionAddress = { readonly path: string; readonly node: NodeAddressData };

/**
 * The regions an instance about to be replaced knew, told to its replacement
 * through the mailbox the two share — see {@link ShardCoordinator.preRestart}.
 */
class RequestRegistrationsEvent extends CoordinatorEventBase {
  readonly kind = 'request-registrations' as const;
  constructor(readonly regions: ReadonlyArray<RegionAddress>) {
    super();
  }
}

/** The registration barrier ran out — see `ShardCoordinator.beginRegistrationBarrier`. */
class RegistrationBarrierTimeoutEvent extends CoordinatorEventBase {
  readonly kind = 'registration-barrier-timeout' as const;
}

/** Time to repeat a conflict release — see `ShardCoordinator.trackConflictRelease`. */
class ConflictReleaseRetryEvent extends CoordinatorEventBase {
  readonly kind = 'conflict-release-retry' as const;
  constructor(readonly shardId: number) {
    super();
  }
}

/** The cluster's leader moved — handled in the mailbox, not in the cluster's callback (#952). */
class LeaderChangedEvent extends CoordinatorEventBase {
  readonly kind = 'leader-changed' as const;
}

/** The coordinator-state load of leader term `term` finished — see `ShardCoordinator.startCoordinatorStateLoad`. */
class CoordinatorStateLoadedEvent extends CoordinatorEventBase {
  readonly kind = 'coordinator-state-loaded' as const;
  constructor(
    readonly term: number,
    readonly data: CoordinatorStateData | null,
  ) {
    super();
  }
}

/** The coordinator-state load of leader term `term` took longer than `coordinatorStateLoadTimeoutMs`. */
class CoordinatorStateLoadTimeoutEvent extends CoordinatorEventBase {
  readonly kind = 'coordinator-state-load-timeout' as const;
  constructor(readonly term: number) {
    super();
  }
}

type CoordinatorEvent =
  | ReconcileEvent
  | LeaseAcquireResultEvent
  | LeaseLostEvent
  | AcquireRetryEvent
  | RequestRegistrationsEvent
  | RegistrationBarrierTimeoutEvent
  | ConflictReleaseRetryEvent
  | LeaderChangedEvent
  | CoordinatorStateLoadedEvent
  | CoordinatorStateLoadTimeoutEvent;

/** A hand-off in flight: the region asked to give the shard up, and the timer that forces it. */
type InFlightHandOff = { readonly from: string; readonly timer: Cancellable };

/**
 * "Run the rebalance tick" — the coordinator telling itself, on a timer
 * (#1750).
 *
 * The tick used to run in the scheduler's callback, beside the mailbox: the
 * stale-region sweep and `beginHandOff` decided while a `RegionHeartbeat`, a
 * `Register` or a `HandOffComplete` that changes their answer could still be
 * queued.  The timer only sends this now.  A class, like the region's ticks,
 * so nothing off the wire can be one — unlike a plain `{ kind }` event, which
 * a frame delivered through generic path resolution could spell.
 */
class RebalanceTick {}

/** The only instance ever sent — it carries nothing, so one is enough. */
const REBALANCE_TICK = new RebalanceTick();

/**
 * "A hand-off has run out of time" (#1750).  Carries the hand-off that armed
 * it: a timer that has fired cannot take back its tick, so a hand-off that
 * completed — or was replaced by a new one for the same shard — in between is
 * recognised as such and left alone.
 */
class HandOffTimeoutTick {
  constructor(
    readonly shardId: number,
    readonly handOff: InFlightHandOff,
  ) {}
}

/** "A statistics query's deadline is up" (#1750) — with the query it is for, for the same reason. */
class StatsQueryTimeoutTick {
  constructor(
    readonly queryId: number,
    readonly query: StatsQuery,
  ) {}
}

/** "Publish the coalesced shard map now" (#1750). */
class ShardMapPublishTick {}

/** The only instance ever sent — it carries nothing, so one is enough. */
const SHARD_MAP_PUBLISH_TICK = new ShardMapPublishTick();

/**
 * A member left the cluster — handed to the coordinator by its own
 * `cluster.subscribe` callback, which `Cluster.emit` calls synchronously
 * (#1750).  Handling it there re-homed the departed regions' shards ahead of
 * whatever frame was already queued.
 */
class MemberRemovedReceived {
  constructor(readonly address: NodeAddress) {}
}

type CoordinatorTick = RebalanceTick | HandOffTimeoutTick | StatsQueryTimeoutTick | ShardMapPublishTick | MemberRemovedReceived;

type CoordinatorInbox = ShardingMessage | AuthenticatedShardingMessage | CoordinatorEvent | CoordinatorTick;

/**
 * What a coordinator that has just become leader is still waiting for before
 * it places shards — see `ShardCoordinator.beginRegistrationBarrier`.
 */
type RegistrationBarrier = {
  /** Members whose region has not registered yet, by `NodeAddress.toString()`. */
  readonly awaiting: Set<string>;
  /**
   * Every member the barrier has given a window of its own, by
   * `NodeAddress.toString()`: the term start's, and those an extension added
   * (#1882).  A missing member outside it at the window's end is a newcomer.
   */
  readonly considered: Set<string>;
  /** How long the windows armed so far add up to — the extensions' budget is `handOffTimeoutMs`. */
  waitedMs: number;
  /** Ends the wait for registrations; `null` when there were none to wait for. */
  windowTimer: Cancellable | null;
  /** The registration window has run out. */
  windowElapsed: boolean;
  /** The coordinator-state load has not finished yet (#1188). */
  loading: boolean;
  /** Ends the wait for the load; `null` once it finished or when there is none. */
  loadTimer: Cancellable | null;
};

/** One of the coordinator's own commands — an instance minted in this module, never a look-alike (#1267). */
function isCoordinatorEvent(message: CoordinatorInbox): message is CoordinatorEvent {
  return message instanceof CoordinatorEventBase;
}

/**
 * The node a coordinator-inbound frame claims to speak for, or `null` when the
 * kind carries no address at all.
 *
 * Seven of the eleven kinds a coordinator accepts name a node in their payload,
 * and every one of them is a statement only that node can truthfully make:
 * which shards it hosts, that its region is gone or still there, that a
 * hand-off finished, where to send a shard home or a statistics reply.  This is
 * the lookup the authority gate compares against the authenticated peer (#712).
 *
 * The four that return `null` — `EntityStarted`, `EntityStopped`,
 * `GetRememberedEntities`, `BeginHandOffAcknowledgment` — have no address to
 * compare, so attribution is all the gate can require of them.
 */
function claimedNode(message: ShardingMessage): NodeAddressData | null {
  return match(message)
    .with({ kind: 'sharding.Register' }, (m) => m.node)
    .with({ kind: 'sharding.RegionTerminated' }, (m) => m.node)
    .with({ kind: 'sharding.RegionHeartbeat' }, (m) => m.node)
    .with({ kind: 'sharding.HandOffComplete' }, (m) => m.node)
    .with({ kind: 'sharding.GetShardHome' }, (m) => m.requesterNode)
    .with({ kind: 'sharding.GetClusterShardingStats' }, (m) => m.requesterNode)
    .with({ kind: 'sharding.ShardRegionStats' }, (m) => m.node)
    .otherwise(() => null);
}

/**
 * Whether a payload-supplied address names exactly the peer whose connection
 * carried it.
 *
 * Compared field-wise rather than through `NodeAddress.fromJSON`, which
 * *throws* on a shape the wire is free to send — a gate that the frame it is
 * gating can make throw is not a gate.  The comparison is the one `equals()`
 * performs, so a payload that would not have rebuilt into a valid address
 * cannot match a peer that did.
 */
function namesPeer(claimed: NodeAddressData, peer: NodeAddress): boolean {
  if (typeof claimed !== 'object' || claimed === null) return false;
  return claimed.systemName === peer.systemName && claimed.host === peer.host && claimed.port === peer.port;
}

/**
 * Whether two payload addresses name the same node — both already passed the
 * authority gate, so the comparison is {@link namesPeer}'s, field by field.
 */
function namesSameNode(left: NodeAddressData, right: NodeAddressData): boolean {
  return left.systemName === right.systemName && left.host === right.host && left.port === right.port;
}

type RegionInfo = {
  readonly node: NodeAddress;
  readonly path: string;
  readonly proxy: boolean;
  readonly shards: Set<number>;
  /**
   * When this region's silence clock was last restarted (#853): when it was
   * last heard from — its registration, its beat, or any other frame that
   * names it — or, while its node is a member the cluster has not decided
   * about, the last sweep that found it parked there.  Not `readonly`: it is
   * the one field of a `RegionInfo` that moves without the entry being
   * replaced.
   *
   * Refreshed by ordinary traffic as well as by the beat, so a busy region is
   * never swept for having had nothing to say.  The parked sweep writes its own
   * tick's time, which is what judges a region whose node comes back from that
   * tick rather than from the silence it piled up while cut off — and which
   * means that, after such a return, the silence an eviction reports (the
   * warning, and `RegionEvicted.silentForMs`) counts from the last parked tick,
   * not from the region's last frame.  An entry seeded from a snapshot starts
   * at its seeding time; see {@link seededFromSnapshot}.
   */
  lastSeenAtMs: number;
  /**
   * When this region last sent a {@link RegionHeartbeat}, or `null` if it never
   * has — which, for a region that registered, is what makes it eligible for
   * the sweep at all.
   *
   * A region only beats when its own node has `staleRegionDetection` on, so for
   * a registered region `null` means "this region did not opt in", and evicting
   * it would be acting on a signal it never agreed to send.  That is exactly a
   * rolling deploy: for the window in which the leader runs the new build and
   * some regions do not, a `lastSeenAtMs`-only rule would evict every one of
   * them on a timer, they would re-register, and the loop would run until the
   * deploy finished.
   *
   * An entry seeded from a snapshot is the one exception — see
   * {@link seededFromSnapshot}.
   */
  lastHeartbeatAtMs: number | null;
  /**
   * `true` for an entry `applyCoordinatorState` restored from a coordinator-state
   * snapshot whose region has not registered in this leader term.  The region's
   * own `Register` replaces the entry, so registering is what clears it.
   *
   * Such an entry is a sweep candidate once it has been silent for `stale-after`,
   * although it has never beaten.  Its `null` beat record says nothing about
   * opting out — nothing has beaten to *this* coordinator yet — and a snapshot
   * can name a region that is not there at all: on a node that is up and runs
   * nothing for the type, where no membership event will ever evict it and no
   * goodbye will ever come, so its shards would stay homed to nobody for the
   * rest of the term.  Treating it as a candidate does not bring the
   * rolling-deploy loop back, because every live region registers again whether
   * or not it beats: on a leader change through `ensureRegistered` and its
   * register retry, and after the snapshot load in any case, because the load
   * asks each entry it seeds for a registration (a {@link RegistrationRequest}).
   * That matters for the load that follows a *restart*, which moves no leader
   * and so gives no region a reason of its own to register (#853).  Either way
   * the mark is cleared one round trip in, long before a `stale-after` runs
   * out.  Its `lastSeenAtMs` is its seeding time, so the grace is one full
   * window counted from the moment this coordinator adopted it.
   */
  readonly seededFromSnapshot: boolean;
};

/**
 * How one `Register`'s accepted ids divide against the allocation map, decided
 * before the handler writes anything — see {@link ShardCoordinator.adjudicateClaim}.
 */
type ClaimVerdict = {
  /** Ids this registration takes ownership of. */
  readonly adopted: ReadonlySet<number>;
  /** Ids another registered region owns; the claimant is released from these. */
  readonly conflicting: ReadonlySet<number>;
  /** What `RegionInfo.shards` becomes: `adopted` plus what this key already holds. */
  readonly owned: Set<number>;
};

/**
 * One in-flight `GetClusterShardingStats`.  The coordinator owns the shard map
 * but not the entity counts — only the region hosting a shard knows those — so
 * a cluster-wide answer is a fan-out that has to be collected back together.
 */
type StatsQuery = {
  readonly requester: string;
  readonly requesterNode: NodeAddressData;
  readonly correlationId: number;
  /** Region keys we are still waiting on. */
  readonly awaiting: Set<string>;
  readonly entityCounts: Map<number, number>;
  /** Shards whose owning region reported a materialised actor. */
  readonly residents: Set<number>;
  timer: Cancellable | null;
};

/**
 * The eligible subset as {@link ShardCoordinator.observeEligibleSet} last saw
 * it, and since when it has looked that way (#1467).
 */
type EligibleSetRecord = {
  /** The eligible regions' keys, sorted and serialised — compared, never parsed. */
  readonly keys: string;
  /** When `keys` last changed, on the system clock. */
  readonly changedAtMs: number;
};

/** A registry entry together with the key it is filed under. */
type RegionEntry = readonly [key: string, info: RegionInfo];

const utf8 = new TextEncoder();

/**
 * Split a shard's remembered ids into runs whose JSON array costs at most
 * `budgetBytes` on the wire (#1825).
 *
 * Measured, not counted: an id's wire size is its JSON string's UTF-8 bytes,
 * which a multi-byte or escaped character makes up to six times its length,
 * so a batch by id count would still overflow on exactly the registries the
 * caps allow.  An id larger than the budget on its own travels alone — a
 * chunk always carries at least one id, or the loop would never finish — and
 * the budget is sized far above the longest id the registry admits.
 */
export function rememberedEntityChunks(entityIds: Iterable<string>, budgetBytes: number): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  // The brackets of the array, paid once per chunk.
  let bytes = 2;
  for (const entityId of entityIds) {
    const idBytes = utf8.encode(JSON.stringify(entityId)).byteLength;
    // Plus the comma in front of every id but a chunk's first.
    if (chunk.length > 0 && bytes + 1 + idBytes > budgetBytes) {
      chunks.push(chunk);
      chunk = [];
      bytes = 2;
    }
    bytes += (chunk.length === 0 ? 0 : 1) + idBytes;
    chunk.push(entityId);
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

function regionKey(node: NodeAddress, path: string): string {
  return `${node}|${path}`;
}

/** The nodes of `entries`, one per entry and in their order — what a strategy is handed as candidates. */
function nodesOf(entries: ReadonlyArray<RegionEntry>): NodeAddress[] {
  return entries.map(([, info]) => info.node);
}

/**
 * The key of the first of `entries` whose region is on `node`, or `null` when
 * none is — how a strategy's pick is turned back into a region, and the reason
 * a pick outside the set the strategy was asked over is never placed.
 */
function regionKeyOn(node: NodeAddress, entries: ReadonlyArray<RegionEntry>): string | null {
  for (const [key, info] of entries) {
    if (info.node.equals(node)) return key;
  }
  return null;
}

/**
 * The shard ids each node's non-proxy regions hold, keyed by node address
 * string so an `AllocationStrategy` can match the map against the
 * `NodeAddress` candidates it is handed.
 */
function shardCountsOf(regions: Iterable<RegionInfo>): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  for (const info of regions) {
    if (info.proxy) continue;
    const address = info.node.toString();
    const existing = out.get(address) ?? new Set<number>();
    for (const shardId of info.shards) existing.add(shardId);
    out.set(address, existing);
  }
  return out;
}

/**
 * Cluster-wide authoritative source of shard-to-region assignments.  Runs on
 * every node but only responds to requests when the local node is the
 * cluster leader.  Non-leader coordinators ignore incoming messages so that
 * duplicate coordinators during a leader transition are harmless.
 *
 * State is reconstructed from Register messages: each region reports the
 * shards it currently hosts, and the coordinator merges that with any new
 * allocation requests.  A coordinator that starts without a leader change —
 * rebuilt by its supervisor after one of its handlers threw — would never hear
 * those again, so it asks every region the instance before it knew to
 * register (see {@link ShardCoordinator.preRestart} and `RegistrationRequest`), and the map comes
 * back from the regions' own claims rather than from a fresh allocation.  A
 * `coordinatorStateStore` additionally seeds the map from the last snapshot
 * on every promotion, and each region it seeds is asked the same way.
 */
export class ShardCoordinator extends Actor<CoordinatorInbox> {
  private readonly regions = new Map<string, RegionInfo>();
  private readonly shardHome = new Map<number, string>(); // shardId → regionPath
  private readonly pending = new Map<number, Array<GetShardHome>>(); // waiting queries
  /** Shards whose full {@link pending} queue has been warned about this episode (#1219). */
  private readonly pendingOverflowWarned = new Set<number>();
  /** Shards whose remembered-entity cap has been warned about this episode (#1267). */
  private readonly rememberedCapWarned = new Set<number>();
  private readonly rebalanceInProgress = new Map<number, InFlightHandOff>();
  /**
   * The last freshness token issued or heard of per shard (#1214) — see
   * {@link nextShardToken}.
   *
   * Kept across a lost leadership, deliberately: the tokens only grow, and a
   * node that leads again later must not issue below what it issued before.
   * Bounded by `numShards`, since only an id in range is ever a key.
   */
  private readonly shardTokens = new Map<number, number>();
  private readonly entitiesPerShard = new Map<number, Set<string>>();
  private readonly statsQueries = new Map<number, StatsQuery>();
  private nextStatsQuery = 0;
  /**
   * Region keys refused for a `numShards` mismatch (#633).  Refusing the
   * registration is not enough on its own: `onGetShardHome` never required one,
   * so a refused region's first buffered message would still get a home
   * allocated — under *its* hash of the entity id, which is the split the
   * refusal exists to prevent.
   */
  private readonly refusedRegions = new Set<string>();

  private rebalanceTimer: Cancellable | null = null;
  private unsubscribeCluster: (() => void) | null = null;
  private unsubscribeLeaseLost: (() => void) | null = null;
  private unsubscribeEnvelope: (() => void) | null = null;
  private acquireRetryTimer: Cancellable | null = null;

  /**
   * Lease lifecycle (only used when `options.lease` is set).
   * Drives the `isActive()` predicate — coordinator only processes
   * shard messages while `isLeader() && leaseState === 'held'`.
   */
  private leaseState: 'none' | 'acquiring' | 'held' = 'none';

  /**
   * Sharding messages received while we're the leader but waiting
   * for the lease.  Drained on the `acquiring → held` transition so
   * regions that asked early get an answer instead of having to
   * wait for the next cluster event to retrigger their ask.
   *
   * Non-leader messages are NOT buffered — they're dropped because
   * the regions on this node will retry against whichever node is
   * the actual leader on their next attempt.
   *
   * Capped to avoid unbounded growth if the lease never resolves.
   */
  private acquireBuffer: Array<{ readonly message: ShardingMessage; readonly peer: NodeAddress }> = [];
  private static readonly ACQUIRE_BUFFER_CAP = 1_000;

  /**
   * Promise chain over remembered-entity persistence.  Each new
   * `EntityStarted` / `EntityStopped` chains its append onto the tail
   * of this promise so writes serialise — `Journal.append`'s
   * optimistic `expectedSeq` would otherwise race when two events
   * fire in fast succession.  `.catch` on each link prevents a
   * failed write from breaking the chain for subsequent writes.
   */
  private rememberWriteChain: Promise<void> = Promise.resolve();

  /**
   * Coalesced save state for `coordinatorStateStore`.  State
   * mutations are bursty during rebalance; rather than fire one
   * disk write per mutation we mark the state dirty and the
   * in-flight save's `.finally` kicks off a follow-up if more
   * changes accumulated meanwhile.  Same pattern as
   * `DistributedData.scheduleDurableSave` from #40.
   */
  private coordinatorStateInFlight = false;
  private coordinatorStateDirty = false;

  /**
   * Broadcast counter for `ShardMapChanged` — it counts *broadcasts*, not
   * individual assignments, because a burst is coalesced into one.
   */
  private shardMapVersion = 0;
  private shardMapPublishTimer: Cancellable | null = null;

  /**
   * Latch for {@link warnRoleMatchesNoRegion} — one line per episode of "the
   * configured role matches no registered region", not one per shard id.
   */
  private roleMismatchWarned = false;

  /**
   * Latch for {@link warnNoEligibleRegion} — one line per episode of "regions
   * can host the type, but none of them is on a member that is up", cleared by
   * the next allocation that succeeds.
   */
  private noEligibleRegionWarned = false;

  /**
   * Latch for {@link warnOffCandidatePick} — the shards whose ask got a pick
   * outside the candidates the strategy was handed, one line each until that
   * shard is placed (#1467).  At most `numShards` entries.
   */
  private readonly offCandidatePickWarned = new Set<number>();

  /**
   * How long the eligible set has to hold still before it counts as settled:
   * the cluster's derived membership settle window, read once in
   * {@link preStart} (#1467).
   */
  private membershipSettleWindowMs = 0;

  /**
   * The eligible set as last observed, or `null` before the first observation
   * of this leader term — see {@link observeEligibleSet}.
   */
  private eligibleSetRecord: EligibleSetRecord | null = null;
  /**
   * The members whose regions a coordinator that has just become leader waits
   * for before it places any shard, keyed by `NodeAddress.toString()`, with the
   * timer that ends the wait regardless (#1272).  `null` outside that window.
   * See {@link beginRegistrationBarrier}.
   */
  private registrationBarrier: RegistrationBarrier | null = null;
  /**
   * Counts the leader terms this coordinator has begun, so the result of a
   * coordinator-state load started in one term is recognised, and dropped, if
   * it arrives in another (#952).
   */
  private leaderTerm = 0;
  /** Whether the current leader term has begun — see {@link beginLeaderTerm}. */
  private leadingTerm = false;
  /**
   * Conflict releases still waiting on their claimant, by shard id: who was
   * told to give the shard up, how often, and the timer that repeats it
   * (#1272).  Kept apart from {@link rebalanceInProgress} for the reason
   * {@link releaseConflictingShards} gives: a rebalance's timeout reallocates,
   * and here the shard already has its owner.
   */
  private readonly conflictReleases = new Map<number, { readonly claimant: string; attempts: number; timer: Cancellable }>();

  public readonly options: ShardCoordinatorOptionsType;

  constructor(options: ShardCoordinatorOptions) {
    super();
    this.options = options as ShardCoordinatorOptionsType;
  }

  override async preStart(): Promise<void> {
    // 0. Claim the coordinator's own well-known path on the envelope router
    //    before anything can arrive, so every inbound frame is stamped with the
    //    peer whose connection carried it.  #584 did exactly this for the
    //    region; the coordinator kept taking raw bodies through generic path
    //    resolution, which resolves the path and calls `ref.tell(body)` with no
    //    sender at all — throwing away the one field of an inbound frame the
    //    sender cannot choose, and the only thing that could have told a
    //    region's own claims apart from a peer's claims about it (#712).
    this.unsubscribeEnvelope = this.options.cluster._registerEnvelopeHandler(this.self.path.toString(), (envelope, from) =>
      this.onRemoteEnvelope(envelope, from),
    );

    // 1. Replay the persisted remembered-entities log so the
    //    in-memory map is populated BEFORE we accept any messages.
    //    Without this, a fresh-cluster start would treat every
    //    rememberEntities=true sharded type as empty and only
    //    re-register entities lazily as messages arrive.
    if (this.options.rememberEntities && this.options.rememberEntitiesStore) {
      try {
        const events = await this.options.rememberEntitiesStore.load(this.options.typeName);
        for (const ev of events) this.applyRememberEvent(ev);
      } catch (err) {
        this.system.log.warn(`[sharding] failed to load remembered entities for '${this.options.typeName}'`, err);
      }
    }

    // Derived by the cluster from timings that do not change at runtime, and
    // read once so placement and rebalancing agree on one number for the
    // coordinator's whole life (#1467).
    this.membershipSettleWindowMs = this.options.cluster._membershipSettleWindowMs;

    this.unsubscribeCluster = this.options.cluster.subscribe((evt) =>
      match(evt)
        // Through the mailbox too (#1750): re-homing the departed regions'
        // shards must not run ahead of a frame already queued.
        .with(P.instanceOf(MemberRemoved), (e) => this.self.tell(new MemberRemovedReceived(e.member.address)))
        // Through the mailbox (#952): the handler clears and seeds the maps
        // every other handler reads, so it must not interleave with them.
        .with(P.instanceOf(LeaderChanged), () => this.self.tell(new LeaderChangedEvent()))
        .otherwise(() => this.onOtherClusterEvent()),
    );
    if (this.options.lease) {
      this.unsubscribeLeaseLost = this.options.lease.onLost((reason) => {
        this.self.tell(new LeaseLostEvent(reason));
      });
      // Kick the initial reconcile through the mailbox so the lease
      // path serialises with subsequent cluster events.
      this.self.tell(new ReconcileEvent());
    }
    const rebalanceIntervalMs = this.options.rebalanceIntervalMs ?? DEFAULT_REBALANCE_INTERVAL_MS;
    this.rebalanceTimer = this.system.scheduler.scheduleAtFixedRateFunction(
      rebalanceIntervalMs,
      rebalanceIntervalMs,
      // Only ever *sends* — see `RebalanceTick` (#1750).
      () => {
        this.self.tell(REBALANCE_TICK);
      },
    );
  }

  /** Apply a single `RememberEvent` to the in-memory `entitiesPerShard`
   *  map.  Used by both the preStart replay AND
   *  `onEntityStarted` / `onEntityStopped` so the in-memory
   *  derivation rule lives in exactly one place. */
  private applyRememberEvent(ev: { kind: 'started' | 'stopped'; shardId: number; entityId: string }): void {
    if (ev.kind === 'started') {
      const set = this.entitiesPerShard.get(ev.shardId) ?? new Set();
      set.add(ev.entityId);
      this.entitiesPerShard.set(ev.shardId, set);
    } else {
      const set = this.entitiesPerShard.get(ev.shardId);
      if (!set) return;
      set.delete(ev.entityId);
      if (set.size === 0) this.entitiesPerShard.delete(ev.shardId);
    }
  }

  override async postStop(): Promise<void> {
    this.unsubscribeCluster?.();
    this.unsubscribeLeaseLost?.();
    this.unsubscribeEnvelope?.();
    this.rebalanceTimer?.cancel();
    this.acquireRetryTimer?.cancel();
    this.shardMapPublishTimer?.cancel();
    this.endRegistrationBarrierQuietly();
    this.dropConflictReleases();
    for (const rebalance of this.rebalanceInProgress.values()) rebalance.timer.cancel();
    for (const query of this.statsQueries.values()) query.timer?.cancel();
    this.statsQueries.clear();
    if (this.options.lease && this.leaseState === 'held') {
      try {
        await this.options.lease.release();
      } catch {
        /* best-effort */
      }
      this.leaseState = 'none';
    }
  }

  /**
   * Hand the replacement the regions this instance knew (#849, #853).
   *
   * A restart is this coordinator's supervisor rebuilding it after one of its
   * handlers threw — a user `AllocationStrategy` throwing out of `allocate` is
   * enough — and it moves no leader, so no region sees a reason to register
   * again.  The replacement starts from an empty registry, or re-seeds one
   * from a coordinator-state snapshot, and either way it would never hear from
   * them: without a store the type was headless, every shard unplaceable, and
   * a seeded entry that never registers is swept once its grace runs out —
   * taking a live region that simply does not beat with it.
   *
   * The addresses travel through the mailbox, which the restart keeps: a
   * message told now is handled by the replacement, after its `preStart` has
   * claimed the envelope route the answers arrive on.  Only the addresses
   * travel.  The shard map is rebuilt from the answers, each region's own
   * `hostedShards` adjudicated as usual, rather than carried over from an
   * instance whose handler has just failed.
   */
  override async preRestart(reason: Error, message?: CoordinatorInbox): Promise<void> {
    const regions = Array.from(
      this.regions.values(),
      (info): RegionAddress => ({
        path: info.path,
        node: info.node.toJSON(),
      }),
    );
    if (regions.length > 0) {
      this.self.tell(new RequestRegistrationsEvent(regions));
    }
    await super.preRestart(reason, message);
  }

  override onReceive(message: CoordinatorInbox): void {
    // The coordinator's own ticks (#1750) — classes, so no frame can be one.
    if (message instanceof RebalanceTick) {
      this.onRebalanceTick();
      return;
    }
    if (message instanceof HandOffTimeoutTick) {
      this.onHandOffTimeoutTick(message);
      return;
    }
    if (message instanceof StatsQueryTimeoutTick) {
      this.onStatsQueryTimeoutTick(message);
      return;
    }
    if (message instanceof ShardMapPublishTick) {
      this.onShardMapPublishTick();
      return;
    }
    if (message instanceof MemberRemovedReceived) {
      this.onMemberRemoved(message.address);
      return;
    }
    if (message instanceof AuthenticatedShardingMessage) {
      this.receiveShardingMessage(message.message, message.peer);
      return;
    }
    // Internal coordinator events drive the lease state machine — they
    // run regardless of `isActive()` because they're how we transition
    // INTO `isActive()` in the first place.
    if (isCoordinatorEvent(message)) {
      this.handleCoordinatorEvent(message);
      return;
    }
    this.receiveShardingMessage(message, null);
  }

  /**
   * An envelope addressed to this coordinator arrived from `from`, whose
   * identity the transport authenticated.
   *
   * Re-enqueued through `self.tell` so the coordinator still processes it on its
   * own turn — the handler runs on the receive path, not in the actor.  A
   * coordinator is not a routing target for anything but sharding traffic, so a
   * body that is not a sharding frame is junk and goes no further.
   */
  private onRemoteEnvelope(envelope: EnvelopeMessage, from: NodeAddress): void {
    if (!isShardingMessage(envelope.body)) {
      this.log.debug(
        `[sharding] dropping a non-sharding envelope addressed to the '${this.options.typeName}' `
          + `coordinator from ${sanitizeNodeAddressForLog(from)}`,
      );
      return;
    }
    this.self.tell(new AuthenticatedShardingMessage(from, envelope.body));
  }

  /**
   * @param peer the node whose authenticated connection carried the frame, or
   *   `null` for one that reached the mailbox unattributed — a bare local
   *   `tell`, or an inbound envelope that dodged the per-path handler.  Every
   *   coordinator-inbound kind refuses the second case outright.
   */
  private receiveShardingMessage(message: ShardingMessage, peer: NodeAddress | null): void {
    if (!this.isLeader()) return;
    // A frame can reach a coordinator that already leads before its own
    // `leader-changed` event does — the event goes through the mailbox (#952),
    // behind whatever was queued first.  The term, and its barrier, begin
    // before the frame is handled, or it would be served by a term that has
    // not started (#1272).
    if (!this.leadingTerm) this.beginLeaderTerm();
    // Refused before the lease buffer, not after: an unauthorised frame is
    // never going to be dispatched, and letting it take a slot in a bounded
    // buffer would let a flood of forgeries crowd out the registrations the
    // buffer exists to keep.
    if (!this.maySpeakFor(message, peer)) return;
    if (this.options.lease && this.leaseState !== 'held') {
      // Leader, but lease not yet held — buffer instead of drop so
      // regions don't need to retry on the next cluster event.
      if (this.acquireBuffer.length < ShardCoordinator.ACQUIRE_BUFFER_CAP) {
        this.acquireBuffer.push({ message, peer });
      }
      return;
    }
    this.dispatchShardingMessage(message, peer);
  }

  /**
   * Whether `peer` is allowed to say `message` on behalf of the region it names.
   *
   * The coordinator's only gate used to be `isLeader()` plus, with a lease,
   * `leaseState === 'held'` — which answers *"am I the authoritative
   * coordinator?"*, never *"may this sender speak for that region?"*.  So one
   * well-formed `Register` frame naming somebody else's node seized every shard
   * of a type, and one `RegionTerminated` evicted its region; the authenticated
   * peer was in the transport's hand the whole time and discarded on the way in
   * (#712).
   *
   * Two conditions, mirroring `ShardRegion.fromCoordinator` in the other
   * direction (#584).  The frame must have arrived inside an
   * {@link AuthenticatedShardingMessage}, which a JSON body cannot mint — so
   * the wrapper is proof the frame came through the per-path envelope handler
   * (or from a region on this very node) rather than out of an attacker's
   * `body`, and it survives the non-canonical-`to` bypass, where a trailing
   * slash misses the handler and generic path resolution delivers unwrapped.
   * And the address the payload claims must be the peer's own.
   *
   * Refusing is safe: a region re-registers and re-asks for every buffered
   * shard on the next leader or membership event, so a frame dropped during a
   * leadership handover is re-sent rather than lost.
   *
   * The internal `onMemberRemoved` → `onRegionTerminated` path deliberately does
   * not come through here — it synthesises its message from the cluster event's
   * own address, which is not a claim anyone made over the wire.
   */
  private maySpeakFor(message: ShardingMessage, peer: NodeAddress | null): peer is NodeAddress {
    // Every peer-supplied field below goes through the transport's escaping
    // helpers (#1220): `isShardingMessage` admits any kind with the `sharding.`
    // prefix, so the kind is the sender's text, and a CR or LF in it forged
    // whole records in `ConsoleLogger`.  Escaped at each call site rather than
    // at the sink, the decision #1178 and #936 already took for the transport:
    // a sink cannot tell a line break the framework meant from one a peer sent.
    if (peer === null) {
      this.log.warn(
        `[sharding] refusing an unattributed '${sanitizeWireKindForLog(message.kind)}' for type `
          + `"${this.options.typeName}" — a coordinator directive has to arrive on an `
          + `authenticated connection`,
      );
      return false;
    }
    const claimed = claimedNode(message);
    if (claimed === null || namesPeer(claimed, peer)) return true;
    // The claimed address is deliberately not interpolated: it is caller-chosen
    // and unbounded, and this log line is reachable by anyone who can complete a
    // `hello`.  The peer is the transport's own value, which is enough to find
    // the sender.
    this.log.warn(
      `[sharding] refusing '${sanitizeWireKindForLog(message.kind)}' for type "${this.options.typeName}" `
        + `from ${sanitizeNodeAddressForLog(peer)} — `
        + `it names a different node, and only that node may speak for its region`,
    );
    return false;
  }

  /**
   * @param peer the authenticated node that sent `message` — the lifecycle
   *   reports, which name no node of their own, are attributed by it (#1267).
   */
  private dispatchShardingMessage(message: ShardingMessage, peer: NodeAddress): void {
    match(message)
      .with({ kind: 'sharding.Register' }, (m) => this.onRegister(m))
      .with({ kind: 'sharding.GetShardHome' }, (m) => this.onGetShardHome(m))
      .with({ kind: 'sharding.HandOffComplete' }, (m) => this.onHandOffComplete(m))
      .with({ kind: 'sharding.BeginHandOffAcknowledgment' }, () => this.onBeginHandOffAcknowledgment())
      .with({ kind: 'sharding.RegionTerminated' }, (m) => this.onRegionTerminated(m))
      .with({ kind: 'sharding.RegionHeartbeat' }, (m) => this.onRegionHeartbeat(m))
      .with({ kind: 'sharding.EntityStarted' }, (m) => this.onEntityStarted(m, peer))
      .with({ kind: 'sharding.EntityStopped' }, (m) => this.onEntityStopped(m, peer))
      .with({ kind: 'sharding.GetRememberedEntities' }, (m) => this.onGetRememberedEntities(m))
      .with({ kind: 'sharding.GetClusterShardingStats' }, (m) => this.onGetClusterShardingStats(m))
      .with({ kind: 'sharding.ShardRegionStats' }, (m) => this.onShardRegionStats(m))
      .otherwise((m) => this.onUnhandled(m));
  }

  private isLeader(): boolean {
    return this.options.cluster.isLeader();
  }

  /**
   * True iff this coordinator is the authoritative one — i.e. should
   * be processing shard messages.  Without a lease this is just
   * `isLeader()`; with a lease it additionally requires that the
   * lease be currently held by this replica.
   */
  private isActive(): boolean {
    if (!this.options.lease) return this.isLeader();
    return this.isLeader() && this.leaseState === 'held';
  }

  /* --------------------------- Lease state machine ------------------------ */

  private handleCoordinatorEvent(evt: CoordinatorEvent): void {
    match(evt)
      .with(P.instanceOf(ReconcileEvent), () => this.onReconcile())
      .with(P.instanceOf(LeaseAcquireResultEvent), (m) => this.onLeaseAcquireResult(m))
      .with(P.instanceOf(LeaseLostEvent), (m) => this.onLeaseLost(m))
      .with(P.instanceOf(AcquireRetryEvent), () => this.onAcquireRetry())
      .with(P.instanceOf(RequestRegistrationsEvent), (m) => this.onRequestRegistrations(m))
      .with(P.instanceOf(RegistrationBarrierTimeoutEvent), () => this.onRegistrationBarrierTimeout())
      .with(P.instanceOf(ConflictReleaseRetryEvent), (m) => this.onConflictReleaseRetry(m))
      .with(P.instanceOf(LeaderChangedEvent), () => this.onLeaderChanged())
      .with(P.instanceOf(CoordinatorStateLoadedEvent), (m) => this.onCoordinatorStateLoaded(m))
      .with(P.instanceOf(CoordinatorStateLoadTimeoutEvent), (m) => this.onCoordinatorStateLoadTimeout(m))
      .exhaustive();
  }

  private onReconcile(): void {
    this.reconcileLease();
  }

  private onAcquireRetry(): void {
    this.reconcileLease();
  }

  private reconcileLease(): void {
    if (!this.options.lease) return;
    const wantActive = this.isLeader();
    if (wantActive) {
      if (this.leaseState === 'held') return; // already active
      if (this.leaseState === 'acquiring') return; // already trying
      this.acquireRetryTimer?.cancel();
      this.acquireRetryTimer = null;
      this.leaseState = 'acquiring';
      void this.runAcquire();
    } else {
      if (this.leaseState === 'held') {
        // Stepped down — release so a follower can pick up faster
        // than waiting for the TTL to expire.
        void this.options.lease.release().catch((e) => this.system.log.warn(`[sharding] lease release failed`, e));
        this.leaseState = 'none';
        // Falling out of `held` already triggers our standard
        // "not-leader" cleanup via onLeaderChanged below — no extra
        // state reset needed here.
      } else if (this.leaseState === 'acquiring') {
        // Let the in-flight acquire finish; onLeaseAcquireResult will
        // notice we no longer want it and release immediately.
      } else {
        this.acquireRetryTimer?.cancel();
        this.acquireRetryTimer = null;
      }
    }
  }

  private async runAcquire(): Promise<void> {
    try {
      const got = await this.options.lease!.acquire();
      this.self.tell(new LeaseAcquireResultEvent(got));
    } catch (error) {
      this.self.tell(new LeaseAcquireResultEvent(false, error as Error));
    }
  }

  private onLeaseAcquireResult(result: LeaseAcquireResultEvent): void {
    if (this.leaseState !== 'acquiring') {
      // Spurious result — release if we somehow got it.
      if (result.got)
        void this.options.lease!.release().catch(() => {
          /* ignore */
        });
      return;
    }
    if (!result.got) {
      if (result.error) this.system.log.warn(`[sharding] lease acquire failed`, result.error);
      this.leaseState = 'none';
      this.scheduleAcquireRetry();
      return;
    }
    if (!this.isLeader()) {
      // Lost leadership during the acquire — release and let the
      // new leader (if any) take over.
      void this.options.lease!.release().catch(() => {
        /* ignore */
      });
      this.leaseState = 'none';
      return;
    }
    this.leaseState = 'held';
    this.system.log.info(`[sharding] coordinator '${this.options.typeName}' became active (lease acquired)`);
    // Drain any messages that arrived while we were acquiring.
    // Regions don't retry on a timer — they only re-ask on cluster
    // events — so without this drain a region that asked during
    // `acquiring` would sit forever on a buffered user message.
    if (this.acquireBuffer.length > 0) {
      const buffered = this.acquireBuffer;
      this.acquireBuffer = [];
      for (const { message, peer } of buffered) this.dispatchShardingMessage(message, peer);
    }
  }

  private onLeaseLost(message: LeaseLostEvent): void {
    if (this.leaseState !== 'held') return;
    this.system.log.warn(`[sharding] coordinator '${this.options.typeName}' lost lease — ${message.reason}; stepping down`);
    this.leaseState = 'none';
    // Cancel any in-flight rebalance handoff timers — those would
    // fire force-reallocations that we shouldn't be doing while
    // passive.  Pending queries get dropped (regions retry once we
    // become active again, or once cluster events flush their
    // register loop).
    for (const rebalance of this.rebalanceInProgress.values()) rebalance.timer.cancel();
    this.rebalanceInProgress.clear();
    this.dropConflictReleases();
    this.clearPendingShardHomes();
    this.acquireBuffer = [];
    // Deliberately do NOT clear `regions` or `shardHome` here.  We
    // stay leader and likely re-acquire — keeping the cached view
    // means subsequent re-acquires resume serving without waiting
    // for every region to re-register.  If another node took the
    // lease during our window and reallocated, our stale homes
    // self-correct via the standard "remote send fails →
    // MemberRemoved → invalidateHomesOnNode" flow on the regions.
    // Re-enter the acquire loop in case we're still the leader.
    this.self.tell(new ReconcileEvent());
  }

  private scheduleAcquireRetry(): void {
    const interval = this.options.acquireRetryIntervalMs ?? DEFAULT_ACQUIRE_RETRY_INTERVAL_MS;
    this.acquireRetryTimer?.cancel();
    this.acquireRetryTimer = this.system.scheduler.scheduleOnceFunction(interval, () => {
      this.self.tell(new AcquireRetryEvent());
    });
  }

  /* ------------------------- Registration requests ------------------------- */

  /**
   * Ask every region the instance before this one knew to register with this
   * one — see {@link preRestart}.
   *
   * Skipped once this node is no longer the leader: every region re-registers
   * with whoever is, on the leader change itself.  A region that has already
   * registered with this instance is not asked again; one that is only seeded
   * from a snapshot is, since seeded is exactly what it must not stay.
   */
  private onRequestRegistrations(event: RequestRegistrationsEvent): void {
    if (!this.isLeader()) return;
    for (const region of event.regions) {
      const key = regionKey(NodeAddress.fromJSON(region.node), region.path);
      if (this.regions.get(key)?.seededFromSnapshot === false) continue;
      this.requestRegistration(region);
    }
  }

  /**
   * Ask one region for its `Register` (#853, #849).  See
   * {@link RegistrationRequest} for the three ways a coordinator ends up
   * without a registration it should have, and why the request goes only to a
   * region it has a concrete reason to believe in.
   */
  private requestRegistration(region: RegionAddress): void {
    const request: RegistrationRequest = {
      kind: 'sharding.RegistrationRequest',
      coordinator: this.self.path.toString(),
    };
    this.replyTo(region.path, region.node, request);
  }

  /**
   * Every registered region that could host the type — the **full** candidate
   * set: not a proxy, not refused over its shard count, and, when the type is
   * placed by a role, on a member that carries it.
   *
   * "Could", not "can right now": membership status is deliberately not read
   * here, because two questions need the set before it is narrowed.  Whether
   * any region matches the role at all is {@link warnRoleMatchesNoRegion}'s
   * discriminating condition, and a member that went `unreachable` does not
   * stop matching it; and while the eligible set is settling,
   * {@link tryAllocate} asks the strategy over this set first.  The narrowing to
   * regions whose member is `up` is {@link observeEligibleSet}'s (#1467).
   *
   * A refused key is skipped even though it is in `regions`: the refusal only
   * keeps a refused region *out*, so an entry `applyCoordinatorState` seeded
   * before the region's own `Register` was refused is still there (#633).
   */
  private candidateRegions(): RegionEntry[] {
    const role = this.options.role;
    const out: RegionEntry[] = [];
    for (const [key, info] of this.regions) {
      if (info.proxy || this.refusedRegions.has(key)) continue;
      if (role && !(this.memberRecord(info.node)?.hasRole(role) ?? false)) continue;
      out.push([key, info]);
    }
    return out;
  }

  /** The nodes of {@link candidateRegions}, one per region, in registry order. */
  private candidates(): NodeAddress[] {
    return nodesOf(this.candidateRegions());
  }

  /**
   * The {@link candidateRegions} whose member is `up` — the **eligible** subset,
   * the only regions a shard is ever placed on — and a note of whether that set
   * changed since the last look (#1467).
   *
   * Observed at the start of every {@link tryAllocate} and every
   * {@link rebalanceTick}, the only two decisions that read it, so a change is
   * seen by the first decision it could affect without the coordinator
   * subscribing to reachability events.  The set is compared by region key: a
   * region registering again under its own key is no change, a member going
   * `unreachable` or coming back is.  The first observation of a leader term
   * counts as a change — {@link onLeaderChanged} drops the record when the term
   * ends — so a new leader settles before it rebalances, like any other change.
   *
   * Timed on the system clock rather than the wall clock, so a
   * `ManualScheduler` drives the window like every other timer here.
   */
  private observeEligibleSet(candidates: ReadonlyArray<RegionEntry> = this.candidateRegions()): RegionEntry[] {
    const eligible = candidates.filter(([, info]) => this.isUpMember(info.node));
    const keys = JSON.stringify(eligible.map(([key]) => key).sort());
    if (this.eligibleSetRecord?.keys !== keys) {
      this.eligibleSetRecord = { keys, changedAtMs: this.system.clock.now() };
    }
    return eligible;
  }

  /**
   * Whether the eligible set has gone unchanged for the membership settle
   * window, so that allocation and rebalancing may both run over it (#1467).
   *
   * Settling is not a failure state.  Shards are still placed, only never on a
   * member that is not up, and rebalancing simply waits.  What the window buys
   * is that a member which goes `unreachable` and comes back before anything
   * decides about it moves no shard that was placed before it — a shard first
   * asked for meanwhile lands on a member that is up, and may move once the
   * window has run out on the restored set — and that a member which stays
   * parked costs one round of moves rather than one every tick.  A parked
   * member does not hold the window open: it is simply not part of the set
   * that has to hold still.  A member that flaps does.  Every time it leaves
   * or rejoins the set the window starts again, so one that flips faster than
   * the window stalls rebalancing — onto a newly joined region too — for as
   * long as it flaps.
   */
  private isEligibleSetSettled(): boolean {
    const record = this.eligibleSetRecord;
    return record !== null && this.system.clock.now() - record.changedAtMs >= this.membershipSettleWindowMs;
  }

  /**
   * Say out loud that a configured role matches none of the regions that did
   * register — the one shape of "no candidates" that is a misconfiguration
   * rather than a phase of startup (#847).
   *
   * `tryAllocate` returns silently on an empty candidate set, which is correct
   * and unremarkable while nobody has registered yet.  The same silence over a
   * role that no member carries is a deployment stuck forever with every
   * message for the type accumulating in the regions' routing buffers (#849),
   * and nothing anywhere naming the cause.  Per-type in code that risk is one
   * `withRole` typo; read from a shared config file it is every sharded type on
   * every node, which is what makes it worth a line.
   *
   * Registered-but-filtered-out is the discriminating condition: with no
   * non-proxy region at all the cause is "nobody has registered", so warning
   * there would fire on every healthy cold start. One line per episode, cleared
   * as soon as an allocation succeeds, so a role that becomes wrong again is
   * still reported — the latch shape #849's buffer overflow uses.
   *
   * The remedy names both places a node's roles come from, the config key
   * `actor-ts.cluster.roles` and `ClusterOptions.withRoles`.  An operator who
   * set the role from a config file is the likeliest reader of this line, and
   * may have no code to change at all.
   */
  private warnRoleMatchesNoRegion(): void {
    const role = this.options.role;
    if (!role || this.roleMismatchWarned) return;
    const registered = Array.from(this.regions.values()).filter((r) => !r.proxy).length;
    if (registered === 0) return;
    this.roleMismatchWarned = true;
    this.log.warn(
      `[sharding] no member hosting type "${this.options.typeName}" carries role "${role}", so none of `
        + `the ${registered} registered region(s) can be allocated a shard; every message for the type will `
        + 'buffer until one does. Set actor-ts.sharding.role (or withRole) to a role the hosting nodes '
        + 'actually declare, or declare it on them with actor-ts.cluster.roles (or ClusterOptions.withRoles)',
    );
  }

  /**
   * Say that every region that could host the type is on a member that is not
   * `up`, so a request for a new shard waits — and why (#1467).
   *
   * Not {@link warnRoleMatchesNoRegion}'s case, and deliberately not its line:
   * the role, if there is one, does match, and the remedy is not a
   * configuration change but a member coming back or being decided about.
   * A member cut off by a symmetric partition comes back on its own once the
   * network heals only while it is still a member, parked at `unreachable`;
   * once it has been removed, that run is not heard from again — only a
   * restart, a new incarnation, joins — so there the decision is what ends
   * the wait (#930).  What decides about a member that
   * stopped answering depends on the downing configuration, so the line names
   * each route by its key: with a split-brain strategy, the strategy's
   * verdict; without one, the failure detector itself at `down-after` while
   * `failure-detector.auto-down` is on, and only an operator's `down` while it
   * is off — the member stays parked at `unreachable` until then.  The keys
   * come from {@link ConfigKeys}, the one place a renamed key changes; a
   * literal here once named a key that did not exist (#633).  One line per
   * episode, cleared by the next allocation that succeeds — the latch
   * {@link roleMismatchWarned} uses.
   */
  private warnNoEligibleRegion(candidateCount: number): void {
    if (this.noEligibleRegionWarned) return;
    this.noEligibleRegionWarned = true;
    const failureDetectorKeys = ConfigKeys.cluster.failureDetector;
    this.log.warn(
      `[sharding] none of the ${candidateCount} registered region(s) that can host type `
        + `"${this.options.typeName}" is on a member that is up, so no new shard of the type can be `
        + 'allocated and its messages buffer until one is. A member that stopped answering is back once '
        + 'it is heard from again, or is removed: by the split-brain strategy when one is configured '
        + `(${ConfigKeys.cluster.splitBrainResolver.activeStrategy}), and otherwise by the failure detector `
        + `at ${failureDetectorKeys.downAfter} when ${failureDetectorKeys.autoDown} is on, or by an `
        + 'operator (Cluster.down, POST /cluster/down) when it is off',
    );
  }

  /** {@link shardCountsOf} over the whole registry. */
  private currentShardCounts(): Map<string, Set<number>> {
    return shardCountsOf(this.regions.values());
  }

  /**
   * {@link shardCountsOf} over every registered region whose member is `up` —
   * the eligible regions, and with them the ones that are no candidate: refused
   * over their shard count, or on a member without the type's role.  What
   * {@link rebalanceTick} shows the strategy, and why it is wider than the
   * candidates is said there (#1467).
   */
  private shardCountsOnUpMembers(): Map<string, Set<number>> {
    return shardCountsOf(Array.from(this.regions.values()).filter((info) => this.isUpMember(info.node)));
  }

  /* ------------------------------- Handlers -------------------------------- */

  private onBeginHandOffAcknowledgment(): void {
    /* informational only */
  }

  /**
   * A region says it is still there (#853).
   *
   * The frame carries no claim beyond its own identity, so the handler has
   * nothing to adjudicate — see {@link RegionHeartbeat} for why a periodic
   * re-`Register` was not an option.
   *
   * A beat from a region this coordinator holds no entry for is answered with
   * a {@link RegistrationRequest}.  Most of the time that region is about to
   * register anyway — it beat before its registration landed, or a leader
   * change cleared the map — and the request costs one round trip it would
   * have made regardless.  But one case has nothing else to fix it: a region
   * this coordinator evicted whose {@link RegionEvicted} was lost.  That region
   * believes it is registered, keeps the shards that were re-homed, and has no
   * event coming that would make it register again; until it does,
   * `ClusterSharding.isRegistered` on its node keeps reading `true` about a
   * registration that no longer exists.  The request bounds that to one beat.
   * Not sent to a region refused this term, which has not beaten and would
   * not answer.
   */
  private onRegionHeartbeat(message: RegionHeartbeat): void {
    const info = this.regionFor(message.region, message.node);
    if (!info) {
      const key = regionKey(NodeAddress.fromJSON(message.node), message.region);
      if (!this.refusedRegions.has(key)) this.requestRegistration({ path: message.region, node: message.node });
      return;
    }
    const now = Date.now();
    info.lastSeenAtMs = now;
    info.lastHeartbeatAtMs = now;
  }

  /**
   * The registry entry a frame's `(region, node)` pair names, if there is one.
   *
   * The address is safe to rebuild here even though `NodeAddress.fromJSON`
   * throws on a shape the wire is free to send: `maySpeakFor` has already
   * compared this very field against the authenticated peer, so anything that
   * reaches a handler matched a real member's address.
   */
  private regionFor(path: string, nodeData: NodeAddressData): RegionInfo | undefined {
    return this.regions.get(regionKey(NodeAddress.fromJSON(nodeData), path));
  }

  /**
   * Note that a region spoke, whatever it said (#853).
   *
   * Called from every coordinator-inbound kind that names a region *and* the
   * node hosting it, which is what `regionKey` needs to resolve one:
   * `GetShardHome`, `HandOffComplete` and `ShardRegionStats`.  A region under
   * load therefore never needs the beat at all, and the beat only has to cover
   * an idle one.
   *
   * `EntityStarted` / `EntityStopped` name no region and are deliberately not
   * here.  The peer alone could be matched against `RegionInfo.node`, but a
   * node may host a proxy and a real region for the same type, and refreshing
   * both on one frame would credit liveness to a region that said nothing.
   *
   * It deliberately does **not** touch `lastHeartbeatAtMs`: ordinary traffic
   * says the region is alive, not that it has opted into being swept when it
   * stops.  Only the beat says that.
   */
  private markRegionSeen(path: string, nodeData: NodeAddressData): void {
    const info = this.regionFor(path, nodeData);
    if (info) info.lastSeenAtMs = Date.now();
  }

  /**
   * A `sharding.` kind no arm above claims, from a frame the authority gate
   * let through.  Two things land here: a kind meant for a region rather than
   * the coordinator — a `ShardHome`, a `HandOff` — and one this build does not
   * know at all, a newer member's protocol.  `claimedNode` reads no address
   * from either, so `maySpeakFor` has nothing to compare and an authenticated
   * peer's frame of either kind reaches this arm, on the leader only.
   *
   * Declined through `unhandled`, so it is a dead letter naming this
   * coordinator and a tick of `actor_unhandled_total{class="ShardCoordinator"}`
   * — on the peer path with no sender, since the frame was re-enqueued
   * without one.  Healthy traffic never reaches this arm —
   * `tests/multi-node/ShardingUnhandledArms.test.ts` holds the counter at zero
   * through a rebalance, a region stop and a leader failover.
   */
  private onUnhandled(message: ShardingMessage): void {
    this.unhandled(message);
  }

  /**
   * A region claiming a different shard count than this coordinator governs is
   * refused outright (#633).
   *
   * `hash(entityId) % numShards` is computed independently on every node, so
   * two counts split the routing: entity `x` hashes to 45 under 64 shards and
   * to 13 under 32, both nodes own the shard their own hash produced, and both
   * instantiate `x` — at `shard-13/x` and `shard-45/x`, paths that never
   * collide, which is why nothing warned.  The bound added in #583 catches only
   * one direction of this (a region asking for an id above the coordinator's
   * range) and turns it into a silent hang; the other direction passes cleanly
   * and double-homes.  Refusing the registration is what makes both directions
   * fail the same, loud way: an unregistered region is never a placement
   * candidate, so it can never be handed a shard to double-home.
   *
   * Compared against the coordinator's own configured count rather than the
   * first registrant's, which is not a durable authority — `onLeaderChanged`
   * clears `regions` wholesale and `applyCoordinatorState` restores no shard
   * count, so "first" would be re-decided at every election.
   */
  private isAgreedNumShards(message: RegisterRegion): boolean {
    const key = regionKey(NodeAddress.fromJSON(message.node), message.region);
    if (message.numShards === this.options.numShards) {
      this.refusedRegions.delete(key);
      return true;
    }
    this.refusedRegions.add(key);
    this.log.error(
      `refusing to register region ${sanitizeWireTextForLog(message.region)} `
        + `on ${sanitizeNodeAddressForLog(NodeAddress.fromJSON(message.node))} `
        + `for type "${this.options.typeName}": it hashes with numShards=${sanitizeWireTextForLog(message.numShards)} but this `
        + `coordinator governs the type with numShards=${this.options.numShards}. Routing would split `
        + `and the same entity id would run on both nodes at once.`,
    );
    const refusal: RegisterRefused = {
      kind: 'sharding.RegisterRefused',
      coordinator: this.self.path.toString(),
      numShards: this.options.numShards,
      regionNumShards: message.numShards,
    };
    this.replyTo(message.region, message.node, refusal);
    return false;
  }

  private onRegister(message: RegisterRegion): void {
    const node = NodeAddress.fromJSON(message.node);
    if (!this.isAgreedNumShards(message)) {
      // Refused, but heard from: a refused region is never a placement
      // candidate and gives its shards up, so it is not one to wait for.
      this.noteRegistered(node);
      return;
    }
    // Ahead of everything below that can send this region a directive — the
    // conflict release at the end of this handler is one (#1214).
    this.adoptReportedShardTokens(message);
    const hostedShards = this.acceptedHostedShards(message);
    const key = regionKey(node, message.region);
    this.releaseHomesOfPreviousRun(key, node, hostedShards);
    // Judged against the map as it stands *before* any write below — the whole
    // point is that the claim does not get to decide what it is compared with.
    const verdict = this.adjudicateClaim(key, hostedShards);
    this.regions.set(key, {
      node,
      path: message.region,
      proxy: message.proxy,
      shards: verdict.owned,
      // A registration is the loudest possible "I am here", so a re-registering
      // region gets a full `stale-after` to produce its first beat (#853).  The
      // beat record is carried across a re-registration rather than reset: a
      // region that has proved it beats does not stop being a sweep candidate
      // because a leader change made it register again.
      lastSeenAtMs: Date.now(),
      lastHeartbeatAtMs: this.regions.get(key)?.lastHeartbeatAtMs ?? null,
      // And registering ends a seeded entry's grace: the region is demonstrably
      // there, so from here it is judged like any registered one — on its beat
      // record, which is carried above and never invented here.
      seededFromSnapshot: false,
    });
    for (const shardId of verdict.adopted) {
      const previous = this.shardHome.get(shardId);
      // Defensive, and one line: under the classification above an adopted id's
      // previous home is either absent, this same key, or a key that has left
      // `regions`, so the optional call is a no-op today.  It is what keeps
      // "ownership moving away clears the old owner's set" true by construction
      // rather than by case analysis, for whichever write path drifts next.
      if (previous !== undefined && previous !== key) this.regions.get(previous)?.shards.delete(shardId);
      this.shardHome.set(shardId, key);
    }
    const ack: RegisterAcknowledgment = {
      kind: 'sharding.RegisterAcknowledgment',
      coordinator: this.self.path.toString(),
    };
    this.replyTo(message.region, message.node, ack);
    this.settleConflictReleasesOf(key, verdict.conflicting);
    // Strictly after the acknowledgment: the ack is what cancels the claimant's
    // 500 ms register retry (`ShardRegion.onRegisterAcknowledgment`), and a
    // directive that overtakes it lands on a region still re-registering.
    this.releaseConflictingShards(key, message, verdict.conflicting);

    // Adopted only.  Run over the whole claim these would answer a pending
    // `GetShardHome` for a shard this registration did not get, and re-ship the
    // entire remembered-entity registry of a shard to the region that just lost
    // the argument about owning it.
    for (const shardId of verdict.adopted) this.flushPending(shardId);

    if (this.options.rememberEntities) {
      for (const shardId of verdict.adopted) this.shipRememberedEntities(shardId);
    }
    this.afterShardMapChange();
    this.noteRegistered(node);
  }

  /**
   * A region whose entry was seeded from a snapshot registers from a different
   * incarnation of its node than the one the snapshot recorded: the homes the
   * snapshot gave that entry belong to a process that is gone (#1272).
   *
   * Region keys are `host:port` plus a path and carry no incarnation, so a node
   * restarted at the same address re-registered under the very key its previous
   * run's shards were filed under, and kept every one of them — `adjudicateClaim`
   * merges the homes the map already assigns to a key into what it owns.  A
   * fresh process hosts nothing it did not just claim; the shards the old run
   * held have meanwhile been taken over elsewhere, and handing the new run their
   * homes made the coordinator answer `GetShardHome` with a region that starts
   * them a second time.  So the homes it does not claim are released, and are
   * placed again on demand, after the region that really runs them has claimed
   * them.
   *
   * Only on a known, differing incarnation: the same run re-registering after a
   * leader change may legitimately hold a home its claim does not show yet — a
   * `ShardHome` the previous leader sent and the region had not acted on.
   */
  private releaseHomesOfPreviousRun(key: string, node: NodeAddress, claimed: ReadonlySet<number>): void {
    const seeded = this.regions.get(key);
    if (seeded?.seededFromSnapshot !== true) return;
    const recordedRun = seeded.node.incarnation;
    if (recordedRun === undefined || node.incarnation === undefined || recordedRun === node.incarnation) return;
    let released = 0;
    for (const [shardId, home] of Array.from(this.shardHome)) {
      if (home !== key || claimed.has(shardId)) continue;
      this.shardHome.delete(shardId);
      seeded.shards.delete(shardId);
      released += 1;
    }
    if (released === 0) return;
    this.log.info(
      `[sharding] ${node} restarted since the coordinator-state snapshot of "${this.options.typeName}" was `
        + `taken; releasing the ${released} shard home(s) the snapshot gave its previous run`,
    );
  }

  /* ------------------------- Registration barrier ------------------------- */

  /**
   * Hold every new shard placement for {@link registrationWindowMs} after
   * this coordinator becomes leader, and longer while a state load is
   * outstanding (#1272).  The awaited members are tracked so the window's
   * end can name the ones that never registered.
   *
   * A coordinator runs on every node and takes authority from `isLeader()`, so a
   * leader change hands it over with no protocol between the outgoing and the
   * incoming instance — the shape #949 closed for the singleton.  The incoming
   * one starts from an empty map, and the regions learn of the change through
   * gossip, each at its own moment.  Placing a shard in that window decides on a
   * map that does not yet hold the region already running it: a node restarted
   * at the lowest address, or one that joins with it, becomes leader at once,
   * and the first `GetShardHome` it answers places the shard on itself while a
   * survivor still hosts it.  The claim that would have said so arrives a gossip
   * round later and can only release the stale copy after the fact.
   *
   * So placement waits for the claims.  Nothing needs asking: every region
   * re-registers, `hostedShards` and all, on the `LeaderChanged` it observes,
   * and retries every 500 ms until acknowledged.  A `GetShardHome` for a shard
   * that a registration has already homed is answered at once — the barrier
   * holds only what would need a *new* home, as a pending request.
   *
   * Which members are waited for: every `up` member but this one, narrowed to
   * the type's role when it has one.  Members outside the role run at most a
   * proxy, which hosts nothing.  A member that leaves the cluster stops being
   * waited for; one that never registers — it has not started the type, or it
   * is unreachable — is what the window is for.  Its end logs which members it
   * gave up on and that uniqueness was not proven for them, as the singleton's
   * hand-over does; the lease stays the hard guarantee.
   *
   * The set is this node's view when the term began, and the node this exists
   * for — one that has just joined — may hear of a member only later.  So the
   * window's end reads the view again: a member it had not considered yet gets
   * a window of its own, and the log names every member missing *then* (#1882,
   * see {@link onRegistrationBarrierTimeout}).
   *
   * Only at a leader *change* with other members already up: a cluster's first
   * leader founds it alone, and the members that join it afterwards do not move
   * the leader, so a forming cluster places shards without waiting.
   */
  private beginRegistrationBarrier(): void {
    this.endRegistrationBarrierQuietly();
    const considered = this.peersThatMayHostShards();
    const awaiting = this.unregistered(considered);
    const loading = this.options.coordinatorStateStore !== undefined;
    if (awaiting.size === 0 && !loading) return;
    const timeoutMs = this.registrationWindowMs();
    const windowTimer =
      awaiting.size === 0
        ? null
        : this.system.scheduler.scheduleOnceFunction(timeoutMs, () => {
            this.self.tell(new RegistrationBarrierTimeoutEvent());
          });
    const term = this.leaderTerm;
    const loadTimer = !loading
      ? null
      : this.system.scheduler.scheduleOnceFunction(this.coordinatorStateLoadTimeoutMs(), () => {
          this.self.tell(new CoordinatorStateLoadTimeoutEvent(term));
        });
    this.registrationBarrier = {
      awaiting,
      considered,
      waitedMs: windowTimer === null ? 0 : timeoutMs,
      windowTimer,
      windowElapsed: windowTimer === null,
      loading,
      loadTimer,
    };
    this.log.debug(
      `[sharding] coordinator '${this.options.typeName}' became leader; holding shard placement until `
        + `${awaiting.size} member(s) have registered (at most ${timeoutMs} ms)`
        + (loading ? ` and its coordinator state has loaded (at most ${this.coordinatorStateLoadTimeoutMs()} ms)` : ''),
    );
  }

  /**
   * How long the barrier waits for the coordinator-state load:
   * `coordinatorStateLoadTimeoutMs`, ten seconds unless configured (#1188).
   */
  private coordinatorStateLoadTimeoutMs(): number {
    return this.options.coordinatorStateLoadTimeoutMs ?? DEFAULT_COORDINATOR_STATE_LOAD_TIMEOUT_MS;
  }

  /**
   * Lift the barrier once nothing holds it any more: the load is done, and
   * every awaited member has registered or the registration window ran out.
   */
  private endRegistrationBarrierIfDone(): void {
    const barrier = this.registrationBarrier;
    if (barrier === null || barrier.loading) return;
    // The window is a floor as well as a ceiling.  The awaited set is this
    // node's view of who is up when the term began, and a node that has just
    // joined — the restarted lowest address, which is the case this exists
    // for — may not have heard of every member yet.  Lifting the moment the
    // members it knows of have registered placed a shard that a member it had
    // not heard of still ran (#1272, measured 2 of 20 under load).
    if (barrier.windowElapsed) this.endRegistrationBarrier();
  }

  /**
   * How long {@link beginRegistrationBarrier} waits at most: as long as the
   * leader change takes to reach the other members by gossip, plus one region
   * register retry — {@link COORDINATOR_REGISTRATION_GOSSIP_ROUNDS} explains the
   * rounds — and never longer than `handOffTimeoutMs`, the coordinator's bound
   * on any hand-off.
   */
  private registrationWindowMs(): number {
    const propagation =
      COORDINATOR_REGISTRATION_GOSSIP_ROUNDS * this.options.cluster._gossipIntervalMs + DEFAULT_REGISTER_RETRY_INTERVAL_MS;
    return Math.min(propagation, this.options.handOffTimeoutMs ?? DEFAULT_HAND_OFF_TIMEOUT_MS);
  }

  /** A region of `node` registered: one member fewer to wait for. */
  private noteRegistered(node: NodeAddress): void {
    this.stopAwaiting(node.toString());
  }

  /** `key` no longer holds the barrier up — it registered, or it left the cluster. */
  private stopAwaiting(key: string): void {
    const barrier = this.registrationBarrier;
    if (barrier === null || !barrier.awaiting.delete(key)) return;
    this.endRegistrationBarrierIfDone();
  }

  /**
   * Gave up waiting: place shards anyway, and say what was not proven.  The
   * same trade the singleton's hand-over timeout makes — availability over
   * uniqueness — and the same remedy for a deployment that will not make it:
   * a lease on the coordinator.
   *
   * Unless the view grew meanwhile (#1882).  The missing members are read from
   * the view as it is now, not from the term start's snapshot, which held
   * neither a member this node has only just heard of nor its absence from the
   * log line.  A member missing now that the barrier never considered gets a
   * window of its own — it has had none to hear of the leader change in and
   * register — and the extensions together stay inside `handOffTimeoutMs`.
   * Members known at term start never extend the wait: a type started on only
   * some nodes pays the window once per leader change, as
   * {@link COORDINATOR_REGISTRATION_GOSSIP_ROUNDS} intends.
   */
  private onRegistrationBarrierTimeout(): void {
    const barrier = this.registrationBarrier;
    if (barrier === null) return;
    const missingNow = this.unregistered(this.peersThatMayHostShards());
    const newcomers = Array.from(missingNow).filter((key) => !barrier.considered.has(key));
    const budgetMs = (this.options.handOffTimeoutMs ?? DEFAULT_HAND_OFF_TIMEOUT_MS) - barrier.waitedMs;
    if (newcomers.length > 0 && budgetMs > 0) {
      this.extendRegistrationBarrier(barrier, newcomers, Math.min(this.registrationWindowMs(), budgetMs));
      return;
    }
    barrier.windowElapsed = true;
    if (missingNow.size === 0) {
      this.endRegistrationBarrierIfDone();
      return;
    }
    const missing = Array.from(missingNow).sort();
    // At info, not warn: the common reason is a member that does not run this
    // type at all, which is a legitimate deployment and would otherwise warn on
    // every leader change.
    this.log.info(
      `[sharding] coordinator '${this.options.typeName}' places shards without a registration from `
        + `${missing.join(', ')}, ${barrier.waitedMs} ms after becoming leader. If one of them runs `
        + 'the type, a shard it still hosts may be started a second time until its registration releases it; '
        + 'a lease on the coordinator is what rules that out.',
    );
    this.endRegistrationBarrierIfDone();
  }

  /** Wait another `windowMs` for `newcomers`, members the view gained during the window (#1882). */
  private extendRegistrationBarrier(barrier: RegistrationBarrier, newcomers: readonly string[], windowMs: number): void {
    for (const key of newcomers) {
      barrier.considered.add(key);
      barrier.awaiting.add(key);
    }
    barrier.waitedMs += windowMs;
    barrier.windowTimer?.cancel();
    barrier.windowTimer = this.system.scheduler.scheduleOnceFunction(windowMs, () => {
      this.self.tell(new RegistrationBarrierTimeoutEvent());
    });
    this.log.debug(
      `[sharding] coordinator '${this.options.typeName}' heard of ${newcomers.slice().sort().join(', ')} during `
        + `its registration window; holding shard placement ${windowMs} ms longer`,
    );
  }

  /**
   * Every `up` member but this one that may host this type's shards: all of
   * them, narrowed to the type's role when it has one.  Keyed by
   * `NodeAddress.toString()`.
   */
  private peersThatMayHostShards(): Set<string> {
    const self = this.options.cluster.selfAddress;
    const role = this.options.role;
    const peers = new Set<string>();
    for (const member of this.options.cluster.upMembers()) {
      if (member.address.equals(self)) continue;
      if (role && !member.hasRole(role)) continue;
      peers.add(member.address.toString());
    }
    return peers;
  }

  /** The members of `peers` no region has registered from yet. */
  private unregistered(peers: ReadonlySet<string>): Set<string> {
    const missing = new Set(peers);
    for (const info of this.regions.values()) missing.delete(info.node.toString());
    return missing;
  }

  /** Lift the barrier and serve what it held: answer what has a home, place the rest. */
  private endRegistrationBarrier(): void {
    this.endRegistrationBarrierQuietly();
    if (!this.isActive()) return;
    for (const shardId of Array.from(this.pending.keys())) {
      const home = this.shardHome.get(shardId);
      if (home !== undefined && this.regions.has(home)) {
        this.flushPending(shardId);
      } else if (!this.rebalanceInProgress.has(shardId)) {
        this.tryAllocate(shardId);
      }
    }
  }

  private endRegistrationBarrierQuietly(): void {
    this.registrationBarrier?.windowTimer?.cancel();
    this.registrationBarrier?.loadTimer?.cancel();
    this.registrationBarrier = null;
  }

  /**
   * Split an accepted claim into what this registration may take and what it
   * may not (#948).
   *
   * `hostedShards` is a region's statement about *itself*, and #712 made the
   * sender honest — the frame is attributed to the peer and its ids are in
   * range — without making the claim true.  A region whose `localShards` has
   * gone stale keeps claiming what it used to own: nothing clears that set when
   * a node is downed by a false positive (`ShardRegion.invalidateHomesOnNode`
   * deliberately leaves it alone), and `ensureRegistered()` re-sends the claim
   * on every `MemberUp`, `MemberRemoved` and `LeaderChanged` plus a 500 ms
   * retry.  Written straight into `shardHome`, that takes the shard back from
   * whoever took over and runs the same entity ids on both nodes — two writers
   * on one `persistenceId` for a `PersistentActor`.
   *
   * So an id is **adopted** only when the map does not already hand it to
   * somebody else: no home at all, a home naming a key that has since left
   * `regions` (a leader term that cleared the map, or a terminated region whose
   * entry dangled), or a home that is this claimant's already.  An id homed to a
   * *different* key that is still registered is **conflicting**: ownership does
   * not move, and the claimant is released from it instead.
   *
   * `owned` is what `RegionInfo.shards` becomes, and it is a **merge**, not the
   * claim.  `tryAllocate` writes `shardHome[N] = K` and `K.shards.add(N)` and
   * only then pushes `ShardHome` at K, so a `Register` from K that was already
   * in flight carries a `localShards` without N and used to drop N from
   * `RegionInfo.shards` while `shardHome` still named K — after which
   * `onRegionTerminated(K)` iterates `info.shards` and never reallocates N, and
   * `snapshotCoordinatorState` persists the hole.  Adding back every id
   * `shardHome` already assigns to this key closes that in the same pass.
   *
   * The guard shape is `applyCoordinatorState`'s (`regions.has` / `!shardHome.has`
   * before writing).  A fresh leader term clears `regions` and `shardHome`
   * wholesale, so in the first moments of a term every claim is unowned and the
   * rule degenerates to first-claim-wins by mailbox order.  What keeps a
   * *placement* out of that window is {@link beginRegistrationBarrier}: no shard
   * is given a new home until the other members' regions have claimed theirs,
   * so the first claim is the running copy's rather than a fresh allocation.  A
   * double-homing that predates the election is still not resolved here; the
   * conflict path releases it on the claimant's registration.
   */
  private adjudicateClaim(key: string, claimed: ReadonlySet<number>): ClaimVerdict {
    const adopted = new Set<number>();
    const conflicting = new Set<number>();
    for (const shardId of claimed) {
      const home = this.shardHome.get(shardId);
      if (home === undefined || home === key || !this.regions.has(home)) {
        adopted.add(shardId);
        continue;
      }
      conflicting.add(shardId);
    }
    const owned = new Set<number>(adopted);
    for (const [shardId, home] of this.shardHome) {
      if (home === key) owned.add(shardId);
    }
    return { adopted, conflicting, owned };
  }

  /**
   * Tell a claimant to give up the shards it does not own.
   *
   * A `HandOff` rather than an authoritative `ShardHome`.  A `ShardHome` naming
   * another region does stop a copy that still runs on the receiver (#953), but
   * as a release that answers nobody; `onHandOff` stops it as a hand-off — it
   * marks the shard `handing-off`, acknowledges, forgets its entities and stops
   * the `Shard`, so a persistent entity runs `postStop` and flushes before the
   * true owner's copy takes traffic — and its `HandOffComplete` is what a
   * tracked release can wait on.  Nothing new is needed for it — the frame is in the protocol
   * and `replyTo` already authenticates the local leg.
   *
   * Deliberately **not** recorded in `rebalanceInProgress`.  That map's timeout
   * callback deletes `shardHome[shardId]` and reallocates, which here would
   * destroy the *true owner's* ownership on a timer over a hand-off it never
   * agreed to.  It is tracked in {@link conflictReleases} instead, which only
   * ever repeats the hand-off ({@link trackConflictRelease}); the claimant's
   * `HandOffComplete` ends that and reallocates nothing.
   *
   * A shard already mid-rebalance is skipped for the mirror-image reason:
   * `onHandOffComplete` checks no ownership and is handed no peer (#1231), so
   * the claimant's completion would end the true owner's genuine rebalance
   * early. Its stale copy stays up for now — the status quo for that id, minus
   * the map corruption — and the next registration releases it once the
   * rebalance has finished.
   */
  private releaseConflictingShards(key: string, message: RegisterRegion, conflicting: ReadonlySet<number>): void {
    if (conflicting.size === 0) return;
    const owners = new Set<string>();
    let released = 0;
    for (const shardId of conflicting) {
      // The owner's *address*, never its region key: a key carries the
      // caller-chosen path it was built from, and this line is reachable by
      // anyone who can register.  Every conflicting id has a registered owner by
      // construction, so nothing is lost by having no fallback.
      const owner = this.regions.get(this.shardHome.get(shardId) ?? '');
      if (owner) owners.add(owner.node.toString());
      if (this.rebalanceInProgress.has(shardId)) continue;
      this.sendToRegion(key, { kind: 'sharding.HandOff', shardId, token: this.nextShardToken(shardId) });
      this.trackConflictRelease(shardId, key);
      released += 1;
    }
    // One line per registration, never one per id — the same rule
    // `acceptedHostedShards` states, and for the same reason: the claim is
    // caller-sized, and a stale region re-registers on every membership event.
    this.log.warn(
      `[sharding] region ${sanitizeWireTextForLog(message.region)} `
        + `on ${sanitizeNodeAddressForLog(NodeAddress.fromJSON(message.node))} claimed `
        + `${conflicting.size} shard(s) of type "${this.options.typeName}" that ${Array.from(owners).sort().join(', ')} `
        + `already own${owners.size === 1 ? 's' : ''}; ownership stays put and ${released} hand-off(s) were sent `
        + `to give the stale copies up`,
    );
  }

  /**
   * Keep a conflict release going until the claimant has given the shard up
   * (#1272).
   *
   * {@link releaseConflictingShards} sent its `HandOff` once and forgot it, and
   * a region drops one for ordinary reasons: it does not yet believe this node
   * hosts the coordinator — the gap after a leader change — or the shard is
   * mid-stop for another reason.  The claimant re-registers only on a member
   * or leader event, or on its register retry before an acknowledgment, so on
   * a stable cluster a dropped `HandOff` left the stale copy running beside the
   * owner indefinitely.  Now the hand-off is repeated every
   * {@link conflictReleaseRetryMs} until one of these says it is done: the
   * claimant's `HandOffComplete`, a registration of it that no longer claims
   * the shard, the claimant or the owner leaving, or the end of this leader
   * term — or until {@link CONFLICT_RELEASE_MAX_ATTEMPTS} sends have gone
   * unanswered, which is logged once.
   */
  private trackConflictRelease(shardId: number, claimant: string): void {
    const existing = this.conflictReleases.get(shardId);
    if (existing?.claimant === claimant) return;
    if (existing) existing.timer.cancel();
    this.conflictReleases.set(shardId, { claimant, attempts: 1, timer: this.scheduleConflictReleaseRetry(shardId) });
  }

  private scheduleConflictReleaseRetry(shardId: number): Cancellable {
    return this.system.scheduler.scheduleOnceFunction(this.conflictReleaseRetryMs(), () => {
      this.self.tell(new ConflictReleaseRetryEvent(shardId));
    });
  }

  /**
   * How long a conflict release waits for its claimant before repeating the
   * `HandOff`: {@link CONFLICT_RELEASE_RETRY_INTERVAL_MS}, never longer than
   * `handOffTimeoutMs`, the coordinator's bound on any hand-off.
   */
  private conflictReleaseRetryMs(): number {
    return Math.min(CONFLICT_RELEASE_RETRY_INTERVAL_MS, this.options.handOffTimeoutMs ?? DEFAULT_HAND_OFF_TIMEOUT_MS);
  }

  private onConflictReleaseRetry(event: ConflictReleaseRetryEvent): void {
    const release = this.conflictReleases.get(event.shardId);
    if (!release) return;
    const home = this.shardHome.get(event.shardId);
    // Nothing left to release: the claimant is gone, or it is the owner after
    // all, or the shard has no owner whose copy the claimant's would shadow.
    if (!this.regions.has(release.claimant) || home === undefined || home === release.claimant || !this.regions.has(home)) {
      this.endConflictRelease(event.shardId);
      return;
    }
    if (release.attempts >= CONFLICT_RELEASE_MAX_ATTEMPTS) {
      const claimantNode = this.regions.get(release.claimant)?.node.toString() ?? 'a departed region';
      this.log.warn(
        `[sharding] ${claimantNode} has not given up shard ${event.shardId} of "${this.options.typeName}" after `
          + `${release.attempts} hand-off(s); its stale copy may still run until it registers again`,
      );
      this.endConflictRelease(event.shardId);
      return;
    }
    // A rebalance of the shard is under way: its own hand-off is the one in
    // flight, so this one waits a round rather than crossing it.
    if (!this.rebalanceInProgress.has(event.shardId)) {
      this.sendToRegion(release.claimant, {
        kind: 'sharding.HandOff',
        shardId: event.shardId,
        token: this.nextShardToken(event.shardId),
      });
      release.attempts += 1;
    }
    release.timer = this.scheduleConflictReleaseRetry(event.shardId);
  }

  /** A registration from `key` that no longer claims a shard ends that shard's release. */
  private settleConflictReleasesOf(key: string, stillConflicting: ReadonlySet<number>): void {
    for (const [shardId, release] of Array.from(this.conflictReleases)) {
      if (release.claimant === key && !stillConflicting.has(shardId)) this.endConflictRelease(shardId);
    }
  }

  private endConflictRelease(shardId: number): void {
    this.conflictReleases.get(shardId)?.timer.cancel();
    this.conflictReleases.delete(shardId);
  }

  private dropConflictReleases(): void {
    for (const release of this.conflictReleases.values()) release.timer.cancel();
    this.conflictReleases.clear();
  }

  /**
   * The ids from a `Register` claim this coordinator is willing to record.
   *
   * `hostedShards` is the one coordinator input that is a caller-*sized* array,
   * and `onRegister` used to write a `shardHome` entry for every entry in it
   * with no range check and no length cap — while `onGetShardHome`, the other
   * write path into the same map, has had the bound since #583.  So a single
   * frame could plant millions of out-of-range ids in state that is broadcast to
   * every region and persisted to `coordinatorStateStore`, and the growth
   * survived restarts (#712, #948).
   *
   * Both bounds fall out of one rule.  A shard id is `hash(entityId) %
   * numShards`, so the accepted set can only ever hold ids in
   * `0 .. numShards - 1` — which means it is *full* at `numShards` entries and
   * nothing later in the array can add to it.  The range check is therefore the
   * length cap as well, and the early exit is what keeps an over-long claim from
   * costing a `flushPending` and a `shipRememberedEntities` per entry.  Iterating
   * the set rather than the array does the same for duplicates.
   *
   * The surplus is dropped rather than the whole registration refused: a region
   * that disagrees about `numShards` already has its own loud verdict (#633),
   * and refusing here would take a misbehaving region's *legitimate* shards down
   * with the bad ids.
   */
  private acceptedHostedShards(message: RegisterRegion): ReadonlySet<number> {
    const claimed: readonly unknown[] = Array.isArray(message.hostedShards) ? message.hostedShards : [];
    const accepted = new Set<number>();
    let scanned = 0;
    for (const shardId of claimed) {
      if (accepted.size >= this.options.numShards) break;
      scanned += 1;
      if (this.isShardIdInRange(shardId)) accepted.add(shardId);
    }
    if (accepted.size !== claimed.length) {
      // One line per registration, never one per id: the claim is caller-sized,
      // so a per-id warning is itself the amplification.
      this.log.warn(
        `[sharding] region ${sanitizeWireTextForLog(message.region)} claimed ${claimed.length} `
          + `hosted shard(s) for type `
          + `"${this.options.typeName}"; keeping ${accepted.size} after scanning ${scanned} — the rest `
          + `were duplicates or outside 0..${this.options.numShards - 1}`,
      );
    }
    return accepted;
  }

  /**
   * The freshness token for the next directive about `shardId` (#1214): strictly
   * above every token this coordinator issued or heard of for the shard, and no
   * lower than its wall clock.
   *
   * **How the order survives a coordinator change, without persistence.**  The
   * counter lives in memory, so a new coordinator — another node after a
   * failover, or this one after a restart — starts without it.  Two things carry
   * the order across anyway:
   *
   * - **What the regions have seen.**  A region refuses only a token not newer
   *   than the last one *it* saw, and every region reports those in its
   *   `Register` ({@link adoptReportedShardTokens}), which it sends on every
   *   leader change and on a {@link RegistrationRequest}.  So no directive this
   *   coordinator sends a registered region is refused for being old — the
   *   order is monotonic for the regions, which are the only parties that
   *   compare it, and that part needs no clock.
   * - **The wall-clock floor.**  It is what outdates a frame the previous
   *   coordinator sent and no region has seen yet — one still in a connection's
   *   pending buffer, which is the frame this token exists for.  Such a frame
   *   was drawn no higher than the previous coordinator's clock when it was sent
   *   (plus one per directive issued for the shard within that millisecond), so
   *   this coordinator's tokens outrank it once its clock is past that — which
   *   holds unless the two clocks disagree by more than the failover took,
   *   seconds at the least.  The same assumption #950 makes of
   *   coordinator-state snapshots.
   *
   * Persisting the counter with the coordinator state would add nothing the two
   * do not already give: the store is optional and off by default, and its save
   * is coalesced and asynchronous, so the last token issued is exactly the one
   * it may not hold.
   */
  private nextShardToken(shardId: number): number {
    const token = Math.max((this.shardTokens.get(shardId) ?? 0) + 1, Date.now());
    this.shardTokens.set(shardId, token);
    return token;
  }

  /**
   * The shard's token as it stands, for a `ShardHome` that repeats a placement
   * rather than making one — a lookup's answer.  It need not be newer than what
   * the region holds, since a region never refuses a `ShardHome` over its age;
   * a shard with no token yet (adopted from a `Register` claim or a snapshot)
   * draws its first one.
   */
  private currentShardToken(shardId: number): number {
    return this.shardTokens.get(shardId) ?? this.nextShardToken(shardId);
  }

  /**
   * Raise this coordinator's tokens to what a registering region has seen
   * (#1214) — see {@link nextShardToken}.
   *
   * The report is caller-sized and caller-written, so it is read the way
   * {@link acceptedHostedShards} reads a claim: at most `numShards` entries
   * scanned, an id out of range or a token that is no positive safe integer
   * skipped.  And a token further ahead of this node's clock than
   * {@link MAX_WALL_CLOCK_SKEW_MS} is skipped too: no coordinator issued it, and
   * adopted it would pin the shard's every later token near the top of the safe
   * integers — one member's word turning every hand-off of the shard into a
   * refusal.  One line per registration, never one per entry.
   */
  private adoptReportedShardTokens(message: RegisterRegion): void {
    const reported: readonly unknown[] = Array.isArray(message.shardTokens) ? message.shardTokens : [];
    const ceiling = Date.now() + MAX_WALL_CLOCK_SKEW_MS;
    const scanned = reported.slice(0, this.options.numShards);
    let skipped = reported.length - scanned.length;
    for (const entry of scanned) {
      const [shardId, token] = Array.isArray(entry) ? (entry as unknown[]) : [];
      if (!this.isShardIdInRange(shardId) || !isShardToken(token) || token > ceiling) {
        skipped += 1;
        continue;
      }
      if (token > (this.shardTokens.get(shardId) ?? 0)) this.shardTokens.set(shardId, token);
    }
    if (skipped > 0) {
      this.log.warn(
        `[sharding] region ${sanitizeWireTextForLog(message.region)} reported ${reported.length} shard `
          + `token(s) for type "${this.options.typeName}"; skipped ${skipped} — out of range, not a token, `
          + `beyond the first ${this.options.numShards}, or more than ${MAX_WALL_CLOCK_SKEW_MS} ms ahead of this clock`,
      );
    }
  }

  /**
   * One meaningful change to `regions` / `shardHome`: persist the snapshot and
   * tell every region.  Both are coalesced, so calling this per mutation
   * during a rebalance burst is fine.
   */
  private afterShardMapChange(): void {
    this.scheduleCoordinatorStateSave();
    this.scheduleShardMapPublish();
  }

  /**
   * A shard id is `hash(entityId) % numShards`, so no honest region can ask
   * for one outside the range.  Nothing checked that: the coordinator
   * allocated, recorded and *persisted* whatever id it was handed, and the
   * allocation map is durable state replayed at every coordinator start — so a
   * peer could grow it without limit, and the growth survived restarts (#583).
   */
  private isKnownShardId(shardId: number): boolean {
    if (this.isShardIdInRange(shardId)) return true;
    this.log.warn(
      `ignoring a shard request for id ${sanitizeWireTextForLog(shardId)} — outside 0..${this.options.numShards - 1} `
        + `for type "${this.options.typeName}"`,
    );
    return false;
  }

  /**
   * The range rule itself, without the log line — `acceptedHostedShards` checks
   * a caller-sized array against it and cannot afford a warning per entry, so
   * the rule has to live somewhere both callers can reach it.  `unknown` rather
   * than `number` because the wire is free to put anything in either field.
   */
  private isShardIdInRange(shardId: unknown): shardId is number {
    return typeof shardId === 'number' && Number.isInteger(shardId) && shardId >= 0 && shardId < this.options.numShards;
  }

  private onGetShardHome(message: GetShardHome): void {
    this.markRegionSeen(message.requester, message.requesterNode);
    if (!this.isKnownShardId(message.shardId)) return;
    // A refused region's shard ids are drawn from a different modulus, so
    // answering one places the *same* entity id in a second shard — the exact
    // split refusing its registration was meant to stop.  It stays buffered
    // instead, which is the fail-stop; the error the region logged on the
    // refusal says why.
    if (this.refusedRegions.has(regionKey(NodeAddress.fromJSON(message.requesterNode), message.requester))) {
      return;
    }
    const home = this.shardHome.get(message.shardId);
    if (home && this.regions.has(home)) {
      const info = this.regions.get(home)!;
      this.replyTo(message.requester, message.requesterNode, {
        kind: 'sharding.ShardHome',
        shardId: message.shardId,
        region: info.path,
        node: info.node.toJSON(),
        token: this.currentShardToken(message.shardId),
      });
      return;
    }

    this.enqueuePendingShardHome(message);

    if (!this.rebalanceInProgress.has(message.shardId)) this.tryAllocate(message.shardId);
  }

  /**
   * Hold `message` until its shard has a home — bounded (#1219).
   *
   * The queue empties only on allocation, and any authenticated member may
   * ask, so an unbounded one let a member grow this node's heap for as long as
   * a shard stayed unplaceable.  A request repeating one already waiting — the
   * same region on the same node — is not queued: it would be answered with the
   * same frame.  Past {@link MAX_PENDING_SHARD_HOME_REQUESTS} distinct
   * requesters the newest goes to dead letters, so an honest region that asked
   * before a flood keeps its place, and the region that was turned away asks
   * again with its next message.  One warning per shard per episode — the flood
   * is caller-sized, so a line per request would be the amplification — and the
   * latch clears when the queue is answered or dropped.
   */
  private enqueuePendingShardHome(message: GetShardHome): void {
    const list = this.pending.get(message.shardId) ?? [];
    const repeat = list.some(
      (waiting) => waiting.requester === message.requester && namesSameNode(waiting.requesterNode, message.requesterNode),
    );
    if (repeat) return;
    if (list.length >= MAX_PENDING_SHARD_HOME_REQUESTS) {
      this.system.deadLetters.tell(new DeadLetter(message, null, this.self));
      if (!this.pendingOverflowWarned.has(message.shardId)) {
        this.pendingOverflowWarned.add(message.shardId);
        this.log.warn(
          `[sharding] ${MAX_PENDING_SHARD_HOME_REQUESTS} regions are already waiting for a home for shard `
            + `${message.shardId} of type "${this.options.typeName}"; further GetShardHome requests go to dead `
            + `letters until it is placed — check why no region can take it`,
        );
      }
      return;
    }
    list.push(message);
    this.pending.set(message.shardId, list);
  }

  /** Forget every waiting `GetShardHome`, and the overflow warnings that went with them. */
  private clearPendingShardHomes(): void {
    this.pending.clear();
    this.pendingOverflowWarned.clear();
  }

  /**
   * Find `shardId` a home and tell whoever needs to know (#1467).
   *
   * A shard is only ever placed on a region whose member is `up` — never on
   * one that is `unreachable`, `joining`, `weakly-up`, `leaving` or `down`,
   * nor on an address that is no member at all ({@link isUpMember}).  Which set
   * the strategy is asked over depends on whether the eligible set has settled
   * ({@link isEligibleSetSettled}):
   *
   * - **Settling** — over every candidate region first, and that pick stands
   *   when its member is up.  Should the member that dropped out come back,
   *   those shards are already where the strategy wants them with it in view,
   *   so only the ones whose first pick was that member have to move.  Only a
   *   pick on a member that is not up is asked again, over the eligible
   *   regions.
   * - **Settled** — over the eligible regions alone, the set
   *   {@link rebalanceTick} hands the strategy too.  Allocating over a wider set
   *   than rebalancing is the loop the window exists to stop: under the default
   *   strategy every shard a rebalance handed off would be allocated straight
   *   back to the owner it left, on every tick, for as long as a member stayed
   *   parked.
   *
   * A pick is placed only on a region of the set it was asked over, so an
   * address outside it — which a custom strategy is free to return — is never
   * placed, and the shard waits for its next ask; {@link warnOffCandidatePick}
   * says so, once per shard.
   *
   * No candidate at all is {@link warnRoleMatchesNoRegion}'s case; candidates of
   * which none is on an up member are {@link warnNoEligibleRegion}'s.  Either
   * way the request stays pending until the membership decides.  A member that
   * comes back re-emits `MemberUp`, on which every region registers again and
   * re-asks for the shards it buffered, so the shard is allocated then without
   * the coordinator watching reachability itself; a member that is removed
   * takes its regions with it, and the request waits for a region that can
   * host the type.  A member cut off by a symmetric partition and still parked
   * at `unreachable` comes back on its own once the network heals (#930); one
   * that auto-down, a strategy or an operator has removed does not, and the
   * request waits for a region that can host the type, as above.
   */
  private tryAllocate(shardId: number): void {
    // Held until the regions that may already run the shard have claimed it;
    // the request stays pending and is served when the barrier lifts.
    if (this.registrationBarrier !== null) return;
    const candidates = this.candidateRegions();
    const eligible = this.observeEligibleSet(candidates);
    if (candidates.length === 0) {
      this.warnRoleMatchesNoRegion();
      return;
    }
    this.roleMismatchWarned = false;
    if (eligible.length === 0) {
      this.warnNoEligibleRegion(candidates.length);
      return;
    }
    const key = this.placementFor(shardId, candidates, eligible);
    if (key === null) return;
    this.noEligibleRegionWarned = false;
    this.offCandidatePickWarned.delete(shardId);
    this.shardHome.set(shardId, key);
    const info = this.regions.get(key)!;
    info.shards.add(shardId);
    // Proactively notify the new owner — they may not have asked, but need
    // to know they are now responsible for the shard (and, when remembering
    // entities, need that knowledge before RememberedEntities arrives).
    this.sendToRegion(key, {
      kind: 'sharding.ShardHome',
      shardId,
      region: info.path,
      node: info.node.toJSON(),
      // A new token per placement: every hand-off issued before it is now older
      // than what the new owner has seen (#1214).
      token: this.nextShardToken(shardId),
    });
    this.flushPending(shardId);
    if (this.options.rememberEntities) this.shipRememberedEntities(shardId);
    this.afterShardMapChange();
  }

  /**
   * The key of the region `shardId` goes to, or `null` when the strategy picked
   * nothing in the set it was asked over — see {@link tryAllocate} for which set
   * that is.  The full-set pick is checked against the eligible regions, which
   * holds it exactly when its member is up.
   */
  private placementFor(
    shardId: number,
    candidates: ReadonlyArray<RegionEntry>,
    eligible: ReadonlyArray<RegionEntry>,
  ): string | null {
    const strategy = this.options.allocationStrategy;
    if (!this.isEligibleSetSettled()) {
      const pick = strategy.allocate(shardId, nodesOf(candidates), this.currentShardCounts());
      const kept = regionKeyOn(pick, eligible);
      if (kept !== null) return kept;
      // A candidate whose member is not up is no stray pick: asking again over
      // the eligible regions below is the protocol for it.
      if (regionKeyOn(pick, candidates) === null) this.warnOffCandidatePick(shardId, pick, candidates);
    }
    const pick = strategy.allocate(shardId, nodesOf(eligible), shardCountsOf(eligible.map(([, info]) => info)));
    const placed = regionKeyOn(pick, eligible);
    if (placed === null) this.warnOffCandidatePick(shardId, pick, eligible);
    return placed;
  }

  /**
   * Say that the strategy answered an ask for `shardId` with an address outside
   * the candidates it was handed, so the answer is not placed (#1467).
   *
   * A pick is turned back into a region only within the set the strategy was
   * asked over, and a custom strategy is free to answer with anything — a node
   * it pins shards to that is not up, or that carries no region the coordinator
   * offers.  Such an answer is dropped.  When it was the last ask, the shard
   * stays unallocated with its messages buffering in the region that asked;
   * without this line that is a type that stopped serving and nothing anywhere
   * naming the cause.  A first ask's stray answer that the second ask makes up
   * for is reported all the same: the strategy gave it.  A pick on a candidate
   * whose member is not up, in the first ask while the set settles, is not
   * one — that address was handed, and the second ask is the protocol.
   *
   * One line per shard, until the shard is placed — every renewed ask would
   * otherwise repeat it — and the latch goes with the rest of a term's state
   * when the leadership is lost.
   */
  private warnOffCandidatePick(shardId: number, pick: NodeAddress, asked: ReadonlyArray<RegionEntry>): void {
    if (this.offCandidatePickWarned.has(shardId)) return;
    this.offCandidatePickWarned.add(shardId);
    this.log.warn(
      `[sharding] the allocation strategy of type "${this.options.typeName}" picked ${pick} for shard `
        + `${shardId}, which is not one of the ${asked.length} candidate(s) it was handed `
        + `(${nodesOf(asked).join(', ')}); the pick is dropped, since a shard is only placed on a candidate `
        + 'the strategy was asked over, and the shard waits, its messages buffering, until an ask for it is '
        + 'answered with one',
    );
  }

  /**
   * A region reports that nothing of `shardId` runs on it any more.
   *
   * It ends a hand-off only when it comes from the region that hand-off was
   * sent to (#1467).  The authority gate already holds a region to speaking for
   * itself, but not to speaking about *this* hand-off, and a completion from
   * elsewhere is not hypothetical: a region refused over its shard count
   * answers every `HandOff` it is sent (`ShardRegion.answerHandOffWhileRefused`),
   * and a stale copy told to stand down by `releaseConflictingShards` reports
   * the same way.  Taken from any region, a late or duplicated one of those
   * ended whichever hand-off of the shard happened to be in flight — and
   * re-homed the shard while its real owner was still stopping it.
   */
  private onHandOffComplete(message: HandOffComplete): void {
    this.markRegionSeen(message.region, message.node);
    const shardId = message.shardId;
    const sender = regionKey(NodeAddress.fromJSON(message.node), message.region);
    // A claimant giving up a shard it did not own: the owner stays, so there
    // is nothing to reallocate — only the release to end.
    if (this.conflictReleases.get(shardId)?.claimant === sender) {
      this.endConflictRelease(shardId);
      return;
    }
    const inProgress = this.rebalanceInProgress.get(shardId);
    if (!inProgress) return;
    if (inProgress.from !== regionKey(NodeAddress.fromJSON(message.node), message.region)) return;
    inProgress.timer.cancel();
    this.rebalanceInProgress.delete(shardId);
    this.releaseFromPreviousOwner(shardId, inProgress.from);

    // Reallocate (the pending queries will get the new home).
    // tryAllocate already calls scheduleCoordinatorStateSave, so a
    // second save here would be redundant.
    this.tryAllocate(shardId);
  }

  /**
   * Take `shardId` off the region a hand-off was moving it away from, so the
   * reallocation that follows starts from a map in which nobody owns it.  Both
   * ways a hand-off can end — {@link onHandOffComplete} and
   * {@link onHandOffTimeout} — take this step, which is why it is one method.
   *
   * Clearing `shardHome` is not enough on its own.  `RegionInfo.shards` is the
   * per-region index of it, and everything that asks who owns what reads the
   * index: `currentShardCounts` hands it to the allocation strategy,
   * `onRegionTerminated` re-homes exactly the ids a departing region lists, and
   * `snapshotCoordinatorState` persists it.  Clearing the home and keeping the
   * listing leaves a phantom every one of them believes — which is what the
   * timeout did while it carried its own copy of this step, minus the listing
   * (#1429).  Under the default strategy every rebalance tick then handed the
   * shard off from its true owner and straight back to it, and losing the
   * timed-out region re-homed the shard away from the region that had it.
   *
   * `previousOwnerKey` is the hand-off's own `from`: the region that was asked
   * to give the shard up, and so the one still listing it.
   */
  private releaseFromPreviousOwner(shardId: number, previousOwnerKey: string): void {
    this.regions.get(previousOwnerKey)?.shards.delete(shardId);
    this.shardHome.delete(shardId);
  }

  private onEntityStarted(message: EntityStarted, peer: NodeAddress): void {
    if (!this.options.rememberEntities) return;
    if (!this.isReportFromHost(message, peer)) return;
    if (!this.hasRoomFor(message.shardId, message.entityId)) return;
    this.applyRememberEvent({ kind: 'started', shardId: message.shardId, entityId: message.entityId });
    this.persistRememberEvent({ kind: 'started', shardId: message.shardId, entityId: message.entityId });
  }

  /**
   * Whether a lifecycle report may edit the remember-entities registry (#1267).
   *
   * Both kinds name no region, so `claimedNode` has nothing to compare and the
   * authority gate admitted them from any member — which wrote phantom pairs
   * into a durable registry that the next allocation pre-creates as live
   * entities, and forgot real ones.  Three rules, in order:
   *
   * - the shard id is one this type can have;
   * - the sender is the node {@link shardHome} names for the shard.
   *   **Decision:** attribution by node, not by a region field added to the
   *   frame.  The region field would be a claim the node makes about itself,
   *   checked against the same peer — it adds nothing a node-level check does
   *   not already enforce, and a node hosts at most one region per type that
   *   can own a shard (a proxy owns none), so the node *is* the region here;
   * - the entity id is a non-empty string within
   *   {@link MAX_REMEMBERED_ENTITY_ID_LENGTH}, since it becomes a `Set` member
   *   and a persisted row.
   *
   * A refusal is logged without the entity id, which is the sender's text.
   */
  private isReportFromHost(message: EntityStarted | EntityStopped, peer: NodeAddress): boolean {
    if (!this.isShardIdInRange(message.shardId)) return this.refuseReport(message, peer, 'names no shard of the type');
    const home = this.regions.get(this.shardHome.get(message.shardId) ?? '');
    if (home === undefined || !home.node.equals(peer)) {
      return this.refuseReport(message, peer, `does not host shard ${message.shardId}`);
    }
    const entityId: unknown = message.entityId;
    if (typeof entityId !== 'string' || entityId.length === 0 || entityId.length > MAX_REMEMBERED_ENTITY_ID_LENGTH) {
      return this.refuseReport(
        message,
        peer,
        `sent an entity id that is not a string of 1..${MAX_REMEMBERED_ENTITY_ID_LENGTH} characters`,
      );
    }
    return true;
  }

  private refuseReport(message: EntityStarted | EntityStopped, peer: NodeAddress, reason: string): false {
    this.log.warn(
      `[sharding] refusing '${message.kind}' for type "${this.options.typeName}" from `
        + `${sanitizeNodeAddressForLog(peer)} — it ${reason}`,
    );
    return false;
  }

  /**
   * Whether `shardId` may remember one more entity (#1267): an id already
   * remembered always may, a new one only below
   * {@link MAX_REMEMBERED_ENTITIES_PER_SHARD}.  One warning per shard until it
   * has room again — the reports past the bound are caller-sized.
   */
  private hasRoomFor(shardId: number, entityId: string): boolean {
    const remembered = this.entitiesPerShard.get(shardId);
    if (remembered === undefined || remembered.has(entityId) || remembered.size < MAX_REMEMBERED_ENTITIES_PER_SHARD) {
      this.rememberedCapWarned.delete(shardId);
      return true;
    }
    if (!this.rememberedCapWarned.has(shardId)) {
      this.rememberedCapWarned.add(shardId);
      this.log.warn(
        `[sharding] shard ${shardId} of type "${this.options.typeName}" already has `
          + `${MAX_REMEMBERED_ENTITIES_PER_SHARD} remembered entities; further entities started on it are not `
          + `remembered until some stop — a type with this many entities per shard wants more shards`,
      );
    }
    return false;
  }

  private onEntityStopped(message: EntityStopped, peer: NodeAddress): void {
    if (!this.isReportFromHost(message, peer)) return;
    if (!this.options.rememberEntities) {
      // Existing behaviour: tidy the in-memory map even when we're
      // not remembering entities, so an unwise external trigger
      // doesn't leave stale data in the map.
      const set = this.entitiesPerShard.get(message.shardId);
      if (set) {
        set.delete(message.entityId);
        if (set.size === 0) this.entitiesPerShard.delete(message.shardId);
      }
      return;
    }
    // A shard that is mid-rebalance is not losing entities, it is losing a
    // *host* — and the registry has to outlive the move for `tryAllocate` to
    // hand it to the new owner.  The departing region no longer announces its
    // entities as stopped (#632), but an entity passivating on its own in the
    // window between `HandOff` and `HandOffComplete` still would, and that one
    // would be just as wrongly forgotten.
    if (this.rebalanceInProgress.has(message.shardId)) return;
    // Only a passivation forgets an entity (#954).  An unrequested stop — a
    // failure past the restart budget, a failure under `stoppingStrategy`, a
    // plain `stopSelf` — is not the system deciding the entity should go: its
    // shard re-creates it at the end of the restart backoff, and the registry
    // has to keep it for the failover that comes before then.  A report with
    // no reason comes from a region predating the field and keeps the only
    // meaning a stop had there.
    if (message.reason === 'unrequested') return;
    this.applyRememberEvent({ kind: 'stopped', shardId: message.shardId, entityId: message.entityId });
    this.persistRememberEvent({ kind: 'stopped', shardId: message.shardId, entityId: message.entityId });
  }

  /**
   * A region lost a shard's entities without losing the shard itself — its
   * shard actor died outside a handoff (#894).  Ownership never moved, so the
   * two paths that normally ship the registry (`onRegister`, `tryAllocate`)
   * cannot fire, and the shard would come back empty while we still list what
   * it held.
   */
  private onGetRememberedEntities(message: GetRememberedEntities): void {
    if (!this.options.rememberEntities) return;
    this.shipRememberedEntities(message.shardId);
  }

  /**
   * Append a remembered-entity event to the persistent store.  Chains
   * onto `rememberWriteChain` so two events fired in fast succession
   * don't race the journal's optimistic-`expectedSeq` check — each
   * append awaits the previous one.  Errors are caught + logged so a
   * transient store failure doesn't break the chain for subsequent
   * writes.
   */
  private persistRememberEvent(event: { kind: 'started' | 'stopped'; shardId: number; entityId: string }): void {
    const store = this.options.rememberEntitiesStore;
    if (!store) return;
    this.rememberWriteChain = this.rememberWriteChain
      .catch(() => {
        /* prior failure already logged */
      })
      .then(() => store.append(this.options.typeName, event))
      .catch((err) => {
        this.system.log.warn(
          `[sharding] failed to persist remembered-entity event `
            + `${event.kind}/${event.shardId}/${sanitizeWireTextForLog(event.entityId)}`,
          err,
        );
      });
  }

  /* ------------------------------ Statistics ----------------------------- */

  /**
   * Answer "what shards exist, where, and how full are they?" (#151).
   *
   * The coordinator owns the shard map, but a shard's entity count is only
   * known to the region hosting it, so this fans `GetShardRegionStats` out to
   * every non-proxy region and joins the answers against `shardHome`.  The
   * timeout is a *partial-answer* deadline, not a failure: a region that is
   * slow or already gone contributes zero rather than turning the whole query
   * into a timeout at the caller.
   */
  private onGetClusterShardingStats(message: GetClusterShardingStats): void {
    const targets = Array.from(this.regions.entries()).filter(([, info]) => !info.proxy);
    const query: StatsQuery = {
      requester: message.requester,
      requesterNode: message.requesterNode,
      correlationId: message.correlationId,
      awaiting: new Set(targets.map(([key]) => key)),
      entityCounts: new Map(),
      residents: new Set(),
      timer: null,
    };
    if (query.awaiting.size === 0) {
      this.answerStatsQuery(query);
      return;
    }

    const queryId = ++this.nextStatsQuery;
    this.statsQueries.set(queryId, query);
    // Only ever *sends* — see `StatsQueryTimeoutTick` (#1750).
    query.timer = this.system.scheduler.scheduleOnceFunction(message.timeoutMs, () => {
      this.self.tell(new StatsQueryTimeoutTick(queryId, query));
    });
    for (const [key] of targets) {
      this.sendToRegion(key, {
        kind: 'sharding.GetShardRegionStats',
        queryId,
        requester: this.self.path.toString(),
        requesterNode: this.options.cluster.selfAddress.toJSON(),
      });
    }
  }

  private onShardRegionStats(message: ShardRegionStats): void {
    this.markRegionSeen(message.region, message.node);
    const query = this.statsQueries.get(message.queryId);
    if (!query) return;
    const key = regionKey(NodeAddress.fromJSON(message.node), message.region);
    if (!query.awaiting.delete(key)) return;
    for (const entry of message.shards) {
      query.entityCounts.set(entry.shardId, (query.entityCounts.get(entry.shardId) ?? 0) + entry.entityCount);
      if (entry.resident) query.residents.add(entry.shardId);
    }
    if (query.awaiting.size > 0) return;
    query.timer?.cancel();
    this.statsQueries.delete(message.queryId);
    this.answerStatsQuery(query);
  }

  private answerStatsQuery(query: StatsQuery): void {
    const shards: ShardLocation[] = [];
    for (const [shardId, key] of this.shardHome) {
      const info = this.regions.get(key);
      if (!info) continue;
      shards.push({
        shardId,
        node: info.node.toJSON(),
        regionPath: info.path,
        entityCount: query.entityCounts.get(shardId) ?? 0,
        // A region that timed out contributes neither a count nor residency,
        // so an unanswered shard reads as "allocated, not known to be up" —
        // the same conservative direction `entityCount: 0` already takes.
        resident: query.residents.has(shardId),
      });
    }
    shards.sort((a, b) => a.shardId - b.shardId);
    const reply: ClusterShardingStats = {
      kind: 'sharding.ClusterShardingStats',
      correlationId: query.correlationId,
      shards,
    };
    this.replyTo(query.requester, query.requesterNode, reply);
  }

  private onRegionTerminated(message: RegionTerminated): void {
    const addr = NodeAddress.fromJSON(message.node);
    const key = regionKey(addr, message.region);
    const info = this.regions.get(key);
    if (!info) return;
    this.regions.delete(key);
    for (const [shardId, release] of Array.from(this.conflictReleases)) {
      if (release.claimant === key) this.endConflictRelease(shardId);
    }
    for (const shardId of info.shards) {
      this.shardHome.delete(shardId);
      const inProg = this.rebalanceInProgress.get(shardId);
      if (inProg) {
        inProg.timer.cancel();
        this.rebalanceInProgress.delete(shardId);
      }
      this.tryAllocate(shardId);
    }
    // Losing the region is itself a change to the map even when it hosted
    // nothing, and `tryAllocate` bails out early when there is nowhere left
    // to put the shards — so record it unconditionally.  Both the save and
    // the broadcast coalesce, so the overlap with tryAllocate costs nothing.
    this.afterShardMapChange();
  }

  private onMemberRemoved(addr: NodeAddress): void {
    this.stopAwaiting(addr.toString());
    for (const [_key, info] of Array.from(this.regions.entries())) {
      if (info.node.equals(addr)) {
        this.onRegionTerminated({
          kind: 'sharding.RegionTerminated',
          region: info.path,
          node: addr.toJSON(),
        });
      }
    }
  }

  private onLeaderChanged(): void {
    if (!this.isLeader()) {
      // No longer leader — drop the in-memory view; the new leader
      // owns the canonical state now.
      this.regions.clear();
      this.shardHome.clear();
      this.clearPendingShardHomes();
      // A refusal is a verdict of *this* leader term.  Every region
      // re-registers on the leader change, so the next term re-derives it.
      this.refusedRegions.clear();
      // So is the eligible set's history: a term that starts again settles
      // from its own first observation (#1467).
      this.eligibleSetRecord = null;
      // And which shards a stray pick was reported for: the next term reports
      // its own.
      this.offCandidatePickWarned.clear();
      this.acquireBuffer = [];
      for (const rebalance of this.rebalanceInProgress.values()) rebalance.timer.cancel();
      this.rebalanceInProgress.clear();
      this.dropConflictReleases();
      // In-flight stats queries answered from a view we no longer own would
      // be worse than the caller's own timeout — drop them.
      for (const query of this.statsQueries.values()) query.timer?.cancel();
      this.statsQueries.clear();
      this.endRegistrationBarrierQuietly();
      this.leadingTerm = false;
    } else if (!this.leadingTerm) {
      this.beginLeaderTerm();
    }
    // Lease-aware coordinators re-evaluate the acquire/release cycle
    // any time the leader role flips — see `reconcileLease()`.  We
    // route through the mailbox so the state machine serialises with
    // any in-flight acquire result.
    if (this.options.lease) {
      this.self.tell(new ReconcileEvent());
    }
  }

  /**
   * Just became leader (or re-elected): a new term, which placement waits on
   * until the regions have claimed theirs and, with a state store configured,
   * the last snapshot has loaded.  A load that fails or finds nothing leaves
   * the map to the registrations, as without a store.  Begun by whichever
   * comes first, the `leader-changed` event or the first frame served as
   * leader, and only once per term.
   */
  private beginLeaderTerm(): void {
    this.leadingTerm = true;
    this.leaderTerm += 1;
    this.beginRegistrationBarrier();
    if (this.options.coordinatorStateStore) this.startCoordinatorStateLoad(this.leaderTerm);
  }

  private onOtherClusterEvent(): void {
    /* other events are not observed here */
  }

  /* ------------------- Coordinator-state persistence ------------------ */

  /**
   * Read the coordinator state for leader term `term`, and hand the result back
   * through the mailbox (#952).
   *
   * The read is asynchronous, and the term it was started for may end while it
   * runs.  It used to seed the maps from inside the promise, outside the
   * mailbox: a demotion that cleared `regions` and `shardHome` while the load
   * was in flight was undone by the load landing afterwards, and a stale
   * snapshot repopulated a coordinator that was no longer leader.  Now only
   * the read happens out here; the seeding is a message, applied in turn and
   * only if its term is still the current one.
   */
  private startCoordinatorStateLoad(term: number): void {
    const store = this.options.coordinatorStateStore;
    if (!store) return;
    const loaded = (data: CoordinatorStateData | null): void => {
      this.self.tell(new CoordinatorStateLoadedEvent(term, data));
    };
    store.load(this.options.typeName).then(loaded, (err: unknown) => {
      this.system.log.warn(`[sharding] coordinator-state load failed for '${this.options.typeName}'`, err);
      loaded(null);
    });
  }

  private onCoordinatorStateLoaded(event: CoordinatorStateLoadedEvent): void {
    if (event.term !== this.leaderTerm || !this.isLeader()) {
      this.log.debug(
        `[sharding] dropping a coordinator-state load of '${this.options.typeName}' from leader term ${event.term}; `
          + `this coordinator is ${this.isLeader() ? `in term ${this.leaderTerm}` : 'no longer leader'}`,
      );
      return;
    }
    if (event.data !== null) this.applyCoordinatorState(event.data);
    this.finishCoordinatorStateLoad();
  }

  /**
   * The load of term `event.term` has not come back in time: placement goes on
   * without the snapshot, and says so.  A load that still arrives later in the
   * same term is applied then, as it always was.
   */
  private onCoordinatorStateLoadTimeout(event: CoordinatorStateLoadTimeoutEvent): void {
    if (event.term !== this.leaderTerm || this.registrationBarrier?.loading !== true) return;
    this.log.warn(
      `[sharding] coordinator '${this.options.typeName}' gave up waiting for its coordinator state after `
        + `${this.coordinatorStateLoadTimeoutMs()} ms; placing shards from region registrations alone`,
    );
    this.finishCoordinatorStateLoad();
  }

  private finishCoordinatorStateLoad(): void {
    const barrier = this.registrationBarrier;
    if (barrier === null || !barrier.loading) return;
    barrier.loading = false;
    barrier.loadTimer?.cancel();
    barrier.loadTimer = null;
    this.endRegistrationBarrierIfDone();
  }

  /**
   * Read the most recent snapshot from `coordinatorStateStore` and
   * seed `regions` + `shardHome` from it.  Drops any region whose
   * node has left the cluster between the snapshot and now —
   * otherwise we'd happily route shards to dead pods.  Existing
   * pending queries get a fresh allocation pass via the regular
   * onMessage flow.
   *
   * Two things a snapshot may not do, both of them ways round the `numShards`
   * refusal (#633).  It may not carry a *different* modulus than this
   * coordinator governs — every shard id in it was produced by
   * `hash(entityId) % numShards`, so the whole allocation map is meaningless
   * under another count, and adopting it hands regions shards under two
   * different hashes at once.  And it may not restore a region this coordinator
   * has already refused: `candidates()` is built from `regions` and
   * `tryAllocate` pushes a `ShardHome` at whoever the strategy picks, so a
   * restored refusal is a full placement candidate again.
   *
   * The refusal check sits *inside* the loop rather than in front of it because
   * the read is asynchronous ({@link startCoordinatorStateLoad}) — a `Register`
   * refused while the store call is still in flight leaves `regions.has(key)`
   * false when the loop finally runs, so a guard hoisted above the loop would
   * read an empty refusal set and let the entry through anyway.
   *
   * Every entry it seeds is then asked to register (#853).  A seeded entry is
   * a sweep candidate until its region registers, and nothing else makes the
   * region do so when the load follows a restart rather than a leader change —
   * see {@link RegistrationRequest}.
   */
  private applyCoordinatorState(data: CoordinatorStateData): void {
    if (data.numShards !== this.options.numShards) {
      this.log.warn(
        `[sharding] ignoring the coordinator-state snapshot for '${this.options.typeName}' written by `
          + `${data.leader}: it was taken with numShards=${data.numShards ?? 'unstated'} and this `
          + `coordinator governs the type with numShards=${this.options.numShards}, so every shard id `
          + `in it was hashed under a different modulus. Rebuilding from region registrations instead.`,
      );
      return;
    }

    // If we already have local state (e.g. preStart already absorbed
    // some Register messages), merge — keep what we know AND what
    // the snapshot says.  The snapshot's `regions` may be stale (a
    // node may have died), so we filter by current cluster membership.
    const livingNodes = new Set(this.options.cluster.upMembers().map((m) => m.address.toString()));

    const seeded: RegionAddress[] = [];
    for (const region of data.regions) {
      if (!livingNodes.has(region.node.systemName + '@' + region.node.host + ':' + region.node.port)) {
        // Node dropped out of the cluster between snapshot and now
        // — skip the entry; the dead region won't be re-resurrected.
        continue;
      }
      if (this.refusedRegions.has(region.key)) continue; // refused this term; see the note above
      const node = NodeAddress.fromJSON(region.node);
      if (this.regions.has(region.key)) continue; // already known via Register
      this.regions.set(region.key, {
        node,
        path: region.path,
        proxy: region.proxy,
        shards: new Set(region.shards),
        // Stamped fresh at seed time, not carried from the snapshot: the entry
        // is being adopted now, and a `takenAt` from the previous leader would
        // hand a region a debt it never ran up (#853).  No beat is recorded —
        // nothing has beaten to *this* coordinator — and the entry is marked
        // seeded instead, which gives it a grace of one `stale-after` from now:
        // its region's `Register` clears the mark, and an entry still marked
        // when the window runs out names a region that is not there.  That is
        // the "startup grace" the issue asked for, derived rather than
        // configured, and bounded — see `RegionInfo.seededFromSnapshot`.
        lastSeenAtMs: Date.now(),
        lastHeartbeatAtMs: null,
        seededFromSnapshot: true,
      });
      seeded.push({ path: region.path, node: region.node });
    }
    for (const [shardId, regionKey] of data.shardHome) {
      // Only adopt the home if the region survived the filter above.
      if (this.regions.has(regionKey) && !this.shardHome.has(shardId)) {
        this.shardHome.set(shardId, regionKey);
      }
    }
    // Applied only in the term it was read for (`onCoordinatorStateLoaded`), so
    // this node still leads; checked all the same, since a follower's request
    // would be refused by every region it reached.
    if (!this.isLeader()) return;
    for (const region of seeded) this.requestRegistration(region);
  }

  /**
   * Mark coordinator state dirty + schedule a save.  Called after
   * every meaningful mutation — onRegister, tryAllocate,
   * onHandOffComplete, onRegionTerminated.  Coalesces
   * overlapping bursts into 1-2 store writes via the
   * `inFlight + dirty` flag pair.
   */
  private scheduleCoordinatorStateSave(): void {
    const store = this.options.coordinatorStateStore;
    if (!store) return;
    if (!this.isLeader()) return;
    if (this.coordinatorStateInFlight) {
      this.coordinatorStateDirty = true;
      return;
    }
    this.coordinatorStateInFlight = true;
    const snapshot = this.snapshotCoordinatorState();
    void store
      .save(this.options.typeName, snapshot)
      .catch((err) => {
        this.system.log.warn(`[sharding] coordinator-state save failed for '${this.options.typeName}'`, err);
      })
      .finally(() => {
        this.coordinatorStateInFlight = false;
        if (this.coordinatorStateDirty) {
          this.coordinatorStateDirty = false;
          this.scheduleCoordinatorStateSave();
        }
      });
  }

  /* ------------------------- Shard-map broadcast ---------------------- */

  /**
   * Tell every region that the allocation map moved.  Coalesced, because
   * allocation changes arrive one shard at a time and a fresh cluster places
   * every shard at once — one broadcast per shard would be pure noise for the
   * DevTools panel and for any application listener.
   */
  private scheduleShardMapPublish(): void {
    if (this.shardMapPublishTimer) return;
    this.shardMapPublishTimer = this.system.scheduler.scheduleOnceFunction(
      SHARD_MAP_PUBLISH_DELAY_MS,
      // Only ever *sends* — see `ShardMapPublishTick` (#1750).
      () => {
        this.self.tell(SHARD_MAP_PUBLISH_TICK);
      },
    );
  }

  private publishShardMap(): void {
    if (!this.isActive()) return;
    const update: ShardMapUpdate = {
      kind: 'sharding.ShardMapUpdate',
      typeName: this.options.typeName,
      version: ++this.shardMapVersion,
      shards: Array.from(this.shardHome.entries()),
      regions: Array.from(this.regions.entries()).map(([key, info]) => ({
        key,
        address: info.node.toString(),
        path: info.path,
        proxy: info.proxy,
        shardCount: info.shards.size,
      })),
    };
    // Proxies included: they route for this type and a panel on a proxy-only
    // node has as much reason to render the map as one anywhere else.
    for (const key of this.regions.keys()) this.sendToRegion(key, update);
  }

  private snapshotCoordinatorState(): CoordinatorStateData {
    const regions: RegionInfoData[] = [];
    for (const [key, info] of this.regions) {
      regions.push({
        key,
        node: info.node.toJSON(),
        path: info.path,
        proxy: info.proxy,
        shards: Array.from(info.shards),
      });
    }
    const shardHome: Array<readonly [number, string]> = [];
    for (const [shardId, regionKey] of this.shardHome) {
      shardHome.push([shardId, regionKey]);
    }
    return {
      leader: this.options.cluster.selfAddress.toString(),
      takenAt: Date.now(),
      regions,
      shardHome,
      // The modulus every id above was produced under, so the next leader can
      // tell whether the map means anything to it — see `applyCoordinatorState`.
      numShards: this.options.numShards,
    };
  }

  /* ------------------------------- Rebalance ------------------------------- */

  /**
   * One voluntary rebalance pass: onto the eligible regions, off any region
   * whose member is up, once the eligible set has settled, and bounded by the
   * configured ceiling (#1467, #850).
   *
   * **Up members only.**  The strategy is handed the eligible regions as its
   * candidates and the shards of every region whose member is `up` — nothing of
   * a region on a member that is not.  Such a region is never handed a shard,
   * so balancing it in would propose moves onto a node that cannot take them;
   * and a hand-off *from* it can only time out into a force-reallocation, which
   * gives the shard a second live home while the cut-off node keeps running it.
   * So whatever the strategy returns — a custom one may return any id — a
   * proposal whose current owner is not up is dropped before the ceiling is
   * applied.  A parked member's shards stay where they are until the membership
   * decides about it: removed, its regions go through {@link onMemberRemoved};
   * back `up`, it is eligible again.
   *
   * **Off a region that is no candidate.**  The map is wider than the
   * candidates on purpose.  A region on an up member can be registered and
   * still be no candidate — refused over its shard count (#633), or on a member
   * without the type's role — and hold shards all the same: a coordinator-state
   * snapshot seeds them before the refusal, a registration claims them.  Shown
   * only the candidates' shards, a strategy never proposes moving those, so a
   * refused region goes on being named the home of shards it hashes under
   * another count — the split the refusal exists to prevent.  Shown them,
   * {@link HashAllocationStrategy} proposes every one, because its slot is
   * always a candidate.  That reopens no loop: the shard is allocated over the
   * eligible regions, which never include the region it left.
   *
   * **Once settled.**  While the eligible set is settling the strategy is not
   * asked at all, so a member that goes `unreachable` and comes back within the
   * window starts no hand-off of any shard, during the blip or after it.  One
   * that stays parked past the window costs one round of moves between the
   * members that are up — under {@link HashAllocationStrategy} the shards whose
   * slot changed with the set's size — after which allocation asks over the
   * same set and the next tick finds nothing to do.  Asking over the eligible
   * set without the window would be no better: the blip itself would then hand
   * off every shard whose slot moved, and its end would hand them back.
   *
   * **Bounded.**  The bound lives here rather than in an `AllocationStrategy`
   * because only one strategy in the tree caps itself, and it is not the default
   * one: `ClusterSharding.ensureCoordinator` wires
   * {@link HashAllocationStrategy}, which returns *every* shard whose
   * `shardId % candidates.length` no longer matches its owner — 42 to 44 of the
   * shipped 64 when a third node joins, depending on where it sorts in address
   * order.  A cap inside a strategy would also say nothing about a
   * user-supplied one.  The budget subtracts what is already in
   * flight, which is what makes it a bound on *concurrency* rather than on
   * batch size: both shipped strategies skip shards in `rebalanceInProgress`,
   * so a per-tick-only cap would simply stack — the tick fires every
   * `rebalanceIntervalMs` (2 s) while a hand-off may stand for a whole
   * `handOffTimeoutMs` (10 s), so a per-tick six would admit roughly thirty at
   * once.  What the budget leaves behind the strategy proposes again on the
   * next tick, so the cluster still converges, just over more ticks.
   */
  private rebalanceTick(): void {
    // Before the strategy is consulted, so a shard whose owner has just been
    // declared gone is re-homed on this tick rather than being proposed for a
    // voluntary move away from a region that no longer exists.
    this.sweepStaleRegions();
    const eligible = this.observeEligibleSet();
    if (!this.isEligibleSetSettled()) return;
    const proposed = this.options.allocationStrategy.rebalance(
      this.shardCountsOnUpMembers(),
      nodesOf(eligible),
      new Set(this.rebalanceInProgress.keys()),
    );
    const budget = this.rebalanceCeiling() - this.rebalanceInProgress.size;
    if (budget <= 0) return;
    for (const shardId of this.shardsWithinBudget(this.ownedByUpMembers(proposed), budget)) {
      this.beginHandOff(shardId);
    }
  }

  /**
   * The proposed shards whose current owner is a region on a member that is
   * `up` — the only owners a hand-off can complete from (#1467).
   */
  private ownedByUpMembers(proposed: ReadonlySet<number>): Set<number> {
    const out = new Set<number>();
    for (const shardId of proposed) {
      const ownerKey = this.shardHome.get(shardId);
      const owner = ownerKey === undefined ? undefined : this.regions.get(ownerKey);
      if (owner !== undefined && this.isUpMember(owner.node)) out.add(shardId);
    }
    return out;
  }

  /**
   * Evict every registered region that has gone silent on a node that is up
   * (#853).
   *
   * The gap this closes is a region that is gone or wedged on a node that is
   * **still up and heartbeating**.  #648's `RegionTerminated` is single-shot,
   * unacknowledged, and its send error is swallowed on the way down, and
   * `candidates()` is derived from the registry and never checks whether the
   * region itself is alive — so a lost one left the shards allocated to an
   * actor that does not exist, permanently, and with the node up no membership
   * event was ever going to say otherwise.
   *
   * A node that stops answering is a different case, and deliberately not this
   * sweep's.  The failure detector marks it `unreachable`, and it stays a
   * member until something decides about it: with a split-brain strategy, the
   * strategy's verdict; without one, the detector itself at `down-after` while
   * `actor-ts.cluster.failure-detector.auto-down` is on, and an operator's
   * `down` while it is off.  The `MemberRemoved` that follows evicts its
   * regions through {@link onMemberRemoved}.  Until then the node may well be
   * running, and its shards with it, so evicting its region here would re-home
   * them across what may be a partition and give each a second live home: two
   * writers on one `persistenceId` for a `PersistentActor`.  So a region whose
   * node is a member the cluster has not decided about (see
   * {@link awaitsMembershipDecision}) is skipped, and its shards wait for the
   * decision — #929's integrity-first rule, which a strategy that never reaches
   * one leaves unavailable rather than doubled.
   *
   * Skipping a region re-arms its silence clock with this tick's `now`.  Silence
   * is measured as `now - lastSeenAtMs`, and nothing refreshes that while the
   * node is cut off, so without the re-arm the first tick after the node is up
   * again would evict a healthy region for the silence it piled up while it
   * could not be heard.  With it, the region gets a full window counted from the
   * last tick that found its node parked.  A region whose node is not a member
   * at all is not parked: no decision is ever coming for it, and it stays a
   * candidate like any other.
   *
   * Three properties, each of which is the difference between a backstop and a
   * new failure mode:
   *
   * - **It rides the existing rebalance tick**, inside the `isActive()` guard
   *   that tick already carries.  A passive coordinator must not evict regions
   *   it does not own, and a second timer would have needed its own copy of
   *   that guard as well as its own key.
   * - **Only a region that has opted in is a candidate** — one that has beaten
   *   (see {@link RegionInfo.lastHeartbeatAtMs}), or a seeded entry whose
   *   region has not registered this term (see
   *   {@link RegionInfo.seededFromSnapshot}).
   * - **Eviction goes through {@link onRegionTerminated}**, the same
   *   synthesised-frame path `onMemberRemoved` uses.  It bypasses `maySpeakFor`
   *   deliberately: the message is built here from this coordinator's own
   *   state, not from anything a peer said, and reusing it is what keeps
   *   eviction, reallocation and `afterShardMapChange` in one place instead of
   *   two that can drift.  A region that already sent its own
   *   `RegionTerminated` is gone from `regions`, so the sweep cannot
   *   double-evict it.
   *
   * And the region is **told**, which the other two eviction paths neither need
   * nor can do — `onMemberRemoved` fires for a node that has left, and a
   * region's own `RegionTerminated` comes from a region that is already
   * stopping.  This one alone evicts a peer the coordinator has every reason to
   * think is still there, so it is the only one that can leave the shard with a
   * second live home; see {@link RegionEvicted}.
   */
  private sweepStaleRegions(): void {
    if (!this.options.staleRegionDetection) return;
    const staleAfterMs = this.options.regionStaleAfterMs ?? DEFAULT_REGION_STALE_AFTER_MS;
    const now = Date.now();
    // Snapshotted: `onRegionTerminated` deletes from the map being walked.
    for (const info of Array.from(this.regions.values())) {
      if (this.awaitsMembershipDecision(info.node)) {
        // Parked with its node, and re-armed so it is judged afresh once the
        // node is up again — see above.
        info.lastSeenAtMs = now;
        continue;
      }
      // A registered region that never beat did not opt in; a seeded entry
      // whose region never registered has had nothing to opt in with.
      if (info.lastHeartbeatAtMs === null && !info.seededFromSnapshot) continue;
      const silentForMs = now - info.lastSeenAtMs;
      if (silentForMs < staleAfterMs) continue;
      // Past the skip above a node is either `up` or not a member at all, and
      // the two ask different things of whoever reads this line.
      const nodeState =
        this.memberRecord(info.node) === undefined ? 'and its node is no longer a member' : 'while its node is up';
      this.log.warn(
        `[sharding] region ${info.path} on ${info.node} has not been heard from for `
          + `${silentForMs} ms (stale-after ${staleAfterMs} ms) ${nodeState}; `
          + `re-homing the ${info.shards.size} shard(s) of type "${this.options.typeName}" it held`,
      );
      this.onRegionTerminated({
        kind: 'sharding.RegionTerminated',
        region: info.path,
        node: info.node.toJSON(),
      });
      this.notifyEvicted(info, silentForMs);
    }
  }

  /**
   * Whether `node`'s member record in this node's view has status `up` — the
   * one placement predicate, which the stale-region sweep and shard placement
   * both read (#853, #1467).  A node absent from the member map fails it.
   *
   * The same question {@link applyCoordinatorState} asks of a snapshot's regions
   * through `upMembers()`, answered per node.  `up` and nothing wider, because
   * every other status is one the cluster has not decided about yet: `joining`
   * and `weakly-up` have not been admitted, `unreachable` waits for a
   * strategy's verdict — or, with none, for `down-after` while auto-down is on
   * and for an operator's `down` while it is off — and `leaving` and `down` are
   * on their way to a `MemberRemoved`.  Read from the view rather than from
   * `Cluster.placementCandidates`: that configuration filter is a local send
   * decision, and a shard's home is elected.
   */
  private isUpMember(node: NodeAddress): boolean {
    return this.memberRecord(node)?.status === 'up';
  }

  /**
   * Whether `node` is a current member that fails {@link isUpMember} — a node
   * the cluster has not decided about, whose regions the sweep leaves to that
   * decision.
   *
   * "Current" is `getMembers()`, which drops only `removed` tombstones.  A node
   * that is no member at all does not qualify: no decision is ever coming for
   * it, so parking its region would park it for good.
   */
  private awaitsMembershipDecision(node: NodeAddress): boolean {
    return this.memberRecord(node) !== undefined && !this.isUpMember(node);
  }

  /** `node`'s record in this node's member view, or `undefined` when it is no member. */
  private memberRecord(node: NodeAddress): Member | undefined {
    return this.options.cluster.getMembers().find((member) => member.address.equals(node));
  }

  /**
   * Tell a region the sweep just removed that it has been removed (#853).
   *
   * Sent through {@link replyTo} rather than {@link sendToRegion}, which
   * resolves its target out of `regions` — and the entry is gone by the time
   * this runs.  Notifying *after* the eviction rather than before it is
   * deliberate: the region answers by releasing and registering afresh, and a
   * `Register` that overtook the delete would be undone by it.
   *
   * A send failure is swallowed at debug.  Every reason this frame cannot be
   * delivered is a reason the eviction was right — the region is gone, its node
   * is unreachable — and a coordinator that let a broken transport throw out of
   * its rebalance tick would skip the remaining regions in the sweep.
   */
  private notifyEvicted(info: RegionInfo, silentForMs: number): void {
    const evicted: RegionEvicted = {
      kind: 'sharding.RegionEvicted',
      coordinator: this.self.path.toString(),
      silentForMs,
    };
    try {
      this.replyTo(info.path, info.node.toJSON(), evicted);
    } catch (error) {
      this.log.debug(`[sharding] could not tell region ${info.path} on ${info.node} that it was evicted`, error);
    }
  }

  /**
   * Shards that may be in flight at once, or `Infinity` when both limits are
   * off — the pre-#850 behaviour, and the only way to express it.
   *
   * Where both are set the lower wins, and the result never floors below one:
   * `0.1 × 8` truncates to zero, and a cluster that can never move a single
   * shard does not rebalance at all rather than rebalancing slowly.
   */
  private rebalanceCeiling(): number {
    const absolute = this.options.rebalanceAbsoluteLimit ?? DEFAULT_REBALANCE_ABSOLUTE_LIMIT;
    const relative = this.options.rebalanceRelativeLimit ?? DEFAULT_REBALANCE_RELATIVE_LIMIT;
    const fromAbsolute = absolute > 0 ? absolute : Number.POSITIVE_INFINITY;
    const fromRelative = relative > 0 ? Math.floor(relative * this.options.numShards) : Number.POSITIVE_INFINITY;
    const ceiling = Math.min(fromAbsolute, fromRelative);
    return Number.isFinite(ceiling) ? Math.max(1, ceiling) : Number.POSITIVE_INFINITY;
  }

  /**
   * Which `budget` of the proposed shards go first — **round-robin across their
   * current owners**, owners in address order and each owner's shards in id
   * order.
   *
   * Order matters as soon as a ceiling bites, and the obvious answer is wrong.
   * `HashAllocationStrategy` builds its set by iterating `currentShardCounts()`,
   * a map keyed by node address in region-registration order, so taking the
   * first `budget` entries would drain whichever node happens to sort first and
   * leave the others untouched for as many ticks as that takes — a ceiling that
   * empties one node is worse than no ceiling.  Sorting by shard id has the
   * same failure whenever ownership runs in id blocks.
   *
   * Round-robin is also fully determined by the shard map, so the same map
   * always yields the same hand-offs — an operator can predict it, and a test
   * can pin it.
   */
  private shardsWithinBudget(shardsToMove: ReadonlySet<number>, budget: number): number[] {
    const byOwner = new Map<string, number[]>();
    for (const shardId of shardsToMove) {
      const ownerKey = this.shardHome.get(shardId);
      // No home means nothing to hand off; `beginHandOff` would bail anyway,
      // and counting it against the budget would waste a slot.
      if (ownerKey === undefined) continue;
      const owned = byOwner.get(ownerKey);
      if (owned) owned.push(shardId);
      else byOwner.set(ownerKey, [shardId]);
    }
    const queues = Array.from(byOwner.entries())
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([, shardIds]) => shardIds.sort((left, right) => left - right));

    const picked: number[] = [];
    for (let round = 0; picked.length < budget; round++) {
      let progressed = false;
      for (const queue of queues) {
        if (round >= queue.length) continue;
        progressed = true;
        picked.push(queue[round]!);
        if (picked.length >= budget) break;
      }
      if (!progressed) break;
    }
    return picked;
  }

  private beginHandOff(shardId: number): void {
    const ownerKey = this.shardHome.get(shardId);
    if (!ownerKey) return;
    const owner = this.regions.get(ownerKey);
    if (!owner) return;

    const timeout = this.options.handOffTimeoutMs ?? DEFAULT_HAND_OFF_TIMEOUT_MS;
    // Only ever *sends* — see `HandOffTimeoutTick` (#1750).  The callback reads
    // `handOff` when it fires, by which time it is assigned.
    let handOff: InFlightHandOff | null = null;
    const timer = this.system.scheduler.scheduleOnceFunction(timeout, () => {
      if (handOff !== null) this.self.tell(new HandOffTimeoutTick(shardId, handOff));
    });
    handOff = { from: ownerKey, timer };
    this.rebalanceInProgress.set(shardId, handOff);
    this.sendToRegion(ownerKey, { kind: 'sharding.HandOff', shardId, token: this.nextShardToken(shardId) });
  }

  /** The rebalance timer fired; tick now, behind whatever was queued first (#1750). */
  private onRebalanceTick(): void {
    if (this.isActive() && this.registrationBarrier === null) this.rebalanceTick();
  }

  /**
   * A hand-off's timer fired (#1750).  Stale when that hand-off is no longer
   * the one in flight for the shard — it completed, was cleared with its region
   * or a lost leadership, or a new one replaced it — all of which a
   * `HandOffComplete` or a leader change queued ahead of the tick can do.
   */
  private onHandOffTimeoutTick(tick: HandOffTimeoutTick): void {
    if (this.rebalanceInProgress.get(tick.shardId) !== tick.handOff) return;
    this.onHandOffTimeout(tick.shardId);
  }

  /**
   * A statistics query's deadline is up (#1750): answer with what has come
   * in.  Stale when the query was answered in full, or dropped with a lost
   * leadership, before the tick was read.
   */
  private onStatsQueryTimeoutTick(tick: StatsQueryTimeoutTick): void {
    if (this.statsQueries.get(tick.queryId) !== tick.query) return;
    this.statsQueries.delete(tick.queryId);
    this.answerStatsQuery(tick.query);
  }

  /**
   * The coalescing window closed; publish the map as it stands now (#1750).
   * The timer field stays set until here, so a change in the meantime is
   * folded into this publish instead of arming a second one.
   */
  private onShardMapPublishTick(): void {
    this.shardMapPublishTimer = null;
    this.publishShardMap();
  }

  /**
   * The region asked to give `shardId` up never confirmed it: move the shard on
   * regardless, ending the hand-off the way {@link onHandOffComplete} ends one.
   *
   * The entry is read before it is deleted, because its `from` is the only
   * record of which region still lists the shard (#1429).  No entry means the
   * hand-off already ended some other way — completed, or cleared with its
   * region, a lost lease or a lost leadership — and there is nothing to force.
   */
  private onHandOffTimeout(shardId: number): void {
    const inProgress = this.rebalanceInProgress.get(shardId);
    if (!inProgress) return;
    this.rebalanceInProgress.delete(shardId);
    this.system.log.warn(`[sharding] handoff timeout for shard ${shardId}; forcing reallocate`);
    this.releaseFromPreviousOwner(shardId, inProgress.from);
    this.tryAllocate(shardId);
  }

  /* --------------------------------- Helpers ------------------------------- */

  private flushPending(shardId: number): void {
    const pending = this.pending.get(shardId);
    if (!pending || pending.length === 0) return;
    const home = this.shardHome.get(shardId);
    if (!home) return;
    const info = this.regions.get(home);
    if (!info) return;
    const token = this.currentShardToken(shardId);
    for (const pendingQuery of pending) {
      this.replyTo(pendingQuery.requester, pendingQuery.requesterNode, {
        kind: 'sharding.ShardHome',
        shardId,
        region: info.path,
        node: info.node.toJSON(),
        token,
      });
    }
    this.pending.delete(shardId);
    this.pendingOverflowWarned.delete(shardId);
  }

  /**
   * Ship a shard's registry to its owner, in as many messages as it takes to
   * keep each one inside a frame (#1825).
   *
   * One message per shard put up to ~100 MB of ids into one frame, which the
   * owner's transport refuses on the length prefix — so the region never
   * learned what to start.  Several messages need nothing new on the receiving
   * side: a region has always treated a `RememberedEntities` as "start these
   * too", never as "this is the whole set", and starts each run whether the
   * shard is new, already running, or queued for paced recovery.
   */
  private shipRememberedEntities(shardId: number): void {
    const set = this.entitiesPerShard.get(shardId);
    if (!set || set.size === 0) return;
    const home = this.shardHome.get(shardId);
    if (!home) return;
    for (const entityIds of rememberedEntityChunks(set, this.rememberedChunkBudgetBytes())) {
      this.sendToRegion(home, { kind: 'sharding.RememberedEntities', shardId, entityIds });
    }
  }

  /**
   * The id bytes one `RememberedEntities` may carry: the fixed chunk size, or
   * a quarter of the transport's frame cap where that is smaller, so a lowered
   * `max-frame-bytes` keeps room for the envelope.  `undefined` from the
   * transport means it frames nothing — the in-memory and multi-node ones hand
   * the object over — and only the fixed size applies.
   */
  private rememberedChunkBudgetBytes(): number {
    const frameCap = this.options.cluster.transport.maxFrameBytes ?? Number.POSITIVE_INFINITY;
    return Math.min(REMEMBERED_ENTITIES_CHUNK_BYTES, Math.floor(frameCap / 4));
  }

  private sendToRegion(key: string, message: ShardingMessage): void {
    const info = this.regions.get(key);
    if (!info) return;
    this.replyTo(info.path, info.node.toJSON(), message);
  }

  /**
   * Every reply here goes to a region, and a region only honours a
   * coordinator directive that arrives inside an
   * {@link AuthenticatedShardingMessage} naming the coordinator's node (#584).
   * The remote leg gets that for free — the receiving node's per-path envelope
   * handler stamps the connection's peer on the way in — but a bare local
   * `ref.tell` is byte-identical to what an attacker's frame produces after the
   * generic path walk, so the local leg has to build the wrapper itself.
   * Without it a single-node cluster could not rebalance at all.
   */
  private replyTo(path: string, nodeData: NodeAddressData, message: ShardingMessage): void {
    const node = NodeAddress.fromJSON(nodeData);
    if (node.equals(this.options.cluster.selfAddress)) {
      const ref = this.options.localResolver(path) as ActorRef<ShardingMessage | AuthenticatedShardingMessage> | null;
      if (ref) ref.tell(new AuthenticatedShardingMessage(this.options.cluster.selfAddress, message));
      return;
    }
    const remote = new RemoteActorRef<ShardingMessage>(node, path, this.options.cluster);
    remote.tell(message);
  }
}
