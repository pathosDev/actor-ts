import { match, P } from 'ts-pattern';
import { parsePathSegments } from '../ActorPath.js';
import type { ActorRef } from '../ActorRef.js';
import type { ActorSystem } from '../ActorSystem.js';
import { LogContext } from '../LogContext.js';
import type { Logger } from '../Logger.js';
import { metricsOf } from '../metrics/MetricsExtension.js';
import { tracerOf } from '../tracing/TracingExtension.js';
import type { Cancellable } from '../Scheduler.js';
import { DEFAULT_GOSSIP_INTERVAL_MS } from '../util/Constants.js';
import {
  COLD_START_STALL_AFTER_SEED_ROUNDS,
  GOSSIP_SENDER_BUDGET_SWEEP_THRESHOLD,
  GOSSIP_SEQUENCE_AHEAD_RESET_AFTER_MS,
  GOSSIP_SEQUENCE_AHEAD_RESET_MIN_FRAMES,
  GOSSIP_SEQUENCE_LEAD_MS,
  GOSSIP_SEQUENCE_OFFSET_DRIFT_PER_MS,
  MAX_REPORTED_CONFIGURATION_MISMATCHES,
  MAX_REPORTED_UNCLAIMED_WIRE_KINDS,
  MAX_WALL_CLOCK_SKEW_MS,
  OUTBOUND_REFUSAL_REPORT_INTERVAL_MS,
  SEED_REDIAL_AFTER_UP_FACTOR,
  SERIALIZATION_BINDINGS_DIGEST_FACT,
  SERIALIZATION_DECODABLE_IDS_FACT,
} from './Constants.js';
import { countUnhandled } from '../internal/Unhandled.js';
import { none, some, type Option } from '../util/Option.js';
import { ClusterDowningReason, ClusterJoinUnsuccessfulReason, CoordinatedShutdownId, Phases } from '../CoordinatedShutdown.js';
import { ClusterExtensionId } from './ClusterExtension.js';
import { EnvelopeTrust } from './EnvelopeTrust.js';
import { readShardingHealthCheckNamesFromConfig, registerClusterHealthChecks } from './ClusterHealthChecks.js';
import { awaitClusterReady, isClusterReadyNow } from './ClusterReadiness.js';
import type { ClusterReadinessOptions } from './ClusterReadiness.js';
import { healthChecksOf } from '../management/HealthCheckExtension.js';
import { ConfigKeys } from '../config/ConfigKeys.js';
import { OptionsError } from '../util/OptionsValidator.js';
import { readReadConstraintsOptionsFromConfig } from '../serialization/ReadConstraintsOptions.js';
import { readWireDecodeOptionsFromConfig } from '../serialization/WireDecodeOptions.js';
import { type SerializationExtension, SerializationExtensionId } from '../serialization/SerializationExtension.js';
import {
  ADVERTISED_HOST_ENV_VARS,
  ClusterOptionsValidator,
  DEFAULT_ADVERTISED_HOST,
  DEFAULT_CONFIGURATION_COMPATIBILITY_CHECKED_PATHS,
  DEFAULT_CONFIGURATION_COMPATIBILITY_ENFORCE,
  DEFAULT_FAILURE_DETECTOR_AUTO_DOWN,
  DEFAULT_FAILURE_DETECTOR_IMPLEMENTATION,
  DEFAULT_GOSSIP_FRAMES_PER_SECOND_PER_SENDER,
  DEFAULT_MAX_MEMBERS,
  DEFAULT_MAX_TOMBSTONES,
  DEFAULT_MAX_VERSION_SKEW_MS,
  DEFAULT_MINIMUM_MEMBERS_BEFORE_UP,
  DEFAULT_DOWN_SMALLER_ISLAND,
  DEFAULT_RUN_COORDINATED_SHUTDOWN_WHEN_DOWN,
  DEFAULT_SEED_RETRY_INTERVAL_MS,
  DEFAULT_UNREACHABLE_GOSSIP_ROUNDS,
  DEFAULT_TOMBSTONE_PRUNE_INTERVAL_MS,
  DEFAULT_TOMBSTONE_TTL_MS,
  DEFAULT_UNTRUSTED_MODE,
  advertisedHostWasDerived,
  resolveAdvertisedHost,
  remoteTlsFromConfig,
  resolveAdvertisedPort,
  withClusterConfigDefaults,
} from './ClusterOptions.js';
import type { TlsTransportOptionsType } from '../runtime/tcp/index.js';
import type { ClusterOptions, ClusterOptionsType, SelfElectionPolicy } from './ClusterOptions.js';
import {
  ClusterStatsPublished,
  CurrentClusterState,
  LeaderChanged,
  MemberConfigurationMismatch,
  MemberDown,
  MemberJoined,
  MemberLeft,
  MemberReachable,
  MemberRemoved,
  MemberUnreachable,
  MemberUp,
  MemberWeaklyUp,
  ReachabilityChanged,
  SelfRemoved,
  SelfUp,
  type ClusterEvent,
} from './ClusterEvents.js';
import {
  createFailureDetector,
  defaultFailureDetectorOptions,
  type FailureDecision,
  type FailureDetectorLike,
} from './FailureDetector.js';
import type { FailureDetectorOptionsType } from './FailureDetectorOptions.js';
import { Member } from './Member.js';
import { NodeAddress } from './NodeAddress.js';
// `ClusterSharding`, `ClusterSingleton` and `ClusterEventStream` only import
// `Cluster` as a type (erased at runtime), so the value-imports here don't
// create a runtime cycle — every sharding, singleton and event-stream file
// uses `import type { Cluster }`.
import { ClusterSharding } from './sharding/ClusterSharding.js';
import { ClusterSingleton } from './singleton/ClusterSingleton.js';
import { ClusterEventStream } from './eventstream/ClusterEventStream.js';
import {
  CONFIGURATION_FACT_NAME_PATTERN,
  DEFAULT_MAX_FRAME_BYTES,
  MAX_CONFIGURATION_FACT_NAME_LENGTH,
  MAX_CONFIGURATION_FACT_VALUE_LENGTH,
  MAX_CONFIGURATION_FACTS,
  MEMBER_STATUSES,
} from './Protocol.js';
import type {
  ConfigurationFactsData,
  EnvelopeMessage,
  GossipMessage,
  HeartbeatMessage,
  LeaveMessage,
  MemberData,
  MemberStatus,
  MembershipRefusedMessage,
  StorageIdentitiesData,
  UnwatchMessage,
  WatchMessage,
  WatchTerminatedMessage,
  WireMessage,
} from './Protocol.js';
import { decodeRefs, encodeRefs } from './RefCodec.js';
import { RemoteActorRef } from './RemoteActorRef.js';
import { DeadLetter } from '../SystemMessages.js';
import { isSingletonManagerPath } from '../internal/SystemPaths.js';
import { RemoteWatcher } from './RemoteWatcher.js';
import { sanitizeNodeAddressForLog, sanitizeWireKindForLog, sanitizeWireLogContext } from './WireValidation.js';
import { holdsConnectionTo, InMemoryTransport, TcpTransport, type Transport } from './Transport.js';
import type { ClusterPartitionView, DowningProvider } from './downing/DowningProvider.js';
import {
  DEFAULT_DOWN_ALL_WHEN_UNSTABLE,
  DEFAULT_STABLE_AFTER_MS,
  SplitBrainResolverOptionsValidator,
} from './downing/SplitBrainResolverOptions.js';
import type { SplitBrainResolverOptionsType } from './downing/SplitBrainResolverOptions.js';
import { AppliedDecision } from './downing/AppliedDecision.js';
import { DownedInThisPartition } from './downing/DownedInThisPartition.js';
import { StabilityWindow } from './downing/StabilityWindow.js';

type EnvelopeHandler = (env: EnvelopeMessage, from: NodeAddress) => void;

/**
 * A self-election `minimumMembersBeforeUp` is holding back, kept whole so it
 * can be replayed verbatim once the threshold is met (#837).
 *
 * The reason and level are carried rather than recomputed because they say
 * *which* policy asked — "no seeds configured" and "no peer promoted this node
 * within N ms" are two different decisions, and the log line that eventually
 * lands should name the one that was actually made.
 */
type HeldSelfElection = { readonly reason: string; readonly level: 'debug' | 'info' };

/**
 * @internal What {@link Cluster._onJoinGivenUp} hands its listeners when the
 * join gives up (#1500).  Not in the cluster barrel: the readiness wait is the
 * one consumer, and a type the package does not export is one it can change.
 */
export type JoinGiveUpNotice = {
  /** The deadline that passed — `shutdown-after-unsuccessful-join`, in ms. */
  readonly deadlineMs: number;
  /** Self's status when the node gave up, before `leave()` moved it to `leaving`. */
  readonly selfStatus: 'joining' | 'weakly-up';
};

/**
 * Member statuses that count toward
 * {@link ClusterOptionsType.minimumMembersBeforeUp} (#837).
 *
 * The question the threshold asks is "are enough live members here", so a
 * tombstone is not a member and neither is one on its way out: `leaving`,
 * `unreachable`, `down` and `removed` are all excluded.  Akka counts every
 * non-`removed` member instead; the difference shows during a rolling
 * restart, where a `leaving` member either does or does not hold the gate
 * open for its replacement.  It does not here.
 */
const UP_THRESHOLD_STATUSES: ReadonlySet<MemberStatus> = new Set<MemberStatus>(['joining', 'weakly-up', 'up']);

/**
 * Which merge-path guard refused a gossiped member record.  Closed, and
 * deliberately coarse: it is a metric label, so every value here is a time
 * series an operator carries forever.
 */
const GOSSIP_REFUSAL_REASONS = [
  'map-cap',
  'version-skew',
  'timestamp-skew',
  'replayed-frame',
  'self-claim',
  'removed-run',
  'foreign-cluster',
  'rate-limit',
] as const;

/** One of {@link GOSSIP_REFUSAL_REASONS}. */
type GossipRefusalReason = (typeof GOSSIP_REFUSAL_REASONS)[number];

/** Refusals since startup, one running total per reason. */
type GossipRefusalCounts = Record<GossipRefusalReason, number>;

/**
 * One gossip sender's frame budget (#1105): a token bucket that refills at
 * `gossipFramesPerSecondPerSender` and holds at most that many frames, plus
 * the episode of refusals currently running against it.
 */
type GossipSenderBudget = {
  frames: number;
  refilledAt: number;
  refusedFrames: number;
  refusedRecords: number;
};

/**
 * What a receiver has learned about one gossip sender's clock, beside its
 * high-water mark — the state the #1262 bound is derived from.
 *
 * All offsets are `sequence − Date.now()` at the receiver, in milliseconds: a
 * sender stamps its frames from its own wall clock, so a genuine frame sits at
 * that sender's clock offset, less delivery delay.
 */
type GossipSenderClock = {
  /** The run these readings belong to; a frame from another run starts afresh. */
  readonly incarnation: string | undefined;
  /** The highest offset accepted so far, never above {@link GossipSenderClock.allowanceBase}'s growth. */
  readonly offset: number;
  /** Where the rate-limited rise of {@link GossipSenderClock.offset} is measured from. */
  readonly allowanceBase: number;
  /** When {@link GossipSenderClock.allowanceBase} was set, at the receiver. */
  readonly allowanceBaseAt: number;
  /** When the current run of too-far-ahead refusals began; undefined while there is none. */
  readonly aheadSince: number | undefined;
  /** How many frames that run of refusals counts. */
  readonly aheadFrames: number;
};

/**
 * How {@link Cluster.subscribe} states the membership that already exists when
 * a listener attaches (#161).
 *
 * - **`'events'`** (default) — the current membership as the events that would
 *   have built it: one `MemberJoined` per member, followed by the status event
 *   that member has already reached, then `LeaderChanged`.  A listener written
 *   for the live stream handles the replay with the same code and needs no
 *   initial-state branch.
 * - **`'snapshot'`** — one {@link CurrentClusterState}, whatever the cluster's
 *   size.  Pick it when the listener wants to *know where things stand* rather
 *   than to re-live how they got there: it is one callback instead of one per
 *   member, and it marks where the replay ends, which the event form cannot.
 *
 * The default stays `'events'` because it is what every existing subscriber
 * was written against, not because it is the better choice for new code.
 */
export type ClusterSubscriptionReplayMode = 'events' | 'snapshot';

/**
 * One {@link Cluster.subscribe} call: the callback, and whether its unsubscribe
 * has run yet.
 *
 * The flag is what lets a dispatch walk a copy of the listener list (#1294)
 * without calling a listener that left after the copy was taken.  A record per
 * call rather than the bare function also makes each returned unsubscribe
 * remove its own registration, not merely the first one holding the same
 * function.
 */
type ClusterListenerRegistration = {
  readonly listener: (event: ClusterEvent) => void;
  subscribed: boolean;
};

/**
 * Name of the `cluster-leave` phase task {@link Cluster.join} registers and
 * {@link Cluster.leave} takes back out.
 *
 * Module-local rather than in `Constants.ts`: it is not a cap, bound, timeout
 * or cadence, and only this file reads it.  It is a constant at all so the
 * two ends of that register/unregister pair cannot drift into two spellings —
 * which would leave a task behind that a re-join then collides with.
 */
const CLUSTER_LEAVE_TASK_NAME = 'cluster-leave';

/**
 * Name of the `cluster-sharding-shutdown-region` phase task {@link Cluster.join}
 * registers and {@link Cluster.leave} takes back out (#1465) — module-local for
 * the reasons {@link CLUSTER_LEAVE_TASK_NAME} gives, and paired the same way.
 */
const SHARDING_SHUTDOWN_TASK_NAME = 'cluster-sharding-shutdown-region';

/**
 * The Cluster is a single-instance "extension" attached to an ActorSystem.
 * It owns a Transport, a gossip-based membership view, a failure detector
 * and the plumbing that dispatches inbound envelope messages to local actors.
 */

/** The three store kinds a member's identity claims cover (#1358). */
const STORAGE_IDENTITY_FIELDS = ['journal', 'snapshotStore', 'durableStateStore'] as const;

/** Wire field → the store-kind word the mismatch warning speaks (#1358). */
const STORAGE_IDENTITY_FIELD_LABELS: Record<keyof StorageIdentitiesData, string> = {
  journal: 'journal',
  snapshotStore: 'snapshot-store',
  durableStateStore: 'durable-state-store',
};

export class Cluster {
  readonly selfAddress: NodeAddress;
  readonly selfRoles: ReadonlySet<string>;
  readonly system: ActorSystem;
  readonly transport: Transport;
  private readonly log: Logger;
  /**
   * The system's serialization registry, looked up on the first envelope —
   * or at construction, when a serialization fact is checked (#450).
   */
  private serializationRegistry: SerializationExtension | undefined;
  /** One report per (serializer id, peer) refused under enforcement, bounded like the mismatch latch. */
  private readonly undecodableRefusalsReported = new Set<string>();

  /**
   * @internal Which peer-supplied paths this node resolves by name (#877).
   *
   * Public-but-underscored so `ClusterClientReceptionist` can apply the same
   * policy to *its* entry point — the more exposed of the two, since a
   * `ClusterClient` never joined the membership ring — without the two seams
   * growing separate switches an operator would have to keep in step.  One
   * instance per node also means one folded-log budget, so reaching both doors
   * does not buy an attacker twice the log volume.
   */
  readonly _envelopeTrust: EnvelopeTrust;
  /** @internal Death watch across nodes — both halves of it (#918). */
  readonly _remoteWatcher: RemoteWatcher;
  /**
   * @internal The sharded types this node is not ready without —
   * `actor-ts.sharding.healthcheck.names` (#1465) — for
   * `registerClusterHealthChecks`, which installs one check per name.
   *
   * Read here rather than where the checks are installed: that is the last
   * step of `_start`, after the transport is bound and every timer armed, and
   * `join` unwinds none of it on a throw.  A list that cannot be read has to
   * fail the join while nothing has started yet.
   */
  readonly _shardingHealthCheckNames: ReadonlyArray<string>;
  /**
   * @internal How long the set of `up` members has to hold still before the
   * shard coordinator treats it as settled (#1467): failure-detector
   * `down-after` with no downing provider configured, the larger of
   * `down-after` and the split-brain resolver's `stable-after` with one.
   *
   * Derived rather than configured, because these are the timings that already
   * decide what becomes of a member that stops answering.  With no provider,
   * `down-after` is the detector's verdict — the member is removed then under
   * the default `failure-detector.auto-down = on`, and stays parked at
   * `unreachable` when it is off — so by `down-after` the view has either
   * moved or will not move on its own.  With one, the resolver is consulted only after the view has
   * held still for `stable-after`, so nothing decides about a member sooner.
   * Both inputs are configured durations, so the window is finite by
   * construction: a wait built on it always ends.
   *
   * Under the φ-accrual detector it still follows `down-after`, which φ
   * ignores — the approximation {@link tombstoneMinRetentionMs} already makes
   * when it derives its floor from the same value.
   */
  readonly _membershipSettleWindowMs: number;

  /**
   * How often this node gossips — what a sharding coordinator sizes its
   * registration window by, since that is how fast a leader change reaches
   * the other members' regions (#1272).  Internal, like the field above.
   */
  get _gossipIntervalMs(): number {
    return this.gossipIntervalMs;
  }

  private readonly members = new Map<string, Member>();
  /**
   * The contract, not one of the two classes that satisfy it: typing this
   * field `FailureDetector` is what kept `PhiAccrualFailureDetector`
   * unreachable from `Cluster.join` however it was configured (#840).
   */
  private readonly failureDetector: FailureDetectorLike;
  private readonly gossipIntervalMs: number;
  private readonly seedRetryIntervalMs: number;
  /** {@link ClusterOptionsType.unreachableGossipRounds}; `0` sends unreachable members no gossip. */
  private readonly unreachableGossipRounds: number;
  /** Gossip rounds run so far — what {@link unreachableGossipRounds} counts. */
  private gossipRounds = 0;
  private readonly seedAddrs: NodeAddress[] = [];
  /** Refused sends since the last report — see {@link reportOutboundRefusal}. */
  private outboundRefusalsSuppressed = 0;
  /** When {@link reportOutboundRefusal} last logged; the first refusal always does. */
  private lastOutboundRefusalReportAt = Number.NEGATIVE_INFINITY;
  private readonly tombstoneTtlMs: number;
  private readonly tombstonePruneIntervalMs: number;
  private readonly tombstoneMinRetentionMs: number;
  private readonly maxVersionSkewMs: number;
  private readonly maxMembers: number;
  private readonly maxTombstones: number;
  /** See {@link admitsGossipRate}; `0` is off (#1105). */
  private readonly gossipFramesPerSecondPerSender: number;
  /** See {@link publishConfigurationFact} — the allow-list of what leaves this node (#844). */
  private readonly configurationCheckedPaths: ReadonlySet<string>;
  /** See {@link placementCandidates} — what a divergence does beyond being reported (#844). */
  private readonly configurationCompatibilityEnforce: boolean;

  /**
   * How many entries in {@link members} are `removed` tombstones.
   *
   * Kept incrementally rather than recomputed, and that is the whole reason
   * {@link setMember} / {@link deleteMember} exist: the caps are checked once
   * per gossiped record, and a frame may carry tens of thousands of them, so
   * an O(n) scan per record would turn the defence into the denial of service
   * it is meant to prevent.  Live entries are `members.size - tombstoneCount`.
   */
  private tombstoneCount = 0;
  /**
   * How many entries of {@link members} are `up` — kept beside the map by
   * {@link setMember} and {@link deleteMember}, the way {@link tombstoneCount}
   * is, so the `cluster_members_up` gauge can follow every write without a
   * scan of the map per merged record.
   */
  private upCount = 0;
  /** Members per status, for the `cluster_members{status}` gauge (#1855); kept beside {@link upCount}. */
  private readonly statusCounts = new Map<MemberStatus, number>();

  /**
   * What this node's failure detector last said about each peer, keyed exactly
   * like {@link members} — the state {@link ReachabilityChanged} is the
   * transition of (#161).
   *
   * Kept separately rather than read off `member.status`, because the two are
   * not the same fact.  A member's status travels in gossip, so `unreachable`
   * there may be a *peer's* observation rather than this node's, and it is only
   * ever written for a member that was `up` — a `joining` or `leaving` peer
   * falling silent moves nothing at all.  This map is strictly the local
   * detector's verdict, which is what a per-peer health gauge or a partition
   * diagnosis is actually asking for.
   *
   * It cannot outgrow the map #138 caps: entries are only ever created while
   * iterating {@link members}, {@link deleteMember} drops them with the member,
   * and {@link trackReachability} drops them when a member turns terminal.
   */
  private readonly reachability = new Map<string, boolean>();

  /**
   * The members this node holds `unreachable` on a peer's word rather than its
   * own, each with the moment the mark arrived on {@link ActorSystem.clock}
   * (#1828).  {@link clearsUnreachableMark} reads it to tell a mark this node
   * may clear on a heartbeat from one it may not clear yet.
   *
   * Written only by the gossip merge, where a record moves a member to
   * `unreachable`; a mark this node makes itself — its detector, a parked
   * peer, a refusal — leaves no entry.  Dropped by {@link setMember} once the
   * status is anything else and by {@link deleteMember}, so it is bounded by
   * the cap on {@link members}.
   */
  private readonly unreachableOnPeerWordSince = new Map<string, number>();

  /**
   * Cumulative counts of member records the merge path refused, split by the
   * guard that refused them.  `onGossip` diffs this across a frame to collapse
   * a frame's worth of refusals into one log line and one counter increment
   * per reason — logging per record would hand an attacker log amplification
   * in place of the growth it just lost, and it is a frame, not a record, that
   * an operator can act on.
   */
  private readonly refusalCounts: GossipRefusalCounts = {
    'map-cap': 0,
    'version-skew': 0,
    'timestamp-skew': 0,
    'replayed-frame': 0,
    'self-claim': 0,
    'removed-run': 0,
    'foreign-cluster': 0,
    'rate-limit': 0,
  };

  /**
   * One frame budget per connection peer (#1105), keyed like
   * {@link acceptedGossipSequences} and dropped with it.  Empty while the
   * budget is off.  See {@link admitsGossipRate}.
   */
  private readonly gossipSenderBudgets = new Map<string, GossipSenderBudget>();

  /**
   * The highest {@link GossipMessage.sequence} accepted from each connection
   * peer — the high-water mark that makes a captured gossip frame worthless on
   * a second delivery **to a receiver that holds a mark for its sender** (#112).
   *
   * That qualifier is the whole bound, and it is narrower than it looks:
   * {@link rememberGossipSequence} is the only writer and it runs in the gossip
   * path, so an entry exists for a peer this node has *accepted a frame from*
   * and for no other address.  A member learned third-party has none — see the
   * residuals on {@link admitsGossipSequence}.
   *
   * Keyed on the **connection's** peer, exactly like every authority rule
   * since #562, and not on the frame's `from` field: the payload is the one
   * thing an attacker fully controls, so keying there would let any connection
   * pin *another* member's mark and cut it out of this node's gossip — the
   * shape of the exploit #114 closed, reintroduced one field to the left.
   *
   * Bounded exactly like {@link reachability}: entries are only written for an
   * address the member map already holds, and {@link deleteMember} drops them
   * with the member, so the map #138 caps caps this one too.
   */
  private readonly acceptedGossipSequences = new Map<string, number>();

  /**
   * The clock each connection peer's accepted frames have shown, keyed like
   * {@link acceptedGossipSequences} and written and dropped with it — the state
   * the upper bound in {@link admitsGossipSequence} is derived from (#1262).
   * It records the incarnation the readings belong to, which is what makes the
   * mark *per (member, incarnation)*: a mark taken against one run of an
   * address says nothing about where the next run's counter is.
   */
  private readonly gossipSenderClocks = new Map<string, GossipSenderClock>();

  /**
   * This node's own gossip frame counter — see {@link GossipMessage.sequence}.
   * Seeded in `_start` from the wall-clock, for the same reason the self
   * member's version is: a restarted process must out-number anything its
   * previous incarnation sent, or peers would refuse its frames as replays
   * until it caught up.
   */
  private gossipSequence = 0;

  private heartbeatSeq = 0;
  private gossipTimer: Cancellable | null = null;
  private heartbeatTimer: Cancellable | null = null;
  private fdTimer: Cancellable | null = null;
  private seedTimer: Cancellable | null = null;
  /** Dials the seeds this node has not met, once it is up — see {@link redialUnmetSeeds}. */
  private seedRedialTimer: Cancellable | null = null;

  /**
   * A fresh discovery round, for a node that formed through discovery — see
   * {@link _setRediscovery} (#1853).  `null` for a node joined with static
   * seeds or none.
   */
  private rediscovery: (() => Promise<readonly NodeAddress[]>) | null = null;
  /** A rediscovery lookup is outstanding; the redial tick does not start a second. */
  private rediscoveryInFlight = false;
  /** Whether the smaller of two same-name clusters downs itself when they meet (#1176). */
  private readonly downSmallerIsland: boolean;
  /** Foreign clusters already reported, by the lowest address of each — one error line per island. */
  private readonly reportedIslands = new Set<string>();
  private weaklyUpTimer: Cancellable | null = null;
  private tombstonePruneTimer: Cancellable | null = null;
  private selfElectionTimer: Cancellable | null = null;
  /** Armed only when `publish-stats-interval` is positive (#842). */
  private statsTimer: Cancellable | null = null;
  /**
   * The join deadline and then its re-checks, one at a time — armed only when
   * `shutdown-after-unsuccessful-join` is positive (#1500).  See
   * {@link onJoinDeadline}.
   */
  private joinGiveUpTimer: Cancellable | null = null;
  /**
   * What the join give-up announced, once it has — so a listener that comes
   * late still hears it — and who is waiting to (#1500).  See
   * {@link _onJoinGivenUp}.
   */
  private joinGivenUp: JoinGiveUpNotice | null = null;
  private readonly joinGiveUpListeners = new Set<(notice: JoinGiveUpNotice) => void>();
  /** Fruitless seed-contact rounds so far, and whether the stall was reported (#1351). */
  private seedRounds = 0;
  private coldStartStallReported = false;
  /**
   * Whether {@link selfElect} promoted this node, as opposed to a peer's
   * leader doing it — the joined-vs-formed distinction #943 asks for.  Never
   * reset: election happens at most once per incarnation, and "formed a
   * cluster, then merged with another" is still a formation.
   */
  private _selfElected = false;

  /** Latch for {@link deadLetterUnclaimedSingleton}'s warning. */
  private warnedUnclaimedSingleton = false;
  private currentLeader: Option<Member> = none;
  private readonly weaklyUpAfterMs: number;
  private readonly publishStatsIntervalMs: number;
  private readonly shutdownAfterUnsuccessfulJoinMs: number;
  private readonly selfElection: SelfElectionPolicy;
  private readonly minimumMembersBeforeUp: number;
  private readonly minimumMembersBeforeUpPerRole: Readonly<Record<string, number>>;
  /**
   * A self-election {@link minimumMembersBeforeUp} is holding, and whether the
   * wait has been reported — see {@link selfElect} and {@link leaderActionsTick}.
   */
  private heldSelfElection: HeldSelfElection | null = null;
  private upThresholdWaitReported = false;

  private envelopeHandler: EnvelopeHandler | null = null;
  private readonly _envelopeHandlersByPath = new Map<string, EnvelopeHandler>();

  /**
   * Ask-response refs that have left this node inside a message body, by their
   * full path — see {@link _registerOutboundAskRef} (#1582).
   */
  private readonly outboundAskRefs = new Map<string, ActorRef>();
  private readonly wireHandlers = new Map<string, (message: WireMessage, from: NodeAddress) => void>();
  /**
   * Wire kinds this node has already named in a log line — see
   * {@link onUnclaimedWire}.  Bounded by
   * {@link MAX_REPORTED_UNCLAIMED_WIRE_KINDS}, because the values come off
   * the wire.
   */
  private readonly reportedUnclaimedWireKinds = new Set<string>();
  private started = false;

  private readonly downing: DowningProvider | null;
  /** The one {@link shutdownDowning} run, once a leave or a terminate has started it. */
  private downingShutdown: Promise<void> | null = null;
  /**
   * Whether a `down` verdict removes the peer when no {@link downing}
   * provider is configured (#1426) — on by default.  Its price: under a real
   * partition both sides remove each other and carry on, unless lease-majority
   * or another strategy is configured.  Off, the opt-out, parks the peer
   * instead; its price: a crashed node stays a member until a strategy,
   * `Cluster.down` or `POST /cluster/down` removes it.  Read only when no
   * provider is configured: a provider decides every removal.
   */
  private readonly failureDetectorAutoDown: boolean;
  /**
   * Whether a decision of {@link downing} that removes this node also runs the
   * coordinated-shutdown pipeline, rather than only leaving (#1456) — see
   * {@link applyDowningDecision}.
   */
  private readonly runCoordinatedShutdownWhenDown: boolean;
  /**
   * Peers parked with no provider and auto-down off — the opt-out — that this
   * node has already logged its warning about, keyed like {@link members}.
   *
   * One warning per parking rather than one per tick: the verdict is `down`
   * on every detection round until something removes the peer, and a line
   * per round would bury the one an operator needs.  A key leaves when the
   * peer is heard from again or leaves the map, so a peer that recovers and
   * falls silent a second time is reported a second time.
   */
  private readonly parkedWithoutResolver = new Set<string>();
  /**
   * The same bookkeeping for peers parked *for* a configured provider, so the
   * info line saying so is written once per parking too (#994).  Separate from
   * {@link parkedWithoutResolver} because readiness reads that set as "nothing
   * will remove these", which is not true of a peer a provider holds.
   */
  private readonly parkedForProvider = new Set<string>();
  /**
   * Peers that answered this node's heartbeat with a `membership-refused` —
   * they hold this run as `removed` — keyed like {@link members} (#940).
   *
   * Such a peer still sends frames: an acknowledgment already in flight, a
   * heartbeat queued while this node was stalled.  The peer is alive, but none
   * of it is evidence that it will have this node back, so none of it returns
   * the peer to `up`; the peer stays `unreachable` and this node's own downing
   * provider decides, which is how a node the cluster removed comes to remove
   * itself.  A key leaves with its member — a removal, a delete or a restart of
   * the peer — or when the peer's own gossip lists this run as a member again
   * ({@link withdrawRefusalOnGossip}).
   */
  private readonly refusedBy = new Set<string>();
  /**
   * The membership view the last applied downing decision was made on, so the
   * same view is not decided twice — and forgotten the moment the view moves
   * on, so a partition that recurs at the same addresses is decided again
   * (#934).  See {@link AppliedDecision}.
   */
  private readonly appliedDecision = new AppliedDecision();
  /** What this node downed, so a partition detected late is judged whole (#1807). */
  private readonly downedInThisPartition = new DownedInThisPartition();
  /**
   * How long the view must hold still before {@link downing} is consulted
   * (#839) — kept beside the window because the escalation log quotes it.
   *
   * Read once here rather than off `options` at each tick: the merge that
   * layers explicit options over HOCON over the built-in defaults happens once,
   * in `Cluster.join`, and a second read site would be a second answer.
   */
  private readonly stableAfterMs: number;
  /**
   * The stability window in front of {@link downing} (#839) — all of "may the
   * resolver be asked yet", in a class of its own so each of its guards is
   * reachable from a unit test with the clock supplied.
   */
  private readonly stabilityWindow: StabilityWindow;

  private constructor(system: ActorSystem, options: ClusterOptionsType) {
    this.system = system;
    // The incarnation is minted here rather than in `_start` so that it is
    // established before anything can be sent or received: the transport is
    // constructed with `selfAddress` two lines down and ships it in every
    // `hello`, and a `Cluster` that changed its own identity between
    // construction and start would have peers holding two of them (#940).
    // One per `Cluster` instance is one per `Cluster.join`, which is the
    // granularity the identifier is *for* — two runs on the same `host:port`
    // are two incarnations.
    // The advertised host, not the bound one: `selfAddress` is what goes into
    // every gossip frame, heartbeat and member record as the address peers
    // dial back, and a wildcard is not an address (#944).  `join` fills
    // `advertisedHost` in before constructing, so the `??` is for the private
    // constructor's other callers rather than a second policy.
    //
    // The port is the same story one axis over (#845): what goes in here is
    // the port peers dial, which is the bound one unless the deployment
    // published a different one.
    this.selfAddress = new NodeAddress(
      system.name,
      options.advertisedHost ?? resolveAdvertisedHost(options),
      options.advertisedPort ?? resolveAdvertisedPort(options),
      NodeAddress.mintIncarnation(),
    );
    this.selfRoles = new Set(options.roles ?? []);
    this.selfAppVersion = options.appVersion;
    // Every log line from here on names this node, so lines from different pods
    // with the same actor paths can be told apart (#995).  The address without
    // the incarnation: it is what an operator searches for.
    system._stampLogFields({ node: this.selfAddress.toString() });
    this.log = system.log.withSource(`cluster@${this.selfAddress}`);
    this._shardingHealthCheckNames = readShardingHealthCheckNamesFromConfig(system.config);
    // The frame cap only reaches a transport this constructor builds; an
    // injected one was constructed with its own, and silently re-capping
    // someone else's transport would be a surprise.
    // `options.host` and `options.port` are the *bind* target — the host may
    // be a wildcard and the port may be one nothing outside this container can
    // reach; `selfAddress` is the identity the transport announces in its
    // handshake and keys peers on.  Passing both pairs is what lets a
    // container bind every interface on its own port and still tell its peers
    // a single address to dial back (#944, #845).
    // The decode ceilings come straight out of `system.config` rather than
    // through `ClusterOptions`, and that is deliberate: what a JSON walker will
    // descend is a serialization concern that every codec in the process shares
    // (#880), not a per-cluster tunable, and threading it through the cluster
    // options type would put it in `ClusterConfigDefaults` — a shape whose test
    // asserts the exact object — for the sake of one call site.  The wire's tag
    // allow-list (#1303) comes the same way, from its own
    // `actor-ts.serialization.wire` block, for the same reason.
    // The association-lifecycle bounds ride along the same way (#846), and so
    // does the dial's connect deadline (#1475): they are `ClusterOptionsType`
    // fields so `actor-ts.remote.*` can reach them, and they reach the
    // transport here rather than being re-read from config inside it — the
    // transport is constructible without a `Config` at all, and a second read
    // site would be a second precedence order.
    this.transport =
      options.transport
      ?? new TcpTransport(this.selfAddress, this.log, {
        // Declarative TLS (#1854): the option, else `actor-ts.remote.tls.*`,
        // merged by `join`.  Unset or null is the plaintext wire.
        tls: options.tls ?? null,
        ...(options.requirePeerIdentity === undefined ? {} : { requirePeerIdentity: options.requirePeerIdentity }),
        maxFrameBytes: options.maxFrameBytes,
        bindHost: options.host,
        bindPort: options.port,
        readConstraints: readReadConstraintsOptionsFromConfig(system.config),
        wireDecode: readWireDecodeOptionsFromConfig(system.config),
        handshakeTimeoutMs: options.handshakeTimeoutMs,
        connectTimeoutMs: options.connectTimeoutMs,
        outboundQueueSize: options.outboundQueueSize,
        maxInboundConnections: options.maxInboundConnections,
        incompleteFrameIdleMs: options.incompleteFrameIdleMs,
      });
    // An injected transport was built before this run's incarnation was
    // minted, and cluster wire v2 requires it on every handshake (#823).
    // `adoptIdentity` adopts only an equal address, so a transport built for
    // another one would announce an identity no member is stored under and
    // the cluster would never converge, with nothing louder than warnings to
    // say why — #941's trap in every spelling but the one `NodeAddress.parse`
    // refuses.  Refused here instead, naming both (#1854).
    if (options.transport != null && options.transport.self.toString() !== this.selfAddress.toString()) {
      throw new OptionsError(
        `ClusterOptions: the injected transport was built for ${options.transport.self} but this node's address is `
          + `${this.selfAddress} — build the transport for the advertised host and port the cluster resolves, or set `
          + 'advertisedHost / advertisedPort to the address the transport announces',
        'ClusterOptions',
        'transport',
        options.transport.self.toString(),
      );
    }
    this.transport.adoptIdentity?.(this.selfAddress);
    const fdOptions: FailureDetectorOptionsType = {
      ...defaultFailureDetectorOptions,
      ...(options.failureDetector ?? {}),
    };
    // `fdOptions` is passed whole even for the φ-accrual detector, which reads
    // only its `heartbeatIntervalMs`: the cadence is the cluster's, and the
    // heartbeat and detection ticks `_start` arms are both scheduled from
    // `failureDetector.interval` whichever implementation answers it (#1142).
    // The system's clock, not the wall clock: the heartbeat and detection ticks
    // below are scheduled on `system.scheduler`, so under a `ManualScheduler`
    // they are driven by virtual time — and a detector reading `Date.now()`
    // would see a hundred of them arrive at the same instant (#1424).
    this.failureDetector = createFailureDetector(
      options.failureDetectorImplementation ?? DEFAULT_FAILURE_DETECTOR_IMPLEMENTATION,
      fdOptions,
      options.phiAccrual,
      this.system.clock,
    );
    this.gossipIntervalMs = options.gossipIntervalMs ?? DEFAULT_GOSSIP_INTERVAL_MS;
    this.seedRetryIntervalMs = options.seedRetryIntervalMs ?? DEFAULT_SEED_RETRY_INTERVAL_MS;
    this.unreachableGossipRounds = options.unreachableGossipRounds ?? DEFAULT_UNREACHABLE_GOSSIP_ROUNDS;
    this.weaklyUpAfterMs = options.weaklyUpAfterMs ?? 0;
    // Same `0` sentinel one line up: no timer, which is what an unset field
    // means too (#842).
    this.publishStatsIntervalMs = options.publishStatsIntervalMs ?? 0;
    // And once more for the join deadline: `0` arms none, which is what an
    // unset field means too (#1500).
    this.shutdownAfterUnsuccessfulJoinMs = options.shutdownAfterUnsuccessfulJoinMs ?? 0;
    this.selfElection = options.selfElection ?? 'immediate';
    this.minimumMembersBeforeUp = options.minimumMembersBeforeUp ?? DEFAULT_MINIMUM_MEMBERS_BEFORE_UP;
    this.minimumMembersBeforeUpPerRole = options.minimumMembersBeforeUpPerRole ?? {};
    this.downing = options.downing ?? null;
    this.downing?.bindSelfDown?.((reason) => this.onProviderDownsSelf(reason));
    // Beside `downing` because the two answer one question between them — who
    // removes a peer the detector has given up on.  The pair is legal: with a
    // provider configured the switch is inert, since the detector then only
    // parks a peer and the provider decides (#929; `failureDetectionTick`).
    this.failureDetectorAutoDown = options.failureDetectorAutoDown ?? DEFAULT_FAILURE_DETECTOR_AUTO_DOWN;
    this.downSmallerIsland = options.downSmallerIsland ?? DEFAULT_DOWN_SMALLER_ISLAND;
    this.runCoordinatedShutdownWhenDown = options.runCoordinatedShutdownWhenDown ?? DEFAULT_RUN_COORDINATED_SHUTDOWN_WHEN_DOWN;
    // Validated here rather than in `ClusterOptionsValidator`, which is the
    // shape the rest of `src/` uses for a nested options block: the detector
    // and the φ block are each checked by their own validator in their own
    // consumer's constructor (`FailureDetector`, `PhiAccrualFailureDetector`),
    // and this block's consumer is `Cluster` itself (#839).
    const splitBrainResolver: Partial<SplitBrainResolverOptionsType> = options.splitBrainResolver ?? {};
    new SplitBrainResolverOptionsValidator().validate(splitBrainResolver);
    this.stableAfterMs = splitBrainResolver.stableAfterMs ?? DEFAULT_STABLE_AFTER_MS;
    this._membershipSettleWindowMs =
      this.downing === null ? fdOptions.downAfterMs : Math.max(fdOptions.downAfterMs, this.stableAfterMs);
    this.stabilityWindow = new StabilityWindow(
      this.stableAfterMs,
      splitBrainResolver.downAllWhenUnstable ?? DEFAULT_DOWN_ALL_WHEN_UNSTABLE,
    );
    this.tombstoneTtlMs = options.tombstoneTtlMs ?? DEFAULT_TOMBSTONE_TTL_MS;
    this.tombstonePruneIntervalMs = options.tombstonePruneIntervalMs ?? DEFAULT_TOMBSTONE_PRUNE_INTERVAL_MS;
    // `0` is not "no floor" but "derive one", so it falls through exactly like
    // an unset field.  The HOCON leaf ships with `0s` as its documented
    // default, and a config file that spells a default out must behave like
    // one that omits it (#841).
    const minRetention = options.tombstoneMinRetentionMs;
    this.tombstoneMinRetentionMs = minRetention === undefined || minRetention === 0 ? 6 * fdOptions.downAfterMs : minRetention;
    this.maxVersionSkewMs = options.maxVersionSkewMs ?? DEFAULT_MAX_VERSION_SKEW_MS;
    this.maxMembers = options.maxMembers ?? DEFAULT_MAX_MEMBERS;
    this.maxTombstones = options.maxTombstones ?? DEFAULT_MAX_TOMBSTONES;
    this.gossipFramesPerSecondPerSender = options.gossipFramesPerSecondPerSender ?? DEFAULT_GOSSIP_FRAMES_PER_SECOND_PER_SENDER;
    this._envelopeTrust = new EnvelopeTrust(
      system,
      this.log,
      options.untrustedMode ?? DEFAULT_UNTRUSTED_MODE,
      options.trustedSelectionPaths ?? [],
    );
    this._remoteWatcher = new RemoteWatcher(this, this.log);
    this.configurationCompatibilityEnforce =
      options.configurationCompatibilityEnforce ?? DEFAULT_CONFIGURATION_COMPATIBILITY_ENFORCE;
    this.configurationCheckedPaths = new Set(
      options.configurationCompatibilityCheckedPaths ?? DEFAULT_CONFIGURATION_COMPATIBILITY_CHECKED_PATHS,
    );
    // Published here, from the resolved options, rather than read back out of
    // `system.config` anywhere later: the whole point is the EFFECTIVE value,
    // which is only assembled once — here — after the builder has been layered
    // over HOCON over the built-in defaults (#844).  The three the framework
    // can answer for itself; anything else arrives through
    // `publishConfigurationFact`.
    this.publishConfigurationFact(ConfigKeys.remote.maxFrameBytes, String(options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES));
    this.publishConfigurationFact(ConfigKeys.cluster.failureDetector.heartbeatInterval, String(fdOptions.heartbeatIntervalMs));
    this.publishConfigurationFact(ConfigKeys.cluster.tombstone.timeToLive, String(this.tombstoneTtlMs));
    // The serialization facts (#450) are restated on every registry change:
    // an application registers its serializers and classes whenever it
    // likes, usually after the cluster has started.  Only when one of them is
    // checked — the registry is then built here rather than on first send.
    if (
      this.configurationCheckedPaths.has(SERIALIZATION_BINDINGS_DIGEST_FACT)
      || this.configurationCheckedPaths.has(SERIALIZATION_DECODABLE_IDS_FACT)
    ) {
      this.publishSerializationFacts();
      this.serialization().onBindingsChanged(() => this.publishSerializationFacts());
    }
  }

  /**
   * Publish the two serialization facts from the registry as it stands, and
   * compare them against every peer already known (#450).
   *
   * The comparison runs when a peer's record arrives with something to adopt,
   * and a peer whose own facts never change sends nothing new — so without
   * the pass here, a binding this node adds after the cluster formed would
   * only ever be judged on the peers' side, and the containment check, which
   * only this side can make, would never run.
   */
  private publishSerializationFacts(): void {
    const registry = this.serialization();
    this.publishConfigurationFact(SERIALIZATION_BINDINGS_DIGEST_FACT, registry.bindingsDigest());
    this.publishConfigurationFact(SERIALIZATION_DECODABLE_IDS_FACT, registry.registeredIds().join(','));
    for (const member of this.members.values()) this.checkConfigurationAgreement(member);
  }

  /**
   * Entry point: start the cluster and attempt to contact seed nodes.
   *
   * Also publishes the instance to the {@link ClusterExtension}, which is
   * what makes `system.cluster`, `context.cluster` and an actor's
   * `this.cluster` resolve — so a clustered actor no longer has to have
   * the `Cluster` threaded in through its constructor (#833).
   *
   * Registration happens *before* `_start` on purpose: startup already
   * emits `MemberJoined` / `SelfUp`, and a subscriber woken by `SelfUp`
   * asking `system.cluster` must not be told there is none.  A failed
   * start puts the previous value back rather than leaving a cluster
   * that never bound its transport reachable system-wide.
   *
   * **A join has no deadline unless it is given one** (#1500).  A node whose
   * seeds never answer goes on dialling them.  With
   * {@link ClusterOptionsType.shutdownAfterUnsuccessfulJoinMs} — in HOCON
   * `actor-ts.cluster.shutdown-after-unsuccessful-join` — it gives up once
   * that long has passed and nothing can promote it: one warning naming the
   * key and the seeds, `leave()`, then the coordinated-shutdown pipeline with
   * `ClusterJoinUnsuccessfulReason`.  By
   * {@link ClusterOptionsType.selfElection} policy: `'immediate'` with a
   * non-empty seed list and `'never'` give up; a deferred policy does not,
   * because its pending timer holds the verdict and then forms a cluster of
   * one.  A node `weaklyUpAfterMs` moved on counts as not joined, and one
   * that `minimumMembersBeforeUp` holds with peers present keeps waiting,
   * since the members it lacks can still arrive.
   */
  static async join(system: ActorSystem, options: ClusterOptions): Promise<Cluster> {
    const merged = withClusterConfigDefaults(system.config, options as ClusterOptionsType);
    // Resolved here rather than in the constructor, for two reasons: the
    // validator has to see the address the node will actually advertise (a
    // wildcard reaching `selfAddress` is the whole of #944), and this is the
    // one place both entry points pass through — `bootstrapCluster` calls
    // `join`, so deriving it here is what keeps the two from answering the
    // question differently.
    const resolvedOptions: ClusterOptionsType = {
      ...merged,
      advertisedHost: resolveAdvertisedHost(merged),
      advertisedPort: resolveAdvertisedPort(merged),
    };
    new ClusterOptionsValidator().validate(resolvedOptions);
    refuseTlsBesideInjectedTransport(options as ClusterOptionsType);
    if ((options as ClusterOptionsType).tls === undefined && resolvedOptions.tls === null && resolvedOptions.transport == null) {
      // Only `remoteTlsFromConfig` answers null: certificate files named with
      // the switch off.  Plaintext was asked for — say what is being ignored.
      system.log.warn(
        `${ConfigKeys.remote.tls.enabled} is off, so the certificate files under actor-ts.remote.tls are ignored and `
          + 'the cluster wire is plaintext.  Turn it on to encrypt the wire, or remove the files (#1854).',
      );
    }
    if (advertisedHostWasDerived(merged)) reportDerivedAdvertisedHost(system, resolvedOptions);
    const cluster = new Cluster(system, resolvedOptions);
    const extension = system.extension(ClusterExtensionId);
    const previous = extension.get();
    extension._register(cluster);
    try {
      await cluster._start(resolvedOptions.seeds ?? []);
    } catch (e) {
      previous.fold(
        () => extension._unregister(),
        (earlier) => extension._register(earlier),
      );
      throw e;
    }
    // Leaving is part of shutting down, and until now nothing said so: the
    // `cluster-leave` phase was empty in every deployment, so a SIGTERM took
    // the node down while its peers still counted it a member and kept
    // routing to it until the failure detector gave up (#549).  Registered
    // after a successful `_start` on purpose — a cluster that never bound its
    // transport has nothing to leave.
    const coordinatedShutdown = system.extension(CoordinatedShutdownId);
    // The phase before it hands this node's shards off, which `leave()` would
    // do anyway; as a task of its own it runs under its own phase timeout, and
    // the shards are gone before the leave is even begun (#1465).
    coordinatedShutdown.addFrameworkTask(Phases.ClusterShardingShutdownRegion, SHARDING_SHUTDOWN_TASK_NAME, () =>
      cluster.shutdownSharding(),
    );
    coordinatedShutdown.addFrameworkTask(Phases.ClusterLeave, CLUSTER_LEAVE_TASK_NAME, () => cluster.leave());
    // A bare `terminate()` does not leave — with the shipped
    // `run-by-actor-system-terminate = false` it runs no pipeline — so the
    // downing provider was never shut down: a lease-majority winner went on
    // renewing its lease on a scheduler of its own, the members left behind
    // found the record taken, and the renewal timer kept the process alive
    // (#1753).  A prelude runs after a bare `terminate()` and at the end of
    // the pipeline alike; after a leave it finds the hook already called.
    system._beforeTerminate(() => cluster.onSystemTerminating());
    return cluster;
  }

  /**
   * One-call bootstrap — creates the {@link ActorSystem}, joins the
   * cluster, starts the Receptionist, waits for `SelfUp`, and wires
   * SIGTERM/SIGINT shutdown.  The headline shape for the clustered
   * case:
   *
   * ```ts
   * const { system, cluster, shutdown } = await Cluster.bootstrap({ name: 'my-app' });
   * ```
   *
   * Build the argument with `ClusterBootstrapOptions.create(name)`.
   * For the power-user path (own `ActorSystem.create`, own
   * `Cluster.join`, own signal wiring) keep using those directly —
   * this is purely additive sugar.
   *
   * The helper lives in `ClusterBootstrap.ts` and is loaded lazily
   * here to avoid a static import cycle (`ClusterBootstrap` ↔
   * `Cluster.join`).
   */
  static async bootstrap(
    options: import('./ClusterBootstrapOptions.js').ClusterBootstrapOptions,
  ): Promise<import('./ClusterBootstrap.js').BootstrappedCluster> {
    const { bootstrapCluster } = await import('./ClusterBootstrap.js');
    return bootstrapCluster(options);
  }

  /**
   * The cluster's sharding facade.  Lazily constructs (and memoises) one
   * `ClusterSharding` instance per cluster incarnation of the `ActorSystem` —
   * a re-join builds a fresh one, and {@link leave} stops what the old one
   * started (#1465) — so callers can start regions inline:
   *
   * ```ts
   * const region = cluster.sharding.start('cart', CartActor, {
   *   extractEntityId: (m) => m.entityId,
   * });
   * ```
   *
   * Equivalent to `ClusterSharding.get(cluster.system, cluster)` —
   * which still works for callers that prefer the explicit form.
   */
  get sharding(): ClusterSharding {
    return ClusterSharding.get(this.system, this);
  }

  /**
   * The cluster's singleton facade.  Binds the `ClusterSingleton` extension to
   * this Cluster on first access, so starting one hands back the ref directly:
   *
   * ```ts
   * const scheduler = cluster.singleton.start(JobSchedulerActor);
   * scheduler.tell({ kind: 'schedule', jobId: '42' });
   * ```
   *
   * Equivalent to `ClusterSingleton.get(cluster.system, cluster)` — which still
   * works for callers that hold the two separately.
   */
  get singleton(): ClusterSingleton {
    return ClusterSingleton.get(this.system, this);
  }

  /**
   * The cluster-wide event stream — the counterpart to `system.eventStream`,
   * which is one `ActorSystem` and therefore one node.  A publish here reaches
   * subscribers on every node; a publish there never leaves the process.
   *
   * ```ts
   * cluster.eventStream.subscribe(ref, 'order-placed');
   * cluster.eventStream.publish({ kind: 'order-placed', sku: 'XYZ-1' });
   * ```
   *
   * **Not to be confused with {@link Cluster.subscribe} below**, which is the
   * narrower and older of the two: it takes a callback rather than a ref,
   * carries only membership events, and replays the current membership on
   * subscribe.  This one is a general bus and replays nothing.
   *
   * Equivalent to `ClusterEventStream.get(cluster.system, cluster)`.
   */
  get eventStream(): ClusterEventStream {
    return ClusterEventStream.get(this.system, this);
  }

  /**
   * Subscribe to membership events.  The listener is immediately replayed the
   * membership that already exists, so a late subscriber still sees the world
   * it joined; `options.replayMode` chooses the form — see
   * {@link ClusterSubscriptionReplayMode}.
   *
   * Subscribing and unsubscribing from inside a listener are both safe
   * (#1294).  An event goes to the listeners that were subscribed when it was
   * emitted and still are when their turn comes:
   *
   * - a listener subscribed mid-dispatch starts with the next event, not the
   *   one in flight — for a membership change its replay already says the
   *   same thing, because the member map moves before the announcement goes
   *   out;
   * - a listener whose unsubscribe has run is not called again, not even with
   *   the event in flight;
   * - and neither shifts any other listener's delivery.
   */
  subscribe(
    listener: (event: ClusterEvent) => void,
    options?: { readonly replayMode?: ClusterSubscriptionReplayMode },
  ): () => void {
    const registration: ClusterListenerRegistration = { listener, subscribed: true };
    this._listeners.push(registration);
    // A match on this call's own argument rather than on an inbound message,
    // so the arms are the exempt kind; they still delegate, because the two
    // replays are two different shapes and reading them side by side is the
    // point.
    match(options?.replayMode ?? 'events')
      .with('events', () => this.replayAsEvents(listener))
      .with('snapshot', () => this.replayAsSnapshot(listener))
      .exhaustive();
    return () => {
      registration.subscribed = false;
      const index = this._listeners.indexOf(registration);
      if (index >= 0) this._listeners.splice(index, 1);
    };
  }

  /**
   * The membership as a subscriber is entitled to see it: no tombstones,
   * address order.
   *
   * The replay used to iterate the raw member map, so a `removed` entry — kept
   * for up to `tombstoneTtlMs` precisely so stale gossip cannot resurrect it —
   * was replayed as `MemberJoined`.  A listener attaching an hour after a node
   * left was told that node had just joined, and `getMembers()` disagreed with
   * the replay that was supposed to explain it.
   */
  private snapshotMembers(): ReadonlyArray<Member> {
    return [...this.getMembers()].sort((a, b) => a.address.compareTo(b.address));
  }

  private replayAsEvents(listener: (event: ClusterEvent) => void): void {
    for (const member of this.snapshotMembers()) {
      this.replay(listener, new MemberJoined(member));
      // The replay used to stop after `up`, so an `unreachable`, `leaving` or
      // `down` member reached a late subscriber as nothing but `joined` — the
      // states it most needs to know about, reported as the most benign one.
      for (const event of this.statusEventsOf(member)) this.replay(listener, event);
    }
    if (this.currentLeader.isSome()) {
      this.replay(listener, new LeaderChanged(this.currentLeader));
    }
  }

  private replayAsSnapshot(listener: (event: ClusterEvent) => void): void {
    const members = this.snapshotMembers();
    const unreachable = members.filter((member) => member.status === 'unreachable');
    this.replay(listener, new CurrentClusterState(members, unreachable, this.currentLeader));
  }

  /**
   * Deliver one replayed event to the subscribing listener alone.
   *
   * Deliberately not {@link emit}: a replay is addressed to the one listener
   * that just attached, and pushing it through the event stream would announce
   * a long-settled join to every other subscriber each time a panel opened.
   * The swallow-and-log contract is {@link emit}'s, so one bad event does not
   * cut the replay short.
   */
  private replay(listener: (event: ClusterEvent) => void, event: ClusterEvent): void {
    try {
      listener(event);
    } catch (e) {
      this.log.warn('listener threw during replay', e);
    }
  }

  private _listeners: ClusterListenerRegistration[] = [];

  /**
   * Current snapshot of known members.  `removed` entries are kept
   * internally as tombstones (so stale gossip can't resurrect them
   * via the merge path) but are filtered out here — the public
   * contract is "members the cluster currently considers part of
   * the topology".
   */
  getMembers(): ReadonlyArray<Member> {
    return Array.from(this.members.values()).filter((member) => member.status !== 'removed');
  }

  /**
   * This node's own membership record, or `undefined` before the join has
   * created it.  Unlike {@link getMembers} it does **not** filter a `removed`
   * self: the tombstoned record — status and all — is exactly the diagnostic
   * a caller holding a stale handle after {@link leave} is asking for.
   */
  selfMember(): Member | undefined {
    return this.members.get(this.selfAddress.toString());
  }

  /**
   * `true` once {@link selfElect} turned this node `up`: it formed a new
   * cluster (of one, until others join it) rather than being promoted by an
   * existing cluster's leader.  This is the observable behind
   * `BootstrappedCluster.formedNewCluster`, and the mechanism a test binds to
   * when "joined instead of forming a rival" is the claim (#1087).
   */
  get selfElected(): boolean {
    return this._selfElected;
  }

  /**
   * @internal Whether seed addresses other than our own are configured — the
   * half of {@link expectsRemotePeers} that does not move with membership.  The
   * singleton manager reads it with {@link selfElected}: a node that formed its
   * own cluster although seeds exist may sit beside a cluster it never reached
   * (#1264).
   */
  get _hasSeeds(): boolean {
    return this.seedAddrs.length > 0;
  }

  /**
   * Whether this node is, or is configured to become, part of a multi-node
   * cluster: a member with an address other than our own is known, or seed
   * addresses are configured.  `seedAddrs` is self-excluding (`_start` skips
   * our own address), so a standalone single node stays `false` by
   * construction.  The persistence storage advisory keys on this (#1356):
   * per-node storage is the documented default on a single node and a
   * silent history fork on more than one.
   */
  expectsRemotePeers(): boolean {
    if (this.seedAddrs.length > 0) return true;
    return this.getMembers().some((member) => !member.address.equals(this.selfAddress));
  }

  /**
   * THIS node's resolved store identities — the facts
   * {@link publishStorageIdentity} gossips on the self member and
   * {@link checkStorageIdentityAgreement} compares peers against (#1358).
   * Filled lazily as stores resolve; a value that arrives before `_start`
   * mints the self member waits here and seeds it.
   */
  private readonly selfStorageIdentities: { journal?: string; snapshotStore?: string; durableStateStore?: string } = {};
  /** One mismatch warning per store kind per node lifetime — same latch shape as the #1356 advisory. */
  private readonly storageIdentityMismatchReported = new Set<keyof StorageIdentitiesData>();

  /**
   * Record one of this node's store identities (#1358).  Deliberately NOT a
   * version-bumped member update: the version clock has one lane and the
   * leader is already writing in it — a self bump here raced the leader's
   * `joining → up` promotion to the same `version + 1`, and with no
   * equal-version tie-break in `mergeMember` (#935's class) the two sides
   * wedged, each ignoring the other's record forever.  Instead the claims
   * ride as an overlay: {@link memberDataForGossip} stamps them onto every
   * self record this node sends, and receivers fill them in version-neutrally
   * ({@link adoptStorageIdentities}).  The next gossip round spreads them; no
   * membership event fires — nothing about the topology changed.
   */
  publishStorageIdentity(field: keyof StorageIdentitiesData, identity: string): void {
    this.selfStorageIdentities[field] = identity;
  }

  /**
   * The application version this node states, fixed for the life of this
   * incarnation (#843) — `undefined` when the deployment set none, which keeps
   * the field off every frame.  Seeds the self member and is stamped onto
   * every self record that leaves ({@link memberDataForGossip}); see
   * {@link adoptAppVersion} for why it rides the overlay lane.
   */
  private readonly selfAppVersion: string | undefined;

  /**
   * The gossiped form of a member — the self record leaves stamped with the
   * current identity claims, configuration facts and app version, whatever
   * version it carries.  See {@link publishStorageIdentity} for why this is a
   * stamp and not a stored member update.
   */
  private memberDataForGossip(member: Member): MemberData {
    if (!member.address.equals(this.selfAddress)) return member.toData();
    const identities = this.selfStorageIdentitiesSnapshot();
    const facts = this.selfConfigurationFactsSnapshot();
    const data = member.toData();
    const withIdentities = identities === undefined ? data : { ...data, storageIdentities: identities };
    const withFacts = facts === undefined ? withIdentities : { ...withIdentities, configurationFacts: facts };
    return this.selfAppVersion === undefined ? withFacts : { ...withFacts, appVersion: this.selfAppVersion };
  }

  /**
   * Fill identity claims into a record we otherwise ignore (equal or older
   * version).  Fill-only and version-neutral on purpose: the claims are the
   * subject node's own statement riding an overlay lane, so adopting them
   * must neither advance the merge clock nor overwrite claims we already
   * hold — a genuinely changed identity arrives with a new incarnation's
   * higher version and takes the full merge path.
   */
  private adoptStorageIdentities(existing: Member, incoming: Member): void {
    if (incoming.storageIdentities === undefined) return;
    if (incoming.address.equals(this.selfAddress)) return;
    const current = this.members.get(incoming.address.toString()) ?? existing;
    // A previous run's record, relayed after a restart, would fill the new
    // run's empty slot — and the slot is fill-only, so the new run's own
    // statement could never replace it, and the agreement check would compare
    // against a database the node no longer uses (#1752).
    if (namesAnotherRun(current, incoming)) return;
    if (current.storageIdentities !== undefined) return;
    this.setMember(current.withStorageIdentities(incoming.storageIdentities));
    this.checkStorageIdentityAgreement(incoming);
  }

  private selfStorageIdentitiesSnapshot(): StorageIdentitiesData | undefined {
    const { journal, snapshotStore, durableStateStore } = this.selfStorageIdentities;
    if (journal === undefined && snapshotStore === undefined && durableStateStore === undefined) return undefined;
    return { ...this.selfStorageIdentities };
  }

  /**
   * Two members claiming different identities for the same store kind are
   * not reading the same database — the failure #1358 exists to surface,
   * and the one that no locality declaration can catch: two nodes each on
   * their own Postgres, a stale connection string, a restored backup.  Once
   * per kind per node lifetime, at warn: by the time this fires the
   * divergence may already be real, and the operator needs the pointer, not
   * a page per gossip round.  Only claims both sides actually make are
   * compared — absence stays silent (mixed versions, undeclared stores,
   * replicated event sourcing, which publishes nothing).
   */
  private checkStorageIdentityAgreement(member: Member): void {
    if (member.address.equals(this.selfAddress)) return;
    const claims = member.storageIdentities;
    if (claims === undefined) return;
    for (const field of STORAGE_IDENTITY_FIELDS) {
      const ours = this.selfStorageIdentities[field];
      const theirs = claims[field];
      if (ours === undefined || theirs === undefined || ours === theirs) continue;
      if (this.storageIdentityMismatchReported.has(field)) continue;
      this.storageIdentityMismatchReported.add(field);
      this.log.warn(
        `persistence: ${STORAGE_IDENTITY_FIELD_LABELS[field]} storage identity differs between this node `
          + `and ${member.address} — the two are not reading the same database, so an entity that moves `
          + 'between them recovers a different history: two nodes, two histories, no error on either '
          + '(#1358). Point every node at the SAME database instance (matching connection strings, one '
          + 'bucket, one keyspace), or use replicated event sourcing where per-node journals are the '
          + 'intended design.',
      );
    }
  }

  /**
   * THIS node's published configuration facts — the effective values
   * {@link publishConfigurationFact} gossips on the self member and
   * {@link checkConfigurationAgreement} compares peers against (#844).
   *
   * A `Map` rather than the plain object {@link selfStorageIdentities} is,
   * because the keys here are not three names this file wrote down: a caller
   * names them, and a plain object would put `__proto__` and every accessor on
   * `Object.prototype` in reach of a write and of a read that finds a method
   * where it expected a claim.  The wire record is materialised from it in
   * {@link selfConfigurationFactsSnapshot}, where the same care applies once
   * rather than at every call site.
   */
  private readonly selfConfigurationFacts = new Map<string, string>();
  /**
   * One report per (fact, peer) per node lifetime, bounded by
   * {@link MAX_REPORTED_CONFIGURATION_MISMATCHES} because both halves of the
   * key come off the wire.
   */
  private readonly configurationMismatchReported = new Set<string>();

  /**
   * Publish one of this node's effective settings for its peers to compare
   * against (#844).
   *
   * Deliberately NOT a version-bumped member update, for the reason
   * {@link publishStorageIdentity} tells at length: a self bump for an overlay
   * claim races the leader's `joining → up` promotion to the same
   * `version + 1`, and `mergeMember` has no equal-version tie-break, so the
   * two sides wedge permanently.  The facts ride the same stamped overlay —
   * {@link memberDataForGossip} puts them on every self record this node
   * sends, receivers take them version-neutrally
   * ({@link adoptConfigurationFacts}), and no membership event fires because
   * nothing about the topology changed.
   *
   * **Callable at any point in a node's life, and that is the whole point.**
   * The three facts the framework itself publishes are resolved in the
   * constructor, before a single frame moves, but an application's own value
   * is often resolved later — a shard count read from a migration, a partition
   * count a broker hands back.  A call after every peer's record has settled
   * still reaches every peer's comparison, because
   * {@link adoptConfigurationFacts} takes a member's restatement of its own
   * facts and not only its first statement.  It did not, until #844's repair:
   * an overlay claim never bumps the member version, so every frame after the
   * first took a branch that dropped it.
   *
   * `name` is by convention the HOCON path whose effective value this is; the
   * value is stringified by the caller, because what is compared is equality
   * and what is printed is a diagnostic, and both want one representation.
   *
   * Silently dropped when the name is not in `checked-paths`: that list is an
   * allow-list of what **leaves this node**, so a fact nobody asked for is
   * never gossiped rather than gossiped and ignored.  Dropped too when the
   * name or the value would not survive the receive side's caps — publishing
   * something every peer discards is a check that reports nothing.
   */
  publishConfigurationFact(name: string, value: string): void {
    if (!this.configurationCheckedPaths.has(name)) return;
    if (name.length > MAX_CONFIGURATION_FACT_NAME_LENGTH) return;
    if (!CONFIGURATION_FACT_NAME_PATTERN.test(name)) return;
    if (value.length === 0 || value.length > MAX_CONFIGURATION_FACT_VALUE_LENGTH) return;
    if (this.selfConfigurationFacts.size >= MAX_CONFIGURATION_FACTS && !this.selfConfigurationFacts.has(name)) {
      return;
    }
    this.selfConfigurationFacts.set(name, value);
  }

  /**
   * Take configuration claims off a record we otherwise ignore (equal or older
   * version), version-neutrally so taking them cannot advance the merge clock.
   *
   * **Who may change them, not whether they have been seen before** — and that
   * distinction is the #844 repair.  This began as a copy of
   * {@link adoptStorageIdentities}, which is fill-only: a slot it has already
   * written is never written again.  That reasoning is sound one lane over,
   * and its JSDoc says why — a store identity is resolved once at construction,
   * so a *genuinely* changed one arrives with a new incarnation's higher
   * version and takes the full merge path, which makes any second claim at an
   * unchanged version either a stale relay or a hostile one.
   *
   * It does not hold for these.  {@link publishConfigurationFact} is a public
   * runtime API whose purpose is to state a value after the member record has
   * settled, and an overlay claim deliberately does not bump the version — so
   * under fill-only every publication after a peer's first frame was dropped
   * on every peer, silently, and the whole check reduced to whatever each node
   * happened to have resolved in its constructor.
   *
   * What the fill-only guard was actually protecting is worth keeping, and is
   * kept: gossip is epidemic, so a record about B can reach this node from C
   * carrying an arbitrarily old copy of B's facts, and letting one overwrite
   * B's own statement would flap the comparison against whichever copy arrived
   * last.  The rule that separates the two cases needs no new state: **only
   * the member itself may restate its facts; anyone may relay them into an
   * empty slot.**  `from` is the connection the frame arrived on, which is the
   * same anchor {@link maySpeakFor}'s second rule already rests the whole
   * merge path on — a payload field is the one thing an attacker fully
   * controls, a connection is not.
   *
   * Three shapes were weighed against that one:
   *
   * - **A separate clock for the overlay**, bumped on publish and compared
   *   independently of the member version.  It converges through relays, which
   *   this does not, and costs a wire field that is a peer-supplied number
   *   deciding whether a claim wins — so it would need its own plausibility
   *   cap, or a peer pins its claim forever at `Infinity`.  The convergence it
   *   buys is not needed: the subject's own frame is the freshest statement of
   *   its own facts by construction, and every member gossips to every other.
   * - **Bumping the member version on publish.**  Still refused, and the
   *   reason has not weakened: {@link publishStorageIdentity} records that a
   *   self bump races the leader's `joining → up` promotion to the same
   *   `version + 1`, which `mergeMember` has no tie-break for, and the two
   *   sides then wedge forever.  A runtime publish makes that race *more*
   *   likely, not less, because it can happen at any moment rather than only
   *   at startup.
   * - **Comparing without adopting**, so a divergence is reported even where
   *   the stored copy is left alone.  Refused because
   *   {@link divergesInConfiguration} reads the stored record: reporting off a
   *   copy this node did not store would print an `error` saying it has
   *   stopped placing work on a peer that {@link placementCandidates} still
   *   returns.  The report and the enforcement have to read the same record.
   *
   * An unchanged restatement — the steady state, since every round carries the
   * whole member map — is not a write.  Without that check the member entry
   * would be replaced once per round per peer for no change at all.
   *
   * It re-reads the member from the map rather than trusting `existing`,
   * because the identity overlay one lane over may already have replaced it in
   * this same merge — writing a stale `existing` back would drop whatever that
   * one just filled in.
   *
   * Residual, and self-healing: the higher-version path merges a record
   * wholesale from whichever peer sent it, so a relay's older copy of B's
   * facts can land there on a status change.  B's own next frame restates the
   * current ones and this method now takes them, which is the half that did
   * not exist before.
   */
  private adoptConfigurationFacts(from: NodeAddress, existing: Member, incoming: Member): void {
    if (incoming.configurationFacts === undefined) return;
    if (incoming.address.equals(this.selfAddress)) return;
    const current = this.members.get(incoming.address.toString()) ?? existing;
    // The previous run's facts are not this run's, whoever relays them: they
    // could bar the member from placement under an enforcing compatibility
    // check until the new run happened to restate its own (#1752).
    if (namesAnotherRun(current, incoming)) return;
    const held = current.configurationFacts;
    if (held !== undefined) {
      if (!incoming.address.equals(from)) return;
      if (sameConfigurationFacts(held, incoming.configurationFacts)) return;
    }
    this.setMember(current.withConfigurationFacts(incoming.configurationFacts));
    this.checkConfigurationAgreement(incoming);
  }

  /**
   * Take a member's application version off a record we otherwise ignore
   * (equal or older version), version-neutrally (#843).  **The label is one
   * run's statement: the member's own frame says what it is — a label, or
   * none — and a relay may only fill an empty slot, with a label for the run
   * that slot holds.**
   *
   * **Why the run, and not just the address.**  A restart is a new
   * incarnation at the same `host:port`, so both runs' records share a map key
   * and `NodeAddress.equals` cannot tell them apart.  A peer that has not yet
   * heard of the restart still holds the previous run's record — live, or the
   * tombstone its leave left — and gossips it at the previous run's lower
   * version, which lands here on the new run's entry.  Filling from it showed
   * a node rolled back onto a release that states no label, or deployed
   * without `APP_VERSION`, cluster-wide with the label of the run before it,
   * for the whole of the new run.  So a record naming another run is no
   * statement about this one, whoever sends it.  A relay has to name the
   * held record's run to fill its slot; one that names none — relayed through
   * a node that predates the incarnation field (#940) — leaves the slot to the
   * subject's own frame, because nothing says whose label it carries.
   *
   * **Why the subject's silence counts.**  Within one run the first copy to
   * fill a slot need not be the subject's, and a node that states no label
   * sends no field, so a relay's invention used to stand for the rest of the
   * run.  The subject's own frame is the freshest statement of its own label by
   * construction — it is stamped from what the node states
   * ({@link memberDataForGossip}) — so it is taken as it is, empty included.
   * A relay's record without a label clears nothing: a node that predates the
   * field sends every record that way.  What this cannot stop is a relay
   * filling the slot again after the subject's frame has emptied it; the
   * subject's next frame takes it back, and a relay able to do that is an
   * active member that can rewrite the whole record at a higher version
   * anyway.
   *
   * **Why the overlay lane, for a label that never changes within one
   * incarnation.**  A plain record field would be enough once every node knows
   * it, and not before: a node that predates the field drops it from every
   * record it relays and every record it re-versions — a promotion, an
   * `unreachable` mark — and such a node is in the cluster for exactly the
   * window the label exists for, the first rolling update that ships it.
   * {@link mergeMember} stores a first sighting as received and replaces
   * wholesale on a higher version, so every member first learned through, or
   * re-versioned by, a node of the previous release would show no label on
   * every peer until its next status change.  With this, the subject's own
   * next frame fills the slot.
   *
   * **Why not fill-only**, the way {@link adoptStorageIdentities} is: that is
   * the relay half of the rule above, and alone it keeps a relay's invention
   * for the rest of the run.  Keying the subject's authority on the connection
   * the frame arrived on — the anchor {@link maySpeakFor} rests the merge on —
   * is what lets it correct the slot without letting a stale or hostile relay
   * overwrite what the subject said.
   *
   * **Never through {@link publishConfigurationFact}.**  Checked paths are
   * *compared*, and with `enforce = on` a peer whose value differs is barred
   * from {@link placementCandidates} — which every rolling update would do to
   * half the cluster by definition.  The label is shown, never compared.
   *
   * No membership event fires, because nothing about the topology changed,
   * and an unchanged restatement — the steady state — is not a write.  It
   * re-reads the member from the map because the two overlays before it may
   * already have replaced the entry in this same merge.
   */
  private adoptAppVersion(from: NodeAddress, existing: Member, incoming: Member): void {
    if (incoming.address.equals(this.selfAddress)) return;
    const current = this.members.get(incoming.address.toString()) ?? existing;
    if (namesAnotherRun(current, incoming)) return;
    if (incoming.address.equals(from)) {
      if (current.appVersion === incoming.appVersion) return;
      this.setMember(current.withAppVersion(incoming.appVersion));
      return;
    }
    if (incoming.appVersion === undefined || current.appVersion !== undefined) return;
    if (current.address.incarnation === undefined || incoming.address.incarnation === undefined) return;
    this.setMember(current.withAppVersion(incoming.appVersion));
  }

  /**
   * The wire form of this node's facts, or `undefined` when it publishes none
   * — which is what an empty `checked-paths` produces, and what keeps the
   * field off the gossip frame entirely rather than shipping an empty object.
   */
  private selfConfigurationFactsSnapshot(): ConfigurationFactsData | undefined {
    if (this.selfConfigurationFacts.size === 0) return undefined;
    const snapshot: Record<string, string> = {};
    for (const [name, value] of this.selfConfigurationFacts) {
      // `defineProperty`, not assignment, for the reason `Member`'s sanitizer
      // gives: the names are caller-supplied, and `[[Set]]` walks the
      // prototype chain.
      Object.defineProperty(snapshot, name, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return snapshot;
  }

  /**
   * Two members with different effective values for a setting the deployment
   * asked to be checked are running a cluster that only looks homogeneous
   * (#844).  The seeded case is the wire cap: a frame over a peer's lower
   * limit kills the association, and the sender is never told why.
   *
   * Only facts **both** sides state are compared, so absence stays silent —
   * a peer that predates the field, one whose `checked-paths` is empty, and
   * one that simply publishes something else all say nothing rather than
   * something wrong.
   *
   * Reported once per fact per peer, at `warn` and at `error` when enforcing.
   * The pair rather than the fact alone, because the second diverging peer is
   * the interesting one and a report naming no address cannot be acted on;
   * bounded all the same, since both halves come off the wire.
   *
   * Reads go through `Object.hasOwn`: `claims` is a plain object and a fact
   * legitimately named `tostring` under
   * {@link CONFIGURATION_FACT_NAME_PATTERN} would otherwise be answered by
   * `Object.prototype` rather than by the peer.
   */
  private checkConfigurationAgreement(member: Member): void {
    if (member.address.equals(this.selfAddress)) return;
    const claims = member.configurationFacts;
    if (claims === undefined) return;
    for (const [name, ours] of this.selfConfigurationFacts) {
      if (!Object.hasOwn(claims, name)) continue;
      const theirs = claims[name];
      if (theirs === undefined || this.factAgrees(name, ours, theirs)) continue;
      const latch = `${name}@${member.address}`;
      if (this.configurationMismatchReported.has(latch)) continue;
      if (this.configurationMismatchReported.size >= MAX_REPORTED_CONFIGURATION_MISMATCHES) continue;
      this.configurationMismatchReported.add(latch);
      this.reportConfigurationMismatch(member, name, ours, theirs);
    }
  }

  /**
   * One divergence, said once, in the two places an operator looks: the log
   * and the event stream.  Both carry **both** values — "the wire cap
   * disagrees" without them sends the reader back to the two config files the
   * message was supposed to save them opening.
   *
   * `error` when enforcing and `warn` otherwise, because the two are different
   * events: enforcing means this node has already stopped placing work on that
   * peer, which is a capacity change somebody has to know about, while warning
   * means nothing has changed yet.
   */
  private reportConfigurationMismatch(member: Member, fact: string, ours: string, theirs: string): void {
    const keys = ConfigKeys.cluster.configurationCompatibilityCheck;
    const enforcing = this.configurationCompatibilityEnforce;
    const consequence = enforcing
      ? 'Enforcement is on, so this node has stopped placing work on that peer until the ' + 'values agree.'
      : `Nothing has changed as a result: set ${keys.enforce} = on to bar a diverging peer `
        + "from this node's placement candidates.";
    const message =
      fact === SERIALIZATION_DECODABLE_IDS_FACT
        ? `configuration: ${member.address} cannot decode serializer id(s) `
          + `${this.serializerIdsMissingAt(theirs).join(', ')}, which this node encodes bound message classes with — `
          + `it decodes ${theirs}, so a message of such a class sent to it is dropped on arrival (#450). `
          + 'Register the same serializers on every node that receives those classes. '
          + `${consequence}`
        : `configuration: ${fact} differs between this node (${ours}) and `
          + `${member.address} (${theirs}) — ${keys.checkedPaths} asks for the two to agree (#844). `
          + 'What is compared is the EFFECTIVE value, so check the code that builds the options as '
          + `well as the config file. ${consequence}`;
    if (enforcing) this.log.error(message);
    else this.log.warn(message);
    // For the decodable ids, what was compared on this side is the ids this
    // node encodes with, so that is the value the event carries as ours.
    const compared = fact === SERIALIZATION_DECODABLE_IDS_FACT ? this.serialization().encodingSerializerIds().join(',') : ours;
    this.emit(new MemberConfigurationMismatch(member, fact, compared, theirs, enforcing));
  }

  /**
   * Whether any fact both this node and `member` publish disagrees — the
   * predicate {@link placementCandidates} filters on while enforcing (#844).
   *
   * Derived from the member record on every call rather than remembered in a
   * set, so it cannot go stale, cannot leak with the member map, and stays
   * correct for peers whose divergence was past
   * {@link MAX_REPORTED_CONFIGURATION_MISMATCHES} to report.  The record now
   * carries a peer's *latest* statement rather than only its first
   * ({@link adoptConfigurationFacts}), which is what makes a divergence
   * introduced at runtime — or repaired at runtime — reach this at all.
   *
   * A second, independent copy of {@link checkConfigurationAgreement}'s loop,
   * and it needs both of that one's guards for its own reasons: absence has to
   * stay silent or every rolling deploy bars half the cluster, and the read
   * has to go through `Object.hasOwn` or a fact legitimately named
   * `constructor` is answered by `Object.prototype` and bars every peer that
   * does not publish it.
   */
  private divergesInConfiguration(member: Member): boolean {
    const claims = member.configurationFacts;
    if (claims === undefined) return false;
    for (const [name, ours] of this.selfConfigurationFacts) {
      if (!Object.hasOwn(claims, name)) continue;
      const theirs = claims[name];
      if (theirs !== undefined && !this.factAgrees(name, ours, theirs)) return true;
    }
    return false;
  }

  /**
   * Whether a peer's value of one fact agrees with this node's — equality,
   * except for {@link SERIALIZATION_DECODABLE_IDS_FACT}, which agrees when the
   * peer can decode every serializer id this node encodes a bound body with
   * (#450).  Containment rather than equality, so node types that register
   * different serializers on purpose still agree as long as nothing one sends
   * is lost on the other.  The comparison is from this node's side only: the
   * peer judges the other direction against its own encoding ids.
   */
  private factAgrees(name: string, ours: string, theirs: string): boolean {
    if (name !== SERIALIZATION_DECODABLE_IDS_FACT) return ours === theirs;
    return this.serializerIdsMissingAt(theirs).length === 0;
  }

  /**
   * The serializer ids this node encodes with that a peer's published
   * decodable ids lack.  A value that is not a comma-separated list of ids
   * lacks all of them: the peer claimed something, and it is not a list.
   */
  private serializerIdsMissingAt(decodableIds: string): number[] {
    const encoding = this.serialization().encodingSerializerIds();
    const listed = decodableIds.split(',');
    if (!listed.every((entry) => /^\d+$/.test(entry))) return encoding;
    const decodable = new Set(listed.map(Number));
    return encoding.filter((id) => !decodable.has(id));
  }

  /**
   * The up-members this node is willing to put work on — {@link upMembers}
   * minus, while
   * `actor-ts.cluster.configuration-compatibility-check.enforce` is on, any
   * peer whose checked configuration disagrees with this node's (#844).
   *
   * A **local send decision**, and only ever that.  This node knows only what
   * its peers have gossiped, so the set is asymmetric by construction: with A
   * and B agreeing and C diverging, C excludes A and B while they exclude only
   * C.  Feeding that into anything *elected* — a singleton's host, a shard's
   * home — produces two winners, which is the split-brain the check exists to
   * warn about, arrived at by a different road.  So `ClusterRouter` filters
   * its routees on this and `ClusterSingletonManager` and `ShardCoordinator`
   * deliberately do not: the singleton manager reads {@link upMembers}, and
   * the coordinator asks each node's record in {@link getMembers} whether
   * its status is `up` — the same set, answered per node.
   *
   * Self is always a candidate: a node cannot usefully refuse to place work on
   * itself, and the peer that disagrees is the one making the same judgement
   * in the other direction.
   */
  placementCandidates(): Member[] {
    if (!this.configurationCompatibilityEnforce) return this.upMembers();
    return this.upMembers().filter((member) => member.address.equals(this.selfAddress) || !this.divergesInConfiguration(member));
  }

  /** {@link placementCandidates}, narrowed to members carrying `role`. */
  placementCandidatesWithRole(role: string): Member[] {
    return this.placementCandidates().filter((member) => member.hasRole(role));
  }

  /** Members in the `up` state, ordered by address — the "active set". */
  upMembers(): Member[] {
    return Array.from(this.members.values())
      .filter((member) => member.status === 'up')
      .sort((a, b) => a.address.compareTo(b.address));
  }

  /** Reachable members (up + weakly-up + joining + leaving), as {@link Member.isReachable} counts them. */
  reachableMembers(): Member[] {
    return Array.from(this.members.values()).filter((member) => member.isReachable());
  }

  /** Up members that carry the given role tag. */
  upMembersWithRole(role: string): Member[] {
    return this.upMembers().filter((member) => member.hasRole(role));
  }

  /**
   * The cluster leader: the **lowest-addressed** up-member.
   *
   * Not the oldest member, which is what this used to claim and what Akka
   * actually does (#525).  Address order and join order are unrelated, so a
   * node that joins last leads immediately if its host/port sorts first — and
   * it takes over whatever the leader hosts, including cluster singletons.
   *
   * The property the leader is *for* is that every node names the same one
   * from gossip it already has, and address order gives that without a
   * monotonic join sequence in the gossip payload.  Worth knowing when you
   * reason about which node ends up leading: it is decided by addressing, not
   * by uptime, so it is stable across restarts of the same pod and unstable
   * across a re-address.
   */
  leader(): Option<Member> {
    const ups = this.upMembers();
    return ups.length > 0 ? some(ups[0]!) : none;
  }

  /** True if this node is currently the leader. */
  isLeader(): boolean {
    return this.leader().exists((l) => l.address.equals(this.selfAddress));
  }

  /**
   * Resolve once this node is a full member (`up`) and at least
   * `minimumMembers` members are `up`; with `timeoutMs` set, reject with
   * `ClusterReadyTimeoutError` when the deadline fires first.  Without
   * `timeoutMs` it waits indefinitely, like `ActorSystem.whenTerminated()` —
   * see {@link ClusterReadinessOptions.timeoutMs} for why no default
   * deadline exists at this layer.  The one other deadline it answers to is
   * the join's own: when `shutdown-after-unsuccessful-join` gives the join
   * up, the wait rejects at once with the same error type (#1500).
   */
  awaitReady(options?: ClusterReadinessOptions): Promise<void> {
    return awaitClusterReady(this, options);
  }

  /**
   * @internal Hear about this node giving its join up (#1500) — at once, when
   * it already has — until the returned function is called.
   *
   * The readiness wait is the consumer.  A node that gave up is never going to
   * be ready, so a wait that ran on to its own deadline would report the wrong
   * deadline, after the system it waited on was already gone — and a
   * `Cluster.bootstrap` whose wait outlived the give-up hung that long before
   * rejecting.  A listener is called at most once and dropped after it.
   */
  _onJoinGivenUp(listener: (notice: JoinGiveUpNotice) => void): () => void {
    if (this.joinGivenUp !== null) {
      listener(this.joinGivenUp);
      return () => {};
    }
    this.joinGiveUpListeners.add(listener);
    return () => {
      this.joinGiveUpListeners.delete(listener);
    };
  }

  /**
   * Synchronous probe of the same predicate {@link awaitReady} waits on.
   * `timeoutMs` is ignored — a probe has no deadline.
   */
  isReady(options?: ClusterReadinessOptions): boolean {
    return isClusterReadyNow(this, options);
  }

  /**
   * Register a handler for inbound user envelopes.  Kept for backward
   * compatibility — prefer `_registerEnvelopeHandler(path, handler)` which
   * allows multiple extensions (ClusterSharding, DistributedPubSub, …) to
   * share the envelope pipeline.
   */
  _setEnvelopeHandler(handler: EnvelopeHandler): void {
    this.envelopeHandler = handler;
  }

  /**
   * Publish a cluster event that this Cluster did not produce itself.
   *
   * Membership events all originate here, but `ShardMapChanged` is derived
   * from state only the sharding coordinator has, and it has to surface on
   * every node rather than just the leader's.  Rather than let sharding reach
   * into `emit`, it goes through this door — same listeners, same event
   * stream.
   */
  _publishClusterEvent(event: ClusterEvent): void {
    this.emit(event);
  }

  /** Route envelopes addressed to `path` to `handler`.  Returns unsubscribe. */
  _registerEnvelopeHandler(path: string, handler: EnvelopeHandler): () => void {
    this._envelopeHandlersByPath.set(path, handler);
    return () => this._envelopeHandlersByPath.delete(path);
  }

  /**
   * @internal Make an outstanding ask's reply ref resolvable from a marker in
   * a body that comes back to this node (#1582).  Returns unregister.
   *
   * The per-path envelope handler makes an ask ref reachable as an envelope's
   * `to` (#517).  A marker *inside* a body takes the other road — the ref
   * decoder, which resolves a same-node marker against the actor tree, where
   * an ask ref does not live.  So a message sent through a `RemoteActorRef`
   * to this node's own address, which travels the transport loopback, arrived
   * with its `replyTo` decoded to `Nobody` and the ask timed out.
   *
   * Its own map rather than a lookup in the envelope handlers: those include
   * framework endpoints — the singleton manager's hand-over path, the pub-sub
   * mediator — which a marker a peer wrote into a body must not be able to
   * name.  This one holds only refs this node encoded itself.
   */
  _registerOutboundAskRef(path: string, ref: ActorRef): () => void {
    this.outboundAskRefs.set(path, ref);
    return () => {
      this.outboundAskRefs.delete(path);
    };
  }

  /** @internal The outstanding ask ref encoded at `path`, if there is one (#1582). */
  _outboundAskRef(path: string): ActorRef | undefined {
    return this.outboundAskRefs.get(path);
  }

  /**
   * Send an envelope to a remote node.  Used by RemoteActorRef and by the
   * PubSub / Singleton extensions.  Any `ActorRef` embedded in the user
   * payload is rewritten to a `WireActorRef` marker here — this is the
   * single chokepoint where every cross-node message leaves, so hooking
   * the encode step once covers all paths (sharding, pub-sub, singleton,
   * direct remote-ref).  Receiving nodes decode in `onEnvelope`.
   *
   * Returns `false` when {@link mayAddress} refused the destination, `true`
   * when the envelope was handed to the transport — which is still a
   * best-effort send, not a delivery.
   */
  _sendEnvelope(to: NodeAddress, env: EnvelopeMessage): boolean {
    if (!this.mayAddress(to, env.kind)) return false;
    // A body whose class has a `SerializationExtension` binding crosses as the
    // bytes that serializer writes, named by its id (#450).  Asked of the body
    // as the caller sent it, before `encodeRefs` copies it into a plain object
    // that no longer has the class a binding is keyed on.
    const bound = this.serialization().boundSerializerFor(env.body);
    if (bound !== undefined) {
      if (!this.peerMayDecode(to, bound.id)) return false;
      let bytes: Uint8Array;
      let manifest: string;
      try {
        manifest = bound.manifest(env.body);
        bytes = bound.toBinary(env.body);
      } catch (e) {
        // `tell` is fire-and-forget, so the refusal is logged rather than thrown
        // into the sending actor — the same answer the transport gives a body
        // its own codec refuses.
        this.log.error(`dropping an envelope to ${env.to}: serializer '${bound.name}' (id ${bound.id}) refused its body`, e);
        return false;
      }
      this.transport.send(to, { ...env, body: bytes, serializerId: bound.id, manifest });
      return true;
    }
    const encoded: EnvelopeMessage = { ...env, body: encodeRefs(env.body, this) };
    this.transport.send(to, encoded);
    return true;
  }

  private serialization(): SerializationExtension {
    this.serializationRegistry ??= this.system.extension(SerializationExtensionId);
    return this.serializationRegistry;
  }

  /**
   * Whether a body bound to `serializerId` may be encoded for `to` (#450).
   * Always, unless `configuration-compatibility-check.enforce` is on, the
   * decodable ids are a checked fact, and the peer published a list that
   * lacks the id — then the body is refused here, at the sender, rather than
   * crossing the wire to be dropped on arrival.  A local send decision only,
   * like every other effect of enforcement; a peer that published no list
   * (an older node, or one not checking the fact) is never refused, for the
   * reason the agreement check stays silent on absence.
   *
   * Logged once per peer and id, at error: an operator has to register the
   * serializer there, and a line per message would bury that.
   */
  private peerMayDecode(to: NodeAddress, serializerId: number): boolean {
    if (!this.configurationCompatibilityEnforce || !this.configurationCheckedPaths.has(SERIALIZATION_DECODABLE_IDS_FACT)) {
      return true;
    }
    const claims = this.members.get(to.toString())?.configurationFacts;
    if (claims === undefined || !Object.hasOwn(claims, SERIALIZATION_DECODABLE_IDS_FACT)) return true;
    const decodable = claims[SERIALIZATION_DECODABLE_IDS_FACT];
    if (decodable === undefined || decodable.split(',').includes(String(serializerId))) return true;
    const latch = `${serializerId}@${to}`;
    if (
      !this.undecodableRefusalsReported.has(latch)
      && this.undecodableRefusalsReported.size < MAX_REPORTED_CONFIGURATION_MISMATCHES
    ) {
      this.undecodableRefusalsReported.add(latch);
      this.log.error(
        `refusing to send a message bound to serializer id ${serializerId} to ${to}: that node decodes only `
          + `${decodable}, and ${ConfigKeys.cluster.configurationCompatibilityCheck.enforce} is on (#450). `
          + 'Register the serializer on that node; this is logged once per node and id.',
      );
    }
    return false;
  }

  /**
   * The body of an envelope as the sender's binding wrote it, read back through
   * the serializer registered here under the same id (#450) — or `undefined`
   * when there is none, or it refused the bytes, which is logged: the frame was
   * well-formed, so the connection stays and only this message is lost.
   */
  private deserializedBody(
    from: NodeAddress,
    message: EnvelopeMessage & { serializerId: number },
  ): { value: unknown } | undefined {
    const serializer = this.serialization().findById(message.serializerId);
    if (serializer === undefined) {
      this.log.warn(
        `dropping an envelope from ${from} to ${message.to}: it names serializer id ${message.serializerId}, `
          + 'which is not registered on this node',
      );
      return undefined;
    }
    try {
      return { value: serializer.fromBinary(message.body as Uint8Array, message.manifest ?? '') };
    } catch (e) {
      this.log.warn(
        `dropping an envelope from ${from} to ${message.to}: serializer '${serializer.name}' (id ${serializer.id}) `
          + 'could not read its body',
        e,
      );
      return undefined;
    }
  }

  /** Register a handler for a specific wire-message discriminator. */
  /**
   * @internal Put one frame on the transport as-is.  For the core protocol's
   * own extension points — remote death watch sends its three kinds through
   * here — not for user payloads, which go through `_sendEnvelope` so that
   * embedded refs are rewritten.
   *
   * Returns `false` when {@link mayAddress} refused the destination, so a
   * caller that keeps state for an answer — remote death watch — can tell a
   * frame that will never leave from one that is merely in flight.
   */
  _sendWire(to: NodeAddress, message: WireMessage): boolean {
    if (!this.mayAddress(to, message.kind)) return false;
    this.transport.send(to, message);
    return true;
  }

  /**
   * Whether a frame may leave for `to` through {@link _sendEnvelope} or
   * {@link _sendWire} (#936).
   *
   * Every address these two are handed can come from a peer: a ref marker in
   * an envelope body decodes to a `RemoteActorRef` for whatever node it names,
   * the receptionist and pub-sub rebuild nodes out of gossip, and remote death
   * watch sends a `watch` frame to the node of any ref an actor watches.  The
   * transport dials whatever it is given, so an actor answering a decoded
   * `replyTo` — the idiom every handler uses — opened a connection to an
   * address of the sender's choosing and wrote a frame to it: a cloud metadata
   * endpoint, an internal admin port.
   *
   * Two destinations are allowed:
   *
   * - **A member that is not a tombstone.**  Every legitimate envelope goes to
   *   one, and a member's address came through the merge rules rather than out
   *   of a message body.  A tombstone is a node that has left, so nothing
   *   should be sent to it — and it would otherwise be the one kind of member a
   *   stranger can mint by gossiping a `removed` record about an address.
   * - **A node the transport already holds a connection to**, acked or still
   *   dialling ({@link Transport.holdsConnectionTo}).  Sending over an existing
   *   connection dials nothing, and it covers two sends to a node this one has
   *   not admitted yet: the reply to a member that learnt of this node first —
   *   during a join that is the usual order — and a `tell` to a seed straight
   *   after `Cluster.join` resolves, which `TcpTransport` queues on the
   *   connection the join opened until its handshake lands.  `peers()` lists
   *   acked connections only, so asking it dropped that `tell`.
   *
   * The gate is here rather than inside `Transport.send` on purpose: the
   * transport has no view of membership, and the core protocol has to dial
   * non-members — seeds while joining, a joiner the seed has not admitted yet.
   * Those sends go to `transport.send` directly and are not affected.
   *
   * A refused frame is dropped, as a frame to a node that cannot be reached
   * is, and reported by {@link reportOutboundRefusal}.
   */
  private mayAddress(to: NodeAddress, kind: string): boolean {
    const member = this.members.get(to.toString());
    if (member !== undefined && member.status !== 'removed') return true;
    if (holdsConnectionTo(this.transport, to)) return true;
    this.reportOutboundRefusal(to, kind);
    return false;
  }

  /**
   * Count a refused send, and fold it into at most one WARN per
   * {@link OUTBOUND_REFUSAL_REPORT_INTERVAL_MS}.
   *
   * The counter carries the signal and the log is rate-limited, as for inbound
   * envelope refusals: a peer can make every message it sends carry a hostile
   * ref, and one line per refusal would let it write this node's log at its
   * own rate.  The counter is labelled by frame family only — `envelope` or
   * `wire` — because the destination is exactly the unbounded value a label
   * must not be.  The line names the most recent destination, escaped, since
   * it may be a stranger's choice; the commonest one is a node that has just
   * left.
   *
   * The interval is measured on `system.clock`, not the wall clock, so it
   * follows whatever scheduler the system runs on.  Under a `ManualScheduler`
   * the first refusal is still logged — the last-report mark starts at
   * negative infinity, not zero, and virtual time may well start at zero —
   * and later ones fold, counted, into the next line once the test advances
   * the clock past the interval.  A test that never advances it sees one line
   * and the counter, which is the honest reading of "nothing has elapsed".
   * `EnvelopeTrust.report` folds the same way on the wall clock; it is a
   * counted entry of the wall-clock ratchet (#1424) and moves with the rest.
   */
  private reportOutboundRefusal(to: NodeAddress, kind: string): void {
    const frame = kind === 'envelope' ? 'envelope' : 'wire';
    metricsOf(this.system)
      .counter(
        'cluster_outbound_refusals_total',
        { frame },
        {
          help:
            'Cumulative count of frames this node refused to send because the destination '
            + 'was neither a cluster member nor a node this one already holds a connection to.',
        },
      )
      .inc();
    this.outboundRefusalsSuppressed += 1;
    const now = this.system.clock.now();
    if (now - this.lastOutboundRefusalReportAt < OUTBOUND_REFUSAL_REPORT_INTERVAL_MS) return;
    this.lastOutboundRefusalReportAt = now;
    const count = this.outboundRefusalsSuppressed;
    this.outboundRefusalsSuppressed = 0;
    this.log.warn(
      `refused to send ${count} frame(s) to an address that is neither a member nor held by an open connection `
        + `— most recently ${sanitizeWireKindForLog(kind)} to ${sanitizeNodeAddressForLog(to)}`,
    );
  }

  _onWire(kind: string, handler: (message: WireMessage, from: NodeAddress) => void): () => void {
    this.wireHandlers.set(kind, handler);
    return () => this.wireHandlers.delete(kind);
  }

  /**
   * @internal The peers this node has parked past `down-after` because no
   * downing provider is configured and `failure-detector.auto-down` is off,
   * keyed like the member map (#1426).  Read live by the `cluster-transport`
   * readiness check, which expects none of them: nothing will remove a parked
   * peer, so a survivor that waited for it would stay out of rotation for
   * good.  A key leaves when the peer is heard from again or leaves the map —
   * see {@link parkedWithoutResolver}.
   */
  _parkedPeers(): ReadonlySet<string> {
    return this.parkedWithoutResolver;
  }

  /**
   * Operator-initiated force-down of a remote peer (#56).  Mirrors the
   * private `evaluateDowning` path: marks the peer `down`, emits the
   * lifecycle events, tombstones with `removedAt` so stale gossip
   * can't resurrect it, and tells the failure detector to forget it.
   *
   * Returns `true` if a member was found and downed, `false` if the
   * address was unknown or already terminal (`down`/`removed`).
   *
   * Intended for operator tooling — the management HTTP endpoint
   * `POST /cluster/down` calls this directly.  Don't use it as a
   * replacement for the failure detector / downing provider in normal
   * flow; it's a manual override.  It is also the way out of the opt-out
   * when no strategy is configured: with `failure-detector.auto-down` off
   * the detector only parks a crashed peer at `unreachable`, and this is
   * what removes it (#1426).
   */
  down(addr: NodeAddress | string): boolean {
    if (!this.started) return false;
    const key = typeof addr === 'string' ? addr : addr.toString();
    const member = this.members.get(key);
    if (!member) return false;
    if (member.status === 'down' || member.status === 'removed') return false;
    if (member.address.equals(this.selfAddress)) {
      // Don't try to tombstone ourselves — that's `leave()`'s job.
      return false;
    }
    const downed = member.withStatus('down');
    // Announces `MemberDown` itself — see `emitStatusTransition` (#1428).
    this.updateMember(downed);
    const removed = this.tombstoneOf(downed);
    this.setMember(removed);
    this.emit(new MemberRemoved(removed));
    this.log.info(`operator force-down: ${member.address}`);
    return true;
  }

  /**
   * Rotate the TLS material of the cluster transport without a restart
   * (#1172).
   *
   * With no argument the `actor-ts.remote.tls` files are read again — the
   * operator replaces `cert-file`, `key-file` and `ca-file` on disk, then
   * calls this, from a `SIGHUP` handler or a timer.  With an argument that
   * material is used instead, for TLS configured in code.
   *
   * Every handshake after this one presents the new certificate and trusts
   * the new `ca`, in both directions; a connection already open keeps the
   * session it negotiated until it next reconnects.  Roll a new CA out in two
   * steps: first a `ca` that trusts both the old and the new issuer on every
   * node, then the new certificates.
   *
   * Rejects, with the old material still in force, when the transport runs no
   * TLS, when the new material is incoherent or unreadable, or when it would
   * change whether peers must present a certificate.
   */
  async reloadTls(tls?: TlsTransportOptionsType): Promise<void> {
    const material = tls ?? remoteTlsFromConfig(this.system.config);
    if (material === undefined || material === null) {
      throw new Error(
        'Cluster.reloadTls: no material was given, and actor-ts.remote.tls is not enabled — there is no file to re-read',
      );
    }
    if (this.transport.reloadTls === undefined) {
      throw new Error(`Cluster.reloadTls: the ${this.transport.constructor.name} transport has no TLS material to replace`);
    }
    await this.transport.reloadTls(material);
  }

  /**
   * Gracefully leave the cluster: hand off this node's shards and stop the
   * sharding this cluster started, then broadcast `leave` and stop the
   * transport.
   *
   * The hand-off comes first, and is waited out, because of what a peer does
   * with the broadcast: it removes this node, and its coordinator re-homes the
   * shards this node hosted.  Broadcast first, and those shards ran on both
   * nodes until the process ended (#1465).  So when the peers hear of the
   * leave, nothing of those shards runs here any more, and once this resolves
   * a re-join on the same system can start the same types again.
   */
  async leave(): Promise<void> {
    if (!this.beginLeaving()) return;
    // Usually done already, by the phase before this one; then this is the
    // promise that phase waited on.
    await this.shutdownSharding();
    await this.depart();
  }

  /**
   * Leave without a hand-off, for a node the cluster no longer has a use for:
   * one its own downing decision took out (#1456), or one that gave its join up
   * (#1500).  Both callers rely on the departure being synchronous — self is
   * `leaving`, the peers are told, every timer is stopped before this returns —
   * and there is nobody to hand shards to first: the peers that downed this
   * node have already re-homed them, and a node that never joined hosts none.
   * So the sharding stops beside the departure rather than ahead of it, and
   * stops all the same: actors left running for a cluster that is gone are the
   * defect {@link leave} exists to prevent (#1465).
   */
  private async leaveAtOnce(): Promise<void> {
    if (!this.beginLeaving()) return;
    const departed = this.depart();
    await Promise.all([this.shutdownSharding(), departed]);
  }

  /**
   * What both leaves do first, and whether this one is the first: `false`
   * when the cluster was already leaving, or never started.
   */
  private beginLeaving(): boolean {
    if (!this.started) return false;
    this.started = false;
    // Drop the pipeline's tasks with the membership they named.  A process that
    // leaves and re-joins — a test, a reconfiguration — would otherwise hit
    // `addTask`'s duplicate-name check on the second `Cluster.join`.  Safe to
    // do here even though `leave()` is usually *called by* one of them:
    // `runPhase` snapshots the list before invoking anything.
    const coordinatedShutdown = this.system.extension(CoordinatedShutdownId);
    coordinatedShutdown.removeTask(Phases.ClusterLeave, CLUSTER_LEAVE_TASK_NAME);
    coordinatedShutdown.removeTask(Phases.ClusterShardingShutdownRegion, SHARDING_SHUTDOWN_TASK_NAME);
    return true;
  }

  /**
   * Stop being a member: self moves to `leaving`, the reachable peers are
   * told, gossip, heartbeats and every other timer stop — all of it before the
   * first `await` — and then the transport closes while the downing provider
   * gives back what it holds.
   */
  private async depart(): Promise<void> {
    // The readiness checks stay registered, and this is the whole point of
    // them.  Leaving used to un-register the pair here — before self had even
    // been moved to `leaving` — which left `checkReadiness()` empty on a node
    // whose only readiness checks were the cluster's.  An empty aggregate
    // reads as healthy at every consumer, so `/ready` answered 200 and the
    // gRPC health service answered SERVING for a node that had deliberately
    // gone out of service: the load balancer kept sending it traffic right up
    // to the moment the process died (#655).  Both checks report DOWN from
    // here on instead — self stays `leaving` in its own view — and a re-`join`
    // retires them at its own registration point.
    const me = this.members.get(this.selfAddress.toString());
    if (me) {
      this.updateMember(me.withStatus('leaving'));
    }
    const leaveMessage: LeaveMessage = { kind: 'leave', node: this.selfAddress.toJSON() };
    const peers = this.reachableMembers().filter((member) => !member.address.equals(this.selfAddress));
    this.log.debug(`leaving — sending leave to ${peers.length} reachable peer(s)`);
    for (const member of peers) this.transport.send(member.address, leaveMessage);
    this.gossipTimer?.cancel();
    this.heartbeatTimer?.cancel();
    this.fdTimer?.cancel();
    this.seedTimer?.cancel();
    this.seedRedialTimer?.cancel();
    this.weaklyUpTimer?.cancel();
    this.tombstonePruneTimer?.cancel();
    this.selfElectionTimer?.cancel();
    this.statsTimer?.cancel();
    this.joinGiveUpTimer?.cancel();
    this._remoteWatcher.shutdown();
    // The provider's hook comes after the failure-detector tick is cancelled,
    // so nothing asks it to decide again once it has given its lease back
    // (#1454), and beside the transport closing rather than ahead of it: a
    // release still on its way to a backend does not hold the transport open.
    await Promise.all([this.shutdownDowning(), this.transport.shutdown()]);
  }

  /**
   * Let the downing provider give back what it holds, once nothing will ask it
   * to decide again — a lease-majority resolver's lease, which its backend
   * would otherwise go on renewing for as long as the process runs (#1454).  A
   * hook that throws or rejects is logged and goes no further: a leave must not
   * fail because a release did, and a lease left behind runs out at its TTL.
   */
  private shutdownDowning(): Promise<void> {
    // At most once per cluster, whichever of a leave and a terminate gets here
    // first (#1753): the bundled providers return early on a second call, but
    // the hook is a contract for any provider, and "released once" is the
    // cluster's promise rather than each implementation's.
    this.downingShutdown ??= this.releaseDowning();
    return this.downingShutdown;
  }

  /** The one call {@link shutdownDowning} makes — see there. */
  private async releaseDowning(): Promise<void> {
    try {
      await this.downing?.shutdown?.();
    } catch (error) {
      this.log.warn('the downing provider could not release what it holds', error);
    }
  }

  /**
   * The termination prelude {@link join} registers (#1753): stop asking the
   * downing provider for decisions, then let it give back what it holds.
   *
   * The failure-detector tick goes first for the reason {@link depart} cancels
   * it before the same hook: it is the only caller of `decide()`, and a decision
   * taken after the release could acquire the lease again.  Nothing else is
   * torn down here — the system's own termination stops the scheduler the
   * remaining timers run on — and nothing is announced: a node that terminates
   * without leaving is, to its peers, a node that went silent, which is exactly
   * what the failure detector and the downing strategies exist to handle.
   */
  private async onSystemTerminating(): Promise<void> {
    this.fdTimer?.cancel();
    await this.shutdownDowning();
  }

  /**
   * Hand off and stop what this cluster's sharding facade started, if anything
   * did (#1465): the `cluster-sharding-shutdown-region` task, and the first
   * thing {@link leave} does.  Never builds a facade — one nobody asked for has
   * nothing to stop.
   */
  private async shutdownSharding(): Promise<void> {
    await ClusterSharding._existing(this.system, this)?._shutdown();
  }

  /* ================================ Internal ================================ */

  private async _start(seeds: string[]): Promise<void> {
    this.transport.setHandler((from, message) => this.handleWire(from, message));
    await this.transport.start();
    this.started = true;
    this._remoteWatcher.start();

    // Self is "joining" initially; transitions to "up" once at least
    // one peer has acknowledged us (or we are the seed).  We seed
    // the version with a wall-clock epoch (`Date.now()`) instead of
    // a constant `1` so that, when this address is restarted after
    // a graceful leave, the new incarnation's gossip out-versions
    // the `removed` tombstone surviving on peers — that's what
    // makes rejoin-after-leave converge cleanly (see the
    // `existing.removed && incoming.version > existing.version`
    // branch in `mergeMember`).  Within a single incarnation
    // version is still a monotonically-increasing logical clock;
    // the epoch only ensures a fresh process starts above any
    // version that previous incarnation could have reached.
    const me = new Member(
      this.selfAddress,
      'joining',
      Date.now(),
      this.selfRoles,
      // Store identities that resolved before the join seed the member here;
      // later ones arrive through `publishStorageIdentity` (#1358).
      undefined,
      this.selfStorageIdentitiesSnapshot(),
      // The configuration facts are not stored here — they ride the stamp in
      // `memberDataForGossip`.  The app version is known from the options and
      // fixed for this incarnation, so it seeds the record (#843).
      undefined,
      this.selfAppVersion,
    );
    // Same seed, same argument: peers hold a high-water mark per sender, so a
    // fresh process has to start above every frame the previous incarnation of
    // this address ever sent (#112).
    this.gossipSequence = Date.now();
    this.setMember(me);
    this.emit(new MemberJoined(me));
    this.log.debug(`self joining: epoch=v${me.version} roles=[${[...this.selfRoles].join(',')}]`);

    for (const seed of seeds) {
      const address = NodeAddress.parse(seed.includes('@') ? seed : `${this.system.name}@${seed}`);
      if (!address.equals(this.selfAddress)) this.seedAddrs.push(address);
    }

    if (this.seedAddrs.length > 0) {
      this.log.debug(`contacting ${this.seedAddrs.length} seed(s): [${this.seedAddrs.map((a) => a.toString()).join(',')}]`);
      this.contactSeeds();
      // Keep dialling the seeds until self is `up` — not until one of them
      // answers, and not merely until self leaves `joining`.  This loop is the
      // only thing that ever reaches a seed that had not started yet: gossip
      // and heartbeats go to members already in the map, so a node that stops
      // dialling too early waits, unknown to that seed, for good.  `weakly-up`
      // is too early.  It is this node's own timer moving it on, not a leader
      // admitting it, so it leaves the node exactly as far from `up` as
      // `joining` did — stopping there stranded every node promoted before its
      // seed came up (#1493).  Since this is also the one timer that runs
      // exactly while the node is stuck, it carries the diagnosis for the case
      // where nothing will ever promote it (#1351).
      this.seedTimer = this.system.scheduler.scheduleAtFixedRateFunction(
        this.seedRetryIntervalMs,
        this.seedRetryIntervalMs,
        () => {
          const self = this.members.get(this.selfAddress.toString());
          if (!self || (self.status !== 'joining' && self.status !== 'weakly-up')) {
            this.seedTimer?.cancel();
            this.seedTimer = null;
            return;
          }
          this.seedRounds += 1;
          this.reportColdStartStall(self.status);
          this.contactSeeds();
        },
      );
    }

    // Deliberately after seed contact, and no longer inside its `else`: with a
    // deferred policy the two run together — the node dials its seeds *and*
    // holds a deadline for the case where none of them answers.
    this.armSelfElection();

    // Schedule automatic joining→weakly-up promotion if configured.
    if (this.weaklyUpAfterMs > 0) {
      this.weaklyUpTimer = this.system.scheduler.scheduleOnceFunction(this.weaklyUpAfterMs, () => {
        const me = this.members.get(this.selfAddress.toString());
        if (me?.status === 'joining') {
          this.updateMember(me.withStatus('weakly-up'));
        }
        this.weaklyUpTimer = null;
      });
    }

    // Counted from here, the join, and not from anything before it: a
    // bootstrap's discovery and stable observation have already run, and the
    // question the deadline asks is how long joining takes (#1500).
    this.armJoinGiveUp();

    this.gossipTimer = this.system.scheduler.scheduleAtFixedRateFunction(this.gossipIntervalMs, this.gossipIntervalMs, () =>
      this.gossipTick(),
    );
    if (this.seedAddrs.length > 0 || this.rediscovery !== null) this.armSeedRedial();
    this.heartbeatTimer = this.system.scheduler.scheduleAtFixedRateFunction(
      this.failureDetector.interval,
      this.failureDetector.interval,
      () => this.heartbeatTick(),
    );
    this.fdTimer = this.system.scheduler.scheduleAtFixedRateFunction(
      this.failureDetector.interval,
      this.failureDetector.interval,
      () => this.failureDetectionTick(),
    );
    this.tombstonePruneTimer = this.system.scheduler.scheduleAtFixedRateFunction(
      this.tombstonePruneIntervalMs,
      this.tombstonePruneIntervalMs,
      () => this.tombstonePruneTick(),
    );
    // Armed only when asked for.  The other four timers are how the cluster
    // works; this one is a reporting convenience, so an unconfigured node
    // schedules nothing at all rather than a task that publishes to nobody
    // (#842).
    if (this.publishStatsIntervalMs > 0) {
      this.statsTimer = this.system.scheduler.scheduleAtFixedRateFunction(
        this.publishStatsIntervalMs,
        this.publishStatsIntervalMs,
        () => this.publishStatsTick(),
      );
    }

    // Last, so a start that threw earlier leaves nothing registered: the
    // rollback in `join` puts the extension slot back but has no cluster to
    // take checks off, and a half-started one answering `/ready` would be
    // worse than a system with none at all (#655).
    //
    // The undo is deliberately dropped.  Nothing on the way out of service
    // calls it — `leave()` leaves both checks reporting DOWN — and the one
    // caller that must, a later `join` on this same system, retires the
    // previous pair from inside `registerClusterHealthChecks`.  The
    // shard-region checks `actor-ts.sharding.healthcheck.names` asks for go in
    // and out with the pair; their names were read in the constructor, so a
    // list that cannot be read never got this far (#1465).
    registerClusterHealthChecks(this, healthChecksOf(this.system));
  }

  private contactSeeds(): void {
    const me = this.members.get(this.selfAddress.toString());
    if (!me) return;
    // One frame for the whole round: each seed keeps its own high-water mark
    // for this node, so a shared sequence is delivered once per peer.  A retry
    // round composes a new one and therefore out-numbers this.
    const initialGossip: GossipMessage = {
      kind: 'gossip',
      from: this.selfAddress.toJSON(),
      sequence: this.nextGossipSequence(),
      members: [this.memberDataForGossip(me)],
    };
    for (const seed of this.seedAddrs) {
      // Not a seed this node holds as a tombstone: nothing decides about one,
      // and an entry registered here would be the one its revival inherits —
      // judged on the silence since this round instead of from its admission.
      if (this.watchesLivenessOf(seed)) this.failureDetector.register(seed);
      this.transport.send(seed, initialGossip);
    }
  }

  /**
   * The next value for {@link GossipMessage.sequence}: this node's wall clock,
   * or one past the previous value when the clock has not moved on (#1262).
   *
   * Following the clock rather than counting frames is what lets a receiver
   * bound a sender's next number by the clock offset it has already shown
   * ({@link admitsGossipSequence}).  A counter advances by one per frame, so a
   * long-lived node's numbers lag its clock by its whole uptime, and a receiver
   * could only bound them by `now + maxVersionSkewMs` — the gap one restamped
   * capture used to pin the mark for minutes.  Strictly increasing still, so a
   * clock stepped backwards never repeats a number.
   */
  private nextGossipSequence(): number {
    this.gossipSequence = Math.max(this.gossipSequence + 1, Date.now());
    return this.gossipSequence;
  }

  /**
   * Apply {@link ClusterOptionsType.selfElection} — decide whether this node
   * is allowed to turn itself `up` without anyone's agreement, and if so when.
   *
   * A match on this node's own configuration rather than on an inbound
   * message, so the arms are the exempt kind; they still delegate, because the
   * three policies are three different mechanisms and reading them side by
   * side is the point.
   */
  private armSelfElection(): void {
    match(this.selfElection)
      .with('immediate', () => this.onImmediateSelfElection())
      .with('never', () => this.onNeverSelfElection())
      .with(P.number, (afterMs) => this.onDeferredSelfElection(afterMs))
      .exhaustive();
  }

  /** The historical rule: an empty seed list means "I am the first node". */
  private onImmediateSelfElection(): void {
    if (this.seedAddrs.length > 0) return;
    // Debug, unlike the deferred path: "started with no seeds, so I am the
    // first node" is a statement of the configuration, not a decision, and it
    // is the normal shape of every single-node development run.
    this.selfElect('no seeds configured', 'debug');
  }

  private onNeverSelfElection(): void {
    this.log.debug("self-election disabled — staying 'joining' until a peer's leader promotes this node");
  }

  /**
   * Self-elect only if seed contact has produced nothing by the deadline.
   *
   * The timer is not cancelled when self reaches `up` by other means — the
   * guard in {@link selfElect} makes a late firing a no-op, and that is the
   * same treatment {@link weaklyUpTimer} gets for the same reason.
   */
  private onDeferredSelfElection(afterMs: number): void {
    this.log.debug(
      `self-election deferred: this node forms a new cluster only if no peer has ` + `promoted it within ${afterMs} ms`,
    );
    this.selfElectionTimer = this.system.scheduler.scheduleOnceFunction(afterMs, () => {
      this.selfElectionTimer = null;
      // Info: the node waited for a cluster, none answered, and it is now
      // creating one.  When that turns out to have been wrong it is the first
      // line worth finding in two nodes' logs side by side.
      this.selfElect(`no peer promoted this node within ${afterMs} ms`, 'info');
    });
  }

  /**
   * Move self from `joining` / `weakly-up` straight to `up`, forming a new
   * cluster of one that every later joiner attaches to.
   *
   * A no-op once self has left `joining` / `weakly-up` by any other route,
   * which is what makes a late-firing deferred timer harmless.
   */
  private selfElect(reason: string, level: 'debug' | 'info'): void {
    if (!this.started) return;
    const me = this.members.get(this.selfAddress.toString());
    if (!me) return;
    if (me.status !== 'joining' && me.status !== 'weakly-up') return;
    // Held, not dropped: the founder is the one node whose promotion nothing
    // else can retry, because `leader()` has no fallback to a non-`up` member
    // — no `up` member means no leader means no promotion, and the count
    // would never rise again.  {@link leaderActionsTick} replays this.
    if (!this.upThresholdSatisfied()) return this.holdSelfElection(reason, level);
    this.heldSelfElection = null;
    const message = `self-electing as first cluster member — ${reason}`;
    if (level === 'info') this.log.info(message);
    else this.log.debug(message);
    this._selfElected = true;
    this.updateMember(me.withStatus('up'));
  }

  /**
   * Park a self-election the membership gate is not letting through, and say
   * so once (#837).
   *
   * Info, and exactly one line per incarnation: a founder that never forms its
   * cluster is the single hardest startup failure to diagnose from the
   * outside, and a node with an empty seed list runs no seed-retry loop — so
   * {@link reportColdStartStall}, which is the other half of this diagnosis,
   * never fires for it.  Repeating it per gossip tick would bury it.
   *
   * The *first* request is the one kept.  A later one differs only in wording
   * (a deferred timer firing after `'immediate'` already asked), and the
   * decision that actually stands is the one the configuration made first.
   */
  private holdSelfElection(reason: string, level: 'debug' | 'info'): void {
    if (this.heldSelfElection !== null) return;
    this.heldSelfElection = { reason, level };
    this.log.info(
      `holding self-election — ${reason}, but ${ConfigKeys.cluster.minimumMembersBeforeUp} is not `
        + `met yet (${this.upThresholdShortfall()}). No node moves to "up" until it is.`,
    );
  }

  /** Members that count toward the Up threshold — see {@link UP_THRESHOLD_STATUSES}. */
  private membersCountingTowardUpThreshold(): Member[] {
    return Array.from(this.members.values()).filter((member) => UP_THRESHOLD_STATUSES.has(member.status));
  }

  /**
   * Whether enough members are present for anything to be promoted to `up`
   * (#837) — the global count and every configured per-role count, as an AND.
   *
   * Evaluated per promotion decision and never in reverse: there is no
   * `up → joining` transition, so a cluster that later drops below the
   * threshold keeps the members it already promoted and holds only new ones.
   */
  private upThresholdSatisfied(): boolean {
    const present = this.membersCountingTowardUpThreshold();
    if (present.length < this.minimumMembersBeforeUp) return false;
    for (const [role, minimum] of Object.entries(this.minimumMembersBeforeUpPerRole)) {
      if (present.filter((member) => member.hasRole(role)).length < minimum) return false;
    }
    return true;
  }

  /**
   * Which half of the threshold is short, in the words an operator can act on.
   *
   * Both halves are reported when both are short: a deployment that fixed the
   * global count and left a role threshold unmet would otherwise be told the
   * same sentence twice with nothing having changed.
   */
  private upThresholdShortfall(): string {
    const present = this.membersCountingTowardUpThreshold();
    const parts: string[] = [];
    if (present.length < this.minimumMembersBeforeUp) {
      parts.push(`${present.length} of ${this.minimumMembersBeforeUp} member(s) present`);
    }
    for (const [role, minimum] of Object.entries(this.minimumMembersBeforeUpPerRole)) {
      const withRole = present.filter((member) => member.hasRole(role)).length;
      if (withRole < minimum) {
        parts.push(`${withRole} of ${minimum} member(s) with role "${role}"`);
      }
    }
    return parts.join('; ');
  }

  /**
   * Re-run the two `up` transitions the membership gate may be holding (#837).
   *
   * A tick and not an `if`, because gating the two promotion sites alone
   * deadlocks: `leader()` is the first of {@link upMembers} with no fallback
   * to a non-`up` member, and the only route to a first `up` member is
   * {@link selfElect}, which fires once during `start()`.  Refuse it there and
   * no leader ever exists, so nothing promotes anyone, so the count never
   * rises — permanent, and silent.
   *
   * Called from {@link gossipTick} (armed unconditionally, so it covers a map
   * that grew by any route) and from the tail of {@link onGossip} (so the
   * frame that takes the cluster over the threshold acts on it immediately
   * rather than up to a gossip interval later).  Deliberately **not** called
   * from `updateMember`, which is what both of these end up in.
   */
  private leaderActionsTick(): void {
    if (!this.started) return;
    this.runHeldSelfElection();
    this.promoteJoiningMembers();
  }

  /** Replay a self-election the threshold was holding, once it is met. */
  private runHeldSelfElection(): void {
    const held = this.heldSelfElection;
    if (held === null) return;
    if (!this.upThresholdSatisfied()) return;
    this.heldSelfElection = null;
    this.selfElect(held.reason, held.level);
  }

  /**
   * The leader's own decision: move every `joining` / `weakly-up` member to
   * `up`.
   *
   * The threshold binds the *deciding* node only.  The accept side
   * ({@link maySpeakFor} / `isOwnPromotion`) is deliberately untouched — a
   * node whose local view lags the leader's would otherwise refuse a
   * legitimate `up` claim about itself and stay `joining` for good.
   *
   * Every member this promotes is told at once (#1747).  The promotion is a
   * fact about *its* record, and until it reads that record back it is still
   * `joining` to itself — which is what `awaitReady`, and so
   * `Cluster.bootstrap`'s default 5 s wait, are waiting on.  Left to
   * `gossipTick`, it would hear only when some informed node happened to pick
   * it as the one random target of a round: a 1/(N−1) chance per node per
   * tick, so the wait grew with the cluster, and eight joiners starting
   * together against twelve nodes were rejected six times in eight, every one
   * of them already `up` everywhere else.  One frame per promoted member, sent
   * once at the promotion, makes the wait a single hop.
   *
   * And every other member is told too when the promotion moves the leader
   * (#1880): a member promoted at an address lower than this node's, such as
   * a restarted seed coming back.  A leader change starts hand-overs, and they
   * bound their waits by a few gossip rounds, the shard coordinator's
   * registration barrier (#1272) among them.  Left to the lottery, a member
   * could miss the change for nine rounds running.  It went on registering
   * with the old leader, whose coordinator drops a `Register` it no longer
   * leads for, and the new leader placed that member's shards elsewhere while
   * it still ran them.  A promotion that leaves the leader where it was
   * changes nothing anybody waits on, so it still tells the promoted alone.
   */
  private promoteJoiningMembers(): void {
    if (!this.isLeader()) return;
    if (!this.upThresholdSatisfied()) return;
    const promoted: NodeAddress[] = [];
    for (const member of this.members.values()) {
      if (member.status === 'joining' || member.status === 'weakly-up') {
        this.log.debug(`leader-promote: ${member.address} ${member.status}→up`);
        this.updateMember(member.withStatus('up'));
        if (!member.address.equals(this.selfAddress)) promoted.push(member.address);
      }
    }
    if (promoted.length === 0) return;
    if (this.isLeader()) {
      this.tellOfPromotion(promoted);
      return;
    }
    const everyone = this.reachableMembers()
      .map((member) => member.address)
      .filter((address) => !address.equals(this.selfAddress));
    this.tellOfPromotion(everyone);
  }

  /**
   * Push this node's view to the members a promotion concerns — see
   * {@link promoteJoiningMembers}.  One frame for all of them, as the seed
   * round sends one: each receiver keeps its own high-water mark for this
   * node, so a shared sequence is delivered once per peer.
   */
  private tellOfPromotion(recipients: readonly NodeAddress[]): void {
    const gossip: GossipMessage = {
      kind: 'gossip',
      from: this.selfAddress.toJSON(),
      sequence: this.nextGossipSequence(),
      members: Array.from(this.members.values()).map((member) => this.memberDataForGossip(member)),
    };
    for (const address of recipients) this.transport.send(address, gossip);
  }

  /**
   * Say why this node is still `joining` or `weakly-up`, once, when nothing is
   * going to change that (#1351).
   *
   * The verdict is {@link nothingCanPromoteThisNode} — the same predicate the
   * join give-up evaluates at its deadline (#1500), so the line an operator
   * reads and the action the node takes are one verdict at two moments, and
   * can never disagree about the same member map.  When it does not hold, the
   * one other state worth a line is a membership threshold holding peers that
   * are present, which {@link reportUpThresholdWait} names instead.
   *
   * Held back {@link COLD_START_STALL_AFTER_SEED_ROUNDS} rounds because the
   * same condition is true, and harmless, for the first seconds of an ordinary
   * simultaneous start, while the peer that will form the cluster is still
   * coming up.  That hold-off is this report's alone: the give-up has a
   * deadline of its own and needs none.
   *
   * Reported once. The condition holds on every round from here on, and this
   * is a verdict on the configuration rather than an event — repeating it per
   * round would bury the one line that matters, which is the noise this whole
   * area was cleaned of in #1352.
   *
   * **`weakly-up` gets the same verdict** (#1493). That status is this node's
   * own timer moving it on, not anyone admitting it, so it changes nothing
   * above: a leader still has to promote the node, and there still is none.
   * The loop that calls this runs until self is `up`, so a node promoted by
   * `weaklyUpAfterMs` arrives here like any other. It used to cancel on any
   * status but `joining`, which silenced this for every `weaklyUpAfterMs`
   * shorter than three retry intervals. `status` is the one that loop just
   * found, so the line names the state the node is actually in.
   */
  private reportColdStartStall(status: 'joining' | 'weakly-up'): void {
    if (this.seedRounds < COLD_START_STALL_AFTER_SEED_ROUNDS) return;
    if (this.nothingCanPromoteThisNode()) return this.reportStallVerdict(status);
    // Something can still promote this node.  A leader or a pending election
    // of its own needs no line; a closed membership gate with peers present
    // does, because the cluster is short of members rather than finished, and
    // the fix is a node rather than a config change (#837).  Its own flag, so
    // a gate that later opens onto a genuine stall still gets the verdict.
    if (this.upMembers().length === 0 && !this.upThresholdSatisfied()) this.reportUpThresholdWait(status);
  }

  /** The stall line itself — once per incarnation, see {@link reportColdStartStall}. */
  private reportStallVerdict(status: 'joining' | 'weakly-up'): void {
    if (this.coldStartStallReported) return;
    this.coldStartStallReported = true;
    this.log.warn(
      `still "${status}" after ${this.seedRounds} seed-contact round(s), and nothing can promote `
        + `this node: no member is "up", so there is no leader, and only a leader moves a node `
        + `from "${status}" to "up" — ${this.coldStartStallRemedy(this.livePeerCount())}`,
    );
  }

  /**
   * Whether nothing can promote this node to `up` any more — the one verdict
   * behind both the cold-start stall warning and the join give-up (#1351,
   * #1500).
   *
   * The verdict is a reading of this node's member map at the moment it is
   * asked, and so of the failure detector's verdicts at that moment — not a
   * prediction.  Moving a node to `up` — out of `joining` or out of
   * `weakly-up` alike — is the leader's decision, `leader()` is the first of
   * {@link upMembers}, and the only way a node reaches `up` without one is
   * self-election.  So the node can still be promoted while:
   *
   * - **a member is `up`** — a leader exists, and promotion is its job;
   * - **a self-election of its own is pending** — `selfElectionTimer` is what
   *   tells the policies apart.  `'never'` arms no timer at all, and
   *   `'immediate'` arms none either: its one chance has passed, since it
   *   self-elects only on an *empty* seed list.  A deferred policy is the one
   *   that holds a timer and resolves this without help;
   * - **peers are present and only {@link minimumMembersBeforeUp} holds
   *   them** — a closed gate holds every promotion including this node's own
   *   self-election, so the cluster is short of members, not finished (#837).
   *
   * The third is asked only while some live peer has answered.  With nobody
   * answering at all there is nothing for missing members to join, and the
   * threshold wait used to pre-empt this verdict there: a node whose seeds
   * were simply wrong was told to wait for members, and a give-up keyed on
   * the verdict would never have fired for it (#1500).  A `removed` tombstone
   * and a `down` record are not live peers — neither can promote this node or
   * count toward the threshold — and neither is a peer parked past
   * `down-after` under `auto-down = off`, for the same reason (#1426); see
   * {@link livePeerCount}.
   *
   * Otherwise no leader exists to promote the node, and none can come into
   * being through it.  The cluster is not slow, it is finished.
   *
   * **What the reading depends on.**  Reachability moves the answer both ways
   * before `down-after`.  A leader that is `unreachable` at the moment of
   * asking is not among {@link upMembers}, so a node whose only `up` peer is
   * briefly silent reads as unpromotable — and gives up, if its deadline falls
   * in that window — although one heartbeat would have made the leader `up`
   * again.  The same `unreachable` record counts as a live peer while not
   * toward the threshold, so under a threshold it reads as "wait for the
   * missing members" instead.  Past `down-after` the reading settles: the
   * shipped auto-down removes the peer, and the opt-out parks it, which this
   * verdict treats as gone.
   */
  private nothingCanPromoteThisNode(): boolean {
    if (this.upMembers().length > 0) return false;
    if (this.selfElectionTimer !== null) return false;
    if (this.livePeerCount() === 0) return true;
    return this.upThresholdSatisfied();
  }

  /**
   * Members other than this node that are still alive — what it has actually
   * heard from, which is the half of the stall diagnosis it cannot state from
   * configuration.  A `removed` tombstone and a `down` record do not count:
   * the first is a peer that is gone, the second one on its way there.
   *
   * Nor does a peer parked past `down-after` under `auto-down = off`
   * ({@link parkedWithoutResolver}, #1426).  Its record stays `unreachable` for
   * good, which the membership threshold does not count as present, so
   * counting it here made {@link nothingCanPromoteThisNode} ask the threshold
   * for as long as the dead peer was parked — "the missing members may still
   * join" — and a node whose only answering peer had died never gave up.  A
   * peer that is `unreachable` short of `down-after` still counts, unchanged:
   * one heartbeat makes it `up` again.
   */
  private livePeerCount(): number {
    let count = 0;
    for (const member of this.members.values()) {
      if (member.address.equals(this.selfAddress)) continue;
      if (member.status === 'removed' || member.status === 'down') continue;
      if (this.parkedWithoutResolver.has(member.address.toString())) continue;
      count += 1;
    }
    return count;
  }

  /** Arm the join deadline, when one is configured (#1500) — see {@link onJoinDeadline}. */
  private armJoinGiveUp(): void {
    if (this.shutdownAfterUnsuccessfulJoinMs <= 0) return;
    this.joinGiveUpTimer = this.system.scheduler.scheduleOnceFunction(this.shutdownAfterUnsuccessfulJoinMs, () =>
      this.onJoinDeadline(),
    );
  }

  /**
   * The join deadline has passed, or one of its re-checks has come due
   * (#1500).
   *
   * The deadline is when the node decides, never what decides: it gives up
   * only while {@link nothingCanPromoteThisNode} holds — the verdict the stall
   * warning states, so the line and the action cannot disagree.  The stall
   * report itself would be the wrong trigger: for a `'never'` node of a
   * stable-observation bootstrap it fires after three seed rounds, which at the
   * defaults is before the elected founder's grace runs out — on a cluster
   * about to form.  While something can still promote the node — a leader, an
   * election of its own still pending, peers that only the membership
   * threshold holds — it asks again one seed round later, and goes on asking
   * until the node is `up` or the answer changes.  A node no longer joining
   * has nothing to give up, and the timer simply ends.
   */
  private onJoinDeadline(): void {
    this.joinGiveUpTimer = null;
    if (!this.started) return;
    const self = this.members.get(this.selfAddress.toString());
    if (!self || (self.status !== 'joining' && self.status !== 'weakly-up')) return;
    if (this.nothingCanPromoteThisNode()) return this.giveUpJoin(self.status);
    this.joinGiveUpTimer = this.system.scheduler.scheduleOnceFunction(this.seedRetryIntervalMs, () => this.onJoinDeadline());
  }

  /**
   * Stop being a node that can never join (#1500): say so, tell the readiness
   * waits, leave, and run the coordinated-shutdown pipeline with
   * `ClusterJoinUnsuccessfulReason`.
   *
   * Leave first, for the reason {@link leaveAfterDowningSelf} does: the
   * synchronous departure of {@link leaveAtOnce} ends the seed loop and every
   * other timer, and drops the pipeline's `cluster-leave` task so the run
   * cannot leave a second time.  It is also what keeps the give-up whole where
   * `coordinated-shutdown.auto-register-tasks` is off: that pipeline has no
   * `cluster-leave` task at all, and without the call here the node would go
   * on dialling its seeds beside a run that terminates everything else.
   * `run()` is idempotent, so a run already under way is joined rather than
   * doubled, and `terminate-actor-system` and `exit-process` still decide what
   * it ends in.
   */
  private giveUpJoin(status: 'joining' | 'weakly-up'): void {
    // At warn, like the stall line it builds on: an operator who finds this
    // node gone has to be able to find the line that says why it went.
    this.log.warn(
      `giving up the join: ${ConfigKeys.cluster.shutdownAfterUnsuccessfulJoin} = `
        + `${this.shutdownAfterUnsuccessfulJoinMs} ms has passed with this node still "${status}", and `
        + 'nothing can promote it — no member is "up", so there is no leader, and no self-election of '
        + `its own is pending — ${this.coldStartStallRemedy(this.livePeerCount())}. Leaving the cluster `
        + 'and running the coordinated-shutdown pipeline with ClusterJoinUnsuccessfulReason.',
    );
    // Before the leave, so the notice carries the status the node gave up in
    // rather than the `leaving` it is about to be.  A readiness wait settling
    // here rejects a microtask later, by when the run below has started, so
    // a caller that runs the pipeline in response joins this run.
    this.announceJoinGivenUp({ deadlineMs: this.shutdownAfterUnsuccessfulJoinMs, selfStatus: status });
    void this.leaveAtOnce().catch((e) => this.log.warn('leaving after the join was given up failed', e));
    void this.system
      .extension(CoordinatedShutdownId)
      .run(ClusterJoinUnsuccessfulReason.instance)
      .catch((e: unknown) =>
        this.log.error('the coordinated-shutdown pipeline this node started after giving up its join halted', e),
      );
  }

  /** Tell every {@link _onJoinGivenUp} listener, once, and keep the notice for late ones. */
  private announceJoinGivenUp(notice: JoinGiveUpNotice): void {
    this.joinGivenUp = notice;
    const listeners = [...this.joinGiveUpListeners];
    this.joinGiveUpListeners.clear();
    for (const listener of listeners) {
      // One listener's failure must not keep the node from leaving.
      try {
        listener(notice);
      } catch (e) {
        this.log.warn('a join give-up listener threw', e);
      }
    }
  }

  /**
   * Say that the cluster is waiting for members rather than stuck (#837).
   *
   * Held to the same round threshold as {@link reportColdStartStall} and
   * reported once, for the same reasons: the condition is ordinary for the
   * first seconds of a simultaneous start, and repeating it per round would
   * bury the line that matters.
   *
   * A warning rather than an info, because by this point it has been true for
   * {@link COLD_START_STALL_AFTER_SEED_ROUNDS} seed rounds — which is either a
   * deployment still rolling out, or a threshold set above the number of nodes
   * the deployment actually has, and the second is a misconfiguration that
   * presents as a cluster that never comes up.  Nothing here can tell them
   * apart, so the line names the count and lets the operator.
   *
   * Reached from `weakly-up` too, and names it (#1493). Such a node already
   * counts toward the threshold it is waiting on, so the shortfall it reports
   * includes itself.
   */
  private reportUpThresholdWait(status: 'joining' | 'weakly-up'): void {
    if (this.upThresholdWaitReported) return;
    this.upThresholdWaitReported = true;
    this.log.warn(
      `still "${status}" after ${this.seedRounds} seed-contact round(s): `
        + `${ConfigKeys.cluster.minimumMembersBeforeUp} holds every promotion to "up" until enough `
        + `members are present, and ${this.upThresholdShortfall()}. This clears itself as soon as `
        + 'the missing member(s) join; if the deployment has no more nodes to give, the threshold '
        + 'is set above its size.',
    );
  }

  /**
   * The half of the stall report that depends on what this node can see.
   *
   * Split by peer count first, because it separates two failures that look
   * identical in the member map but have nothing else in common: seeds nobody
   * is answering on, and seeds answering perfectly while every node waits for
   * a leader none of them will elect.
   */
  private coldStartStallRemedy(peers: number): string {
    if (peers === 0) {
      if (this.seedAddrs.length === 0) return this.noSeedRemedy();
      // Records with no live peer behind them — a tombstone, a `down` record —
      // mean something did answer and has gone again, and "nobody answered"
      // would send the operator to check an address that demonstrably worked.
      const opening =
        this.members.size > 1
          ? 'no live peer is left: every peer that answered has left since, or was downed'
          : 'no seed has answered at all';
      return (
        `${opening}. Seeds: `
        + `[${this.seedAddrs.map((a) => a.toString()).join(', ')}]. Check that these are the `
        + 'addresses those nodes advertise (not their bind addresses), that their processes are '
        + 'running, and that the port is reachable from here'
      );
    }
    return (
      match(this.selfElection)
        .with(
          'immediate',
          () =>
            `${peers} peer(s) are known and every one of them is stuck the same way. Each node was `
            + "started with a non-empty seed list and selfElection: 'immediate', which self-elects "
            + 'only on an *empty* one — so no node will ever form the cluster. Give exactly one node '
            + 'seeds: [], or pass stableObservation: true to Cluster.bootstrap, which elects an '
            + 'initial seed and derives the selfElection pairing itself',
        )
        .with(
          'never',
          () =>
            `${peers} peer(s) are known but none is "up". This node has selfElection: 'never', so it `
            + 'waits to be promoted — the node elected to form the cluster has not reached "up"',
        )
        // Unreachable in practice, and kept for exhaustiveness rather than for
        // the message: a deferred election that has already fired left this node
        // `up`, which cancels the loop that calls this.
        .with(
          P.number,
          (afterMs) =>
            `${peers} peer(s) are known but none is "up", and this node's ${afterMs} ms `
            + 'self-election grace elapsed without forming one',
        )
        .exhaustive()
    );
  }

  /**
   * The remedy for a node that has nobody to ask (#1500): an empty seed list,
   * or one naming only this node, which `_start` drops.
   *
   * The unanswered-seeds remedy is wrong here word for word — nobody was
   * asked, and its checklist points at addresses that do not exist.  Only the
   * give-up reaches this: the stall report runs from the seed loop, which such
   * a list never starts.  What is true instead depends on the policy.
   * `'never'` may not found a cluster and has nobody to join.  Any other policy
   * founds one — `'immediate'` at once on an empty list, a deferred election
   * once it fires — and since the give-up's verdict holds, with nothing up and
   * no election pending, the membership threshold is what holds that
   * self-election.
   */
  private noSeedRemedy(): string {
    const opening = 'this node has no seed to contact — its seed list is empty, or names only itself';
    if (this.selfElection === 'never') {
      return (
        `${opening} — and selfElection: 'never' keeps it from forming a cluster of its own, so only a `
        + 'peer that lists it as a seed can bring it in, and none has. Give it the seeds of the cluster it '
        + "belongs to, or let it found one with a selfElection other than 'never'"
      );
    }
    return (
      `${opening}, so it founded the cluster itself — and ${ConfigKeys.cluster.minimumMembersBeforeUp} `
      + `has held that self-election since, until enough members are present (${this.upThresholdShortfall()}); `
      + 'no member has joined it. Give the other nodes this address as a seed, or lower the threshold'
    );
  }

  private handleWire(from: NodeAddress, message: WireMessage): void {
    // Liveness, once per frame and before any handler can refuse it: bytes did
    // arrive on this connection, so its peer is demonstrably alive.  Never a
    // sample — the heartbeat handler adds that, and only for a heartbeat frame.
    // Only for a peer this node watches, though: see `watchesLivenessOf`.
    if (this.watchesLivenessOf(from)) this.failureDetector.heardFrom(from);

    match(message)
      .with({ kind: 'heartbeat' }, (m) => this.onHeartbeat(from, m))
      .with({ kind: 'heartbeat-ack' }, () => this.onHeartbeatAcknowledgment())
      .with({ kind: 'membership-refused' }, (m) => this.onMembershipRefused(from, m))
      .with({ kind: 'gossip' }, (m) => this.onGossip(from, m))
      .with({ kind: 'envelope' }, (m) => this.onEnvelope(from, m))
      .with({ kind: 'leave' }, (m) => this.onLeave(from, m))
      .with({ kind: 'watch' }, (m) => this.onWatch(from, m))
      .with({ kind: 'unwatch' }, (m) => this.onUnwatch(from, m))
      .with({ kind: 'watch-terminated' }, (m) => this.onWatchTerminated(from, m))
      .otherwise((m) => this.onUnhandledWire(m, from));
  }

  /**
   * Whether a frame from `peer` may touch the failure detector at all (#1103).
   *
   * The detector creates an entry for every address it is told about.  The
   * connection identity is chosen by the peer — without mTLS it is whatever its
   * `hello` said — so crediting every frame let one connection per claimed
   * address grow the detector without bound, past the `maxMembers` cap the
   * member map holds: 500 frames under distinct names left 502 entries beside
   * 3 members.  The φ-accrual detector also allocates a `maxSampleSize`
   * interval window per entry.
   *
   * The detector is only ever asked about a member (`failureDetectionTick`
   * walks the member map), so an entry for anyone else is state nothing reads.
   * Two kinds of peer are watched:
   *
   * - **A member that is not a tombstone.**  Admission registers it, which
   *   starts its silence clock, so a joiner's first frame is still enough: the
   *   frame admits it and the registration takes the instant the `heardFrom`
   *   used to.  Down and unreachable members stay in — their frames are how a
   *   parked or unreachable peer is seen again.  A tombstone is not watched:
   *   nothing decides about it, {@link setMember} forgets its entry as it is
   *   stored, and its frames do not create a new one.  A revival is admitted
   *   afresh and registered at that instant.
   * - **A configured seed that is not a tombstone.**  The seed loop registers
   *   each one before it has answered, and that entry's silence clock runs
   *   from the first dial.  A seed that answers late is admitted on that
   *   answer, and the registration is a no-op by then — so without the seed's
   *   own frames counting first, it would be judged on the silence since this
   *   node started and read `unreachable` the moment it became a member.  The
   *   seed list is fixed at start, so it bounds itself.  A seed held as a
   *   tombstone is a member like any other: its revival registers it.
   *
   * Everything else is still dispatched; it only no longer creates detector
   * state.  Together with the forgetting in {@link setMember} and
   * {@link deleteMember}, the detector holds an entry for every live member
   * other than this node, and otherwise only for a seed that is not a
   * tombstone — so its size is bounded by `maxMembers` plus the seed list.
   */
  private watchesLivenessOf(peer: NodeAddress): boolean {
    const member = this.members.get(peer.toString());
    if (member !== undefined) return member.status !== 'removed';
    return this.seedAddrs.some((seed) => seed.equals(peer));
  }

  private onWatch(from: NodeAddress, message: WatchMessage): void {
    this._remoteWatcher.onWatch(from, message);
  }

  private onUnwatch(from: NodeAddress, message: UnwatchMessage): void {
    this._remoteWatcher.onUnwatch(from, message);
  }

  private onWatchTerminated(from: NodeAddress, message: WatchTerminatedMessage): void {
    this._remoteWatcher.onWatchTerminated(from, message);
  }

  /**
   * Liveness only, and `handleWire` has credited it.  An acknowledgment answers
   * *this* node's heartbeat, so it arrives on this node's cadence rather than
   * the peer's: sampled beside the peer's own heartbeats it would interleave
   * two schedules, and the φ-accrual detector's crossings would wander with
   * the phase between them (#1451).
   */
  private onHeartbeatAcknowledgment(): void {
    /* nothing to sample */
  }

  /**
   * A frame whose `kind` is not one of the core ones — every extension's is.
   * `receptionist-gossip`, `pubsub-gossip`, `cluster-client-envelope` and
   * DistributedData's kinds all arrive here and are dispatched from
   * `wireHandlers`; falling through silently when nothing is registered is
   * deliberate, because an extension a node has not started is exactly the case.
   *
   * The comment here used to name `'shard-map'` as registry-handled. Nothing
   * ever registered it — sharding fans its allocation map out as a
   * `sharding.ShardMapUpdate` inside an envelope, not as a wire kind of its own
   * — so the frame was validated, arrived here, matched nothing and was dropped.
   * The type went with the comment (#681).
   *
   * What is *not* deliberate is the silence when nothing is registered, which
   * is the protocol-drift case: a peer speaking a kind this build has never
   * heard of looks exactly like a healthy cluster with nothing to say. Since
   * #1178 that tail is reported — see {@link onUnclaimedWire}.
   */
  private onUnhandledWire(message: WireMessage, from: NodeAddress): void {
    const custom = this.wireHandlers.get(message.kind);
    if (custom) {
      custom(message, from);
      return;
    }
    this.onUnclaimedWire(message.kind, from);
  }

  /**
   * A frame kind no handler claimed: count it, and name it once.
   *
   * `Cluster` is a plain class rather than an `Actor`, so `this.unhandled` is
   * not available here — and there would be no recipient to name if it were,
   * since `DeadLetter.recipient` is non-nullable and a frame nobody claimed
   * has no addressee. `countUnhandled` is therefore the half that applies:
   * `actor_unhandled_total{class:'Cluster'}` rises with the frames, no dead
   * letter is produced, and widening `DeadLetter` to fit — which would ripple
   * into `DeadLetterEntry.recipientPath`, the queue's filters and `replay` —
   * is not on the table.
   *
   * **The log line is once per kind, capped**; the counter is every frame.
   * Two things land here and only the log can tell them apart cheaply: an
   * extension a peer started and this node did not (a receptionist gossips to
   * every up member, whether or not that member runs a receptionist), and a
   * kind that does not exist in this build at all. Naming the kind and the
   * peer once is what distinguishes them; repeating it per frame is a log
   * storm, and remembering unboundedly many peer-supplied kinds is a leak —
   * hence {@link MAX_REPORTED_UNCLAIMED_WIRE_KINDS}.
   *
   * The kind is escaped and clipped *before* it is remembered rather than
   * only before it is printed: `isWireFrame` enforces only that it is a
   * string, so the raw value is arbitrary sender-controlled text, and what
   * this node keeps for the length of its life should be the bounded form.
   */
  private onUnclaimedWire(kind: string, from: NodeAddress): void {
    countUnhandled(this.system, 'Cluster');
    if (this.reportedUnclaimedWireKinds.size >= MAX_REPORTED_UNCLAIMED_WIRE_KINDS) return;
    const named = sanitizeWireKindForLog(kind);
    if (this.reportedUnclaimedWireKinds.has(named)) return;
    this.reportedUnclaimedWireKinds.add(named);
    const capped =
      this.reportedUnclaimedWireKinds.size >= MAX_REPORTED_UNCLAIMED_WIRE_KINDS
        ? ` — that is ${MAX_REPORTED_UNCLAIMED_WIRE_KINDS} distinct unclaimed kinds, ` + 'further ones are counted but not named'
        : '';
    this.log.warn(
      `no handler for wire frame '${named}' from ${from.toString()}; dropping it — `
        + 'either an extension this node did not start, or a peer speaking a '
        + `protocol this build does not know${capped}`,
    );
  }

  /**
   * A heartbeat's `seq` and `ts` arrive off the wire, and `seq` is echoed
   * straight back in the acknowledgment.  Our own sender only ever emits an
   * incrementing counter and `Date.now()`, so an implausible value means a
   * corrupted or forged frame — dropped rather than normalised, matching how
   * `mergeMember` treats an implausible gossip version.
   *
   * Dropping is safe: `handleWire` has already credited the socket-level
   * address with liveness by the time this runs, so refusing the frame cannot
   * make a live peer look unreachable — it only withholds the inter-arrival
   * sample, which a frame this implausible has no business contributing.
   *
   * Nothing consumes these fields yet — `onHeartbeatAcknowledgment` is a no-op
   * and `ts` is unread — so this is a boundary guard rather than a fix for a
   * live exploit.  It is here so the property still holds if RTT or clock-skew
   * tracking is added later, instead of a `NaN` quietly reaching that code.
   */
  private isPlausibleHeartbeat(from: NodeAddress, message: HeartbeatMessage): boolean {
    const sequenceOk = Number.isSafeInteger(message.seq) && message.seq >= 0;
    const timestampOk = Number.isFinite(message.ts) && message.ts <= Date.now() + MAX_WALL_CLOCK_SKEW_MS;
    if (sequenceOk && timestampOk) return true;
    this.log.warn(
      `heartbeat: rejecting implausible frame from ${from} `
        + `(seq=${message.seq}, ts=${message.ts}) — possible corruption or forgery`,
    );
    return false;
  }

  /**
   * The liveness signal is *"traffic arrived on this connection"*, so it is the
   * connection's peer that is demonstrably alive — not whoever `message.from`
   * names.  Reading the payload field instead had two consequences (#572):
   * a peer could keep a node it had never contacted looking healthy forever,
   * which blocks the failure detector and with it singleton and shard
   * failover; and the acknowledgment was *sent* to that address, so a frame
   * naming an attacker-chosen `host:port` made the receiver dial it.
   *
   * `handleWire` has already credited the liveness of a watched peer, and
   * this applies the same rule (`watchesLivenessOf`); what this adds is the one
   * thing only a heartbeat frame may: an inter-arrival sample for the φ-accrual
   * detector, whose model is the peer's heartbeat schedule (#1451).
   */
  private onHeartbeat(from: NodeAddress, message: HeartbeatMessage): void {
    if (!this.isPlausibleHeartbeat(from, message)) return;
    const peer = from;
    const existing = this.members.get(peer.toString());
    if (existing !== undefined && this.holdsRemovedRunOf(existing, peer, message)) {
      this.refuseMembership(existing, peer);
      return;
    }
    if (this.watchesLivenessOf(peer)) this.failureDetector.heartbeat(peer);
    // The peer's detector does not need the reply — our own heartbeats feed
    // it, and an acknowledgment is liveness only there — but it keeps the
    // round trip observable from the side that started it.
    this.transport.send(peer, { kind: 'heartbeat-ack', from: this.selfAddress.toJSON(), seq: message.seq });

    // If the peer was unreachable and we see traffic again, flip it back —
    // unless it has told this node it no longer has it (#940), or the mark is
    // another node's that this node may not clear yet (#1828).
    if (
      existing
      && existing.status === 'unreachable'
      && !this.refusedBy.has(peer.toString())
      && this.clearsUnreachableMark(existing)
    ) {
      this.updateMember(existing.withStatus('up'));
      // `updateMember` has announced `MemberUp`, and a listener may have acted
      // on it — downed the peer, say.  A member that is no longer `up` is not
      // announced reachable: after its `MemberRemoved` that would be a status
      // event about a member that is gone, the shape #1428 removed for
      // `MemberUnreachable`.  Recovery is the way every parked peer comes back
      // — held for a provider, or parked under `auto-down = off` (#1426).
      const recovered = this.members.get(peer.toString());
      if (recovered?.status === 'up') this.emit(new MemberReachable(recovered));
    }
  }

  /**
   * Whether a heartbeat from `member`, which this node holds `unreachable`,
   * may set it back to `up` here (#1828).
   *
   * At once when this node's own detector made the mark: its verdict is the
   * one the heartbeat answers, and that is how a parked peer comes back after
   * a partition heals (#930).  A mark that arrived in a peer's gossip is that
   * peer's observation, and a heartbeat reaching *this* node says nothing about
   * it — under a one-way partition the member is heard here and not there.
   * Clearing it anyway wrote `up` at a higher version, the observer adopted
   * it, re-marked the member on its next detection tick, and the status flapped
   * at heartbeat cadence, a `MemberReachable` / `MemberUnreachable` pair and a
   * leader-change line each time.  So such a mark is cleared here only once it
   * has stood for `stable-after` while the member kept talking to this node:
   * the observer clears its own mark when it hears the member again, and the
   * window is only the way out when the observer cannot — it crashed or was
   * removed with the mark standing.  Under a lasting one-way partition the flap
   * this leaves runs at `stable-after`, not at heartbeat cadence.
   *
   * The wire carries no observer per record, so a mark counts as another
   * node's when it arrived through the merge ({@link unreachableOnPeerWordSince})
   * — and as this node's own from the moment its own detector holds the member
   * unreachable too: {@link trackReachability} drops the peer-word entry then,
   * so the heartbeat that follows the recovery clears it at once (the
   * `=== false` read below only covers a heartbeat arriving mid-silence).
   */
  private clearsUnreachableMark(member: Member): boolean {
    const key = member.address.toString();
    const since = this.unreachableOnPeerWordSince.get(key);
    if (since === undefined || this.reachability.get(key) === false) return true;
    return this.system.clock.now() - since >= this.stableAfterMs;
  }

  /** Note a mark that arrived through the merge as another node's (#1828). */
  private noteUnreachableOnPeerWord(previous: MemberStatus | undefined, stored: Member): void {
    if (stored.status !== 'unreachable' || previous === 'unreachable') return;
    this.unreachableOnPeerWordSince.set(stored.address.toString(), this.system.clock.now());
  }

  /**
   * Whether `stored` is this node's tombstone for the very run that sent this
   * heartbeat over `peer`'s connection (#940).
   *
   * Both incarnations have to be known and equal.  A different one is a restart
   * at the address, which the gossip merge admits as a new member
   * ({@link isRestartOf}), so refusing it would turn a routine restart into a
   * self-down.  A missing one is a peer that predates the field, or a tombstone
   * learned from one, and the refusal could only name a run it cannot pin —
   * such a peer is acknowledged as before.
   *
   * The run is read from the heartbeat's own `from` when that names the
   * connection's address, and from the connection otherwise.  A transport the
   * cluster builds announces the incarnation in its handshake, but an injected
   * one — a TLS `TcpTransport`, an in-memory one — was constructed before the
   * incarnation was minted and keys its peers without it, and a refusal that
   * depended on the connection alone would never be sent there.  Trusting the
   * payload here costs nothing: the answer goes down the connection the
   * heartbeat came in on, so a peer that names another run only refuses
   * itself.
   */
  private holdsRemovedRunOf(stored: Member, peer: NodeAddress, message: HeartbeatMessage): boolean {
    if (stored.status !== 'removed') return false;
    const removedRun = stored.address.incarnation;
    if (removedRun === undefined) return false;
    const claimed = NodeAddress.fromJSON(message.from);
    const senderRun = claimed.toString() === peer.toString() ? claimed.incarnation : peer.incarnation;
    return senderRun === removedRun;
  }

  /**
   * Answer a heartbeat from a member this node removed with a refusal instead
   * of an acknowledgment (#940).
   *
   * The acknowledgment was what kept a removed node running.  It is credited as
   * liveness on arrival, so a node the cluster had downed — a process that was
   * paused past the downing window and resumed, a VM that was suspended — went
   * on seeing every peer that had removed it as healthy, never saw a partition
   * for its downing provider to decide on, and kept hosting the shards and the
   * singleton the survivors had already taken over.
   *
   * Sent on the heartbeat's own connection, as the acknowledgment was, and
   * naming the tombstone's address so the receiver can check the run against
   * its own.  What the receiver may do with it is in
   * {@link onMembershipRefused}.
   */
  private refuseMembership(stored: Member, peer: NodeAddress): void {
    const refusal: MembershipRefusedMessage = {
      kind: 'membership-refused',
      from: this.selfAddress.toJSON(),
      subject: stored.address.toJSON(),
    };
    this.transport.send(peer, refusal);
  }

  /**
   * A peer says it holds this run as `removed` (#940).
   *
   * Taken as a fact about the **peer** — it will not have this node back — and
   * never as one about this node's own status, which stays this node's to
   * author ({@link maySpeakFor}).  So the peer is parked at `unreachable`, its
   * heartbeats no longer bring it back ({@link refusedBy}), and the verdict is
   * left to this node's own downing provider, exactly as for a partition: under
   * `KeepMajority`, a node every peer refuses is a minority of one and downs
   * itself once the view has held still for `stable-after`.
   *
   * That is what keeps the frame from being a remote kill switch.  Whoever can
   * forge it for a peer's connection achieves what dropping that peer's traffic
   * already achieves, and nothing a provider would not also decide on a real
   * partition.  A refusal naming another run — a tombstone a peer still holds
   * for this address's previous process — is ignored, as is one from a
   * connection that is not a member this node holds.
   */
  private onMembershipRefused(from: NodeAddress, message: MembershipRefusedMessage): void {
    const ownRun = this.selfAddress.incarnation;
    if (ownRun === undefined || message.subject.incarnation !== ownRun) return;
    if (NodeAddress.fromJSON(message.subject).toString() !== this.selfAddress.toString()) return;
    const key = from.toString();
    const member = this.members.get(key);
    if (member === undefined || member.status === 'removed' || member.address.equals(this.selfAddress)) return;
    if (!this.refusedBy.has(key)) {
      this.refusedBy.add(key);
      this.log.warn(
        `${from} holds this node as removed and no longer accepts it; treating it as unreachable — `
          + (this.downing === null
            ? 'no downing provider is configured, so nothing here will take this node out'
            : "this node's downing provider decides whether it goes"),
      );
    }
    if (member.status === 'up') this.updateMember(member.withStatus('unreachable'));
  }

  /**
   * `from` is the peer the *connection* belongs to; `message.from` is what the
   * payload says about itself.  They are only the same thing when nobody is
   * lying, so the connection identity is what the authority rules are keyed on
   * — see {@link maySpeakFor} (#562).
   */
  private onGossip(from: NodeAddress, message: GossipMessage): void {
    // Before anything the frame could achieve: a replayed frame is a
    // recording, not evidence that anyone is alive.  The connection itself is
    // still credited — `handleWire` credited `from` with liveness on arrival,
    // and bytes did arrive.
    //
    // Nothing here credits the failure detector, for anyone: the connection's
    // peer is `handleWire`'s, and the payload's `from` is a claim.  Crediting
    // the address it names let any peer keep a crashed member looking healthy
    // by naming it once per interval, which suspends its singleton and shard
    // failover (#939); and a gossip frame is no heartbeat, so it has no sample
    // to give either (#1451).
    //
    // The frame budget goes first of all (#1105): it is the guard on the work
    // the rest of this method does, so a frame over it must cost nothing past
    // the lookup.
    if (!this.admitsGossipRate(from, message.members.length)) return;
    if (!this.admitsGossipSequence(from, message.sequence)) {
      this.refusalCounts['replayed-frame'] += message.members.length;
      this.reportRefusals(from, 'replayed-frame', message.members.length);
      return;
    }
    this.log.debug(`gossip from ${from}: ${message.members.length} member(s)`);

    // Snapshot the sender's standing *before* merging: this frame may be the
    // one that introduces the sender, and a claim must not be authorised by a
    // membership the same frame just created.
    const senderStatus = this.members.get(from.toString())?.status;
    if (senderStatus === undefined && this.isFromForeignCluster(from, message)) {
      this.onForeignCluster(from, message);
      return;
    }
    const refusedBefore: GossipRefusalCounts = { ...this.refusalCounts };

    for (const data of message.members) {
      this.mergeMember(from, senderStatus, data);
    }

    // No member is filed from the payload's `from` (#939).  A door here used
    // to add it as `joining` when this node held no record of it — outside
    // `mergeMember`, so with no `maySpeakFor` at all, and keyed on a field the
    // sender writes rather than on the connection it came in on.  One frame
    // naming a low-sorting address made that address a member, the leader
    // promoted it, and `leader()` moved to a node that does not exist; and a
    // member is an address the heartbeat and gossip ticks dial, so it was also
    // a way to make this node connect wherever the frame said (#936).  The
    // door had no legitimate use: every gossip frame carries the sender's own
    // record — `gossipTick` sends the whole map, self included, and a join's
    // first frame is `[me]` — so a sender is introduced by the loop above, as
    // a self-announcement held to the connection's identity.
    this.rememberGossipSequence(from, message.sequence);
    this.withdrawRefusalOnGossip(from, message);

    // One line and one counter increment per frame and reason, not per refused
    // record: an attacker who has just lost the memory growth must not be
    // handed log amplification instead, and the label set stays a closed three
    // values so the series count cannot follow the attacker's record count
    // (#131).
    for (const reason of GOSSIP_REFUSAL_REASONS) {
      this.reportRefusals(from, reason, this.refusalCounts[reason] - refusedBefore[reason]);
    }

    // Leader promotes joining (and weakly-up) members to up — and, when this
    // frame is the one that took the member map over `minimumMembersBeforeUp`,
    // runs the self-election that threshold was holding.  On the founder there
    // is no leader yet, so the second half is the only one that can act (#837).
    this.leaderActionsTick();
  }

  /** The slow re-dial of {@link redialUnmetSeeds}, at ten seed-retry intervals. */
  private armSeedRedial(): void {
    if (this.seedRedialTimer !== null) return;
    const redialMs = this.seedRetryIntervalMs * SEED_REDIAL_AFTER_UP_FACTOR;
    this.seedRedialTimer = this.system.scheduler.scheduleAtFixedRateFunction(redialMs, redialMs, () => this.redialUnmetSeeds());
  }

  /**
   * @internal Give a node that formed through discovery a way to look again
   * (#1853).  `ClusterBootstrap` installs it after the join when no static
   * seeds were given.
   *
   * Discovery ran once, at bootstrap, and what it found became this node's
   * seeds: a snapshot.  A node that has since lost every peer — the others
   * restarted under new addresses, as pods do — re-dialled only those stale
   * seeds and stayed a cluster of one until it was restarted itself.  With
   * this, the redial tick runs a fresh lookup while the node is alone and
   * probes what it finds; see {@link rediscoverWhileAlone}.
   */
  _setRediscovery(lookup: () => Promise<readonly NodeAddress[]>): void {
    this.rediscovery = lookup;
    if (this.started) this.armSeedRedial();
  }

  /**
   * Dial, once more, every seed this node is up without having met (#1176).
   *
   * Seed contact used to stop once this node was up, and gossip and
   * heartbeats only ever go to members already in the map — so two clusters
   * of the same name that formed while a startup partition kept them apart
   * never sent each other a frame again, and the fork lasted until one side
   * restarted.  A slow re-dial is what lets them meet; what then happens is
   * {@link onForeignCluster}'s.  The frame carries the whole membership, so the
   * other side can tell how large this island is.
   */
  private redialUnmetSeeds(): void {
    if (this.members.get(this.selfAddress.toString())?.status !== 'up') return;
    // Only a seed this node holds no record of — not a tombstoned one (#1853).
    // A tombstone means the two sides downed each other, and the far side
    // holds one of this node in turn, so it refuses the probe as the record of
    // a removed member rather than reading it as another island; probing would
    // only put frames on the wire.  The halves stay apart until one side
    // restarts or the tombstones are pruned — see the downing docs.
    const unmet = this.seedAddrs.filter((seed) => this.members.get(seed.toString()) === undefined);
    if (unmet.length > 0) this.sendIslandProbe(unmet);
    this.rediscoverWhileAlone();
  }

  /** A gossip frame carrying this island's whole membership, marked as a probe (#1176). */
  private sendIslandProbe(targets: readonly NodeAddress[]): void {
    const gossip: GossipMessage = {
      kind: 'gossip',
      from: this.selfAddress.toJSON(),
      sequence: this.nextGossipSequence(),
      members: Array.from(this.members.values()).map((member) => this.memberDataForGossip(member)),
      islandProbe: true,
    };
    for (const target of targets) this.transport.send(target, gossip);
  }

  /**
   * Look for the cluster again while this node is alone in it (#1853).
   *
   * Alone means up with no live peer — every other record down or removed.
   * The addresses discovery returns that this node holds no record of are
   * probed like an unmet seed.  What answers is not this node's cluster any
   * more: actor-ts never merges two (see {@link onForeignCluster}), so the
   * meeting ends in the island resolution — an ERROR naming the other
   * cluster, and with `down-smaller-island = on` this one-node island downs
   * itself, so its orchestrator restarts it into the cluster it found.
   * Addresses this node holds a tombstone of are skipped, for the reason
   * {@link redialUnmetSeeds} gives; so are the configured seeds, which that
   * method has just probed.
   *
   * At most one lookup at a time: a slow provider (a Kubernetes API call)
   * must not stack a second round behind the first.  A failed lookup is a
   * debug line — the next tick tries again.
   */
  private rediscoverWhileAlone(): void {
    const lookup = this.rediscovery;
    if (lookup === null || this.rediscoveryInFlight) return;
    if (this.hasLivePeer()) return;
    this.rediscoveryInFlight = true;
    void lookup()
      .then(
        (found) => this.probeDiscovered(found),
        (error: unknown) => {
          this.log.debug(`rediscovery: the lookup failed, trying again on the next redial (${String(error)})`);
        },
      )
      .finally(() => {
        this.rediscoveryInFlight = false;
      });
  }

  /** Whether any member other than this node is neither down nor removed. */
  private hasLivePeer(): boolean {
    for (const member of this.members.values()) {
      if (member.address.equals(this.selfAddress)) continue;
      if (member.status !== 'down' && member.status !== 'removed') return true;
    }
    return false;
  }

  private probeDiscovered(found: readonly NodeAddress[]): void {
    if (!this.started) return;
    if (this.members.get(this.selfAddress.toString())?.status !== 'up') return;
    const targets = found.filter(
      (address) =>
        !address.equals(this.selfAddress)
        && this.members.get(address.toString()) === undefined
        && !this.seedAddrs.some((seed) => seed.equals(address)),
    );
    if (targets.length === 0) return;
    this.log.info(
      `alone in the cluster; discovery found ${targets.length} address(es) this node has no record of — `
        + 'probing them for the cluster it lost',
    );
    this.sendIslandProbe(targets);
  }

  /**
   * Whether a gossip frame comes from a node of a second cluster with this
   * name (#1176): it is an island probe (`GossipMessage.islandProbe`), this
   * node is up, holds no record of the sender, the sender
   * announces itself `up` or `leaving` — past joining, so a member of some
   * cluster — and the frame does not list this node at all.
   *
   * The last condition is what tells a foreign island from a member of this
   * cluster that this node has simply not heard of yet: a node promoted by
   * this cluster's leader a moment ago gossips a membership that contains this
   * node, and a node of another island has never heard of it.
   */
  private isFromForeignCluster(from: NodeAddress, message: GossipMessage): boolean {
    if (message.islandProbe !== true) return false;
    if (this.members.get(this.selfAddress.toString())?.status !== 'up') return false;
    const selfKey = this.selfAddress.toString();
    const fromKey = from.toString();
    let senderIsAMember = false;
    for (const data of message.members) {
      const key = NodeAddress.fromJSON(data.address).toString();
      if (key === selfKey) return false;
      if (key === fromKey) senderIsAMember = data.status === 'up' || data.status === 'leaving';
    }
    return senderIsAMember;
  }

  /**
   * A node of a second cluster with this name was heard from: refuse its frame,
   * say so, and — with `down-smaller-island` on — down this island if it is the
   * smaller one (#1176).
   *
   * Refused, not merged.  Merging would happen by accident the moment one
   * record crossed — the first-sighting path admits an `up` record and every
   * third-party record after it — and leave two singletons and two shard maps
   * believing they are the only ones.  Neither side can repair that.
   *
   * The resolution is the same on both sides, computed from what each sees of
   * the other: the island with fewer live members downs itself, and on a tie
   * the one whose lowest address sorts higher.  It goes through the ordinary
   * downing route, so `SelfRemoved` and the shutdown pipeline follow.
   */
  private onForeignCluster(from: NodeAddress, message: GossipMessage): void {
    this.refusalCounts['foreign-cluster'] += 1;
    const live = (statuses: Iterable<{ status: MemberStatus; key: string }>): string[] => {
      const out: string[] = [];
      for (const { status, key } of statuses) {
        if (status !== 'down' && status !== 'removed') out.push(key);
      }
      return out.sort();
    };
    const theirs = live(
      message.members.map((data) => ({
        status: data.status,
        key: NodeAddress.fromJSON(data.address).toString(),
      })),
    );
    const ours = live(
      Array.from(this.members.values(), (member) => ({
        status: member.status,
        key: member.address.toString(),
      })),
    );
    const theirLowest = theirs[0] ?? from.toString();
    const ourLowest = ours[0] ?? this.selfAddress.toString();
    const weLose = ours.length < theirs.length || (ours.length === theirs.length && ourLowest > theirLowest);
    if (!this.reportedIslands.has(theirLowest)) {
      this.reportedIslands.add(theirLowest);
      // Answer once with this island's membership: only the side whose seeds
      // name the other re-dials, and the meeting has to be mutual for the
      // other side to learn of it — and, with the resolution on, to learn
      // whether it is the one that goes.
      this.transport.send(from, {
        kind: 'gossip',
        from: this.selfAddress.toJSON(),
        sequence: this.nextGossipSequence(),
        members: Array.from(this.members.values()).map((member) => this.memberDataForGossip(member)),
        islandProbe: true,
      });
      this.log.error(
        `a second cluster named "${this.system.name}" is reachable at ${from}: ${theirs.length} member(s) led from `
          + `${theirLowest}, against ${ours.length} here.  The two formed apart — a startup partition — and are not `
          + 'merged; their frames are refused.  '
          + (this.downSmallerIsland
            ? weLose
              ? 'This is the smaller island, so it downs itself (down-smaller-island = on).'
              : 'This is the larger island; the other one downs itself (down-smaller-island = on).'
            : 'Restart the nodes of one side to join the other, or set actor-ts.cluster.down-smaller-island = on.'),
      );
    }
    if (!this.downSmallerIsland || !weLose) return;
    const decision = new Set(ours);
    this.applyDowningDecision(decision, `island:${theirLowest}`);
  }

  /**
   * A gossip frame from a peer that refused this node, and that still lists
   * this run as a member, withdraws the refusal (#940).
   *
   * A peer that really removed this node never gossips to it — `gossipTick`
   * targets the members it holds reachable, and a tombstone is not one — so
   * this frame says the refusal was not that peer's view after all: forged on a
   * connection that claimed the peer's identity, or overtaken by an operator
   * who re-admitted nothing, since a removed run cannot be re-admitted.  The
   * peer then returns to `up` on its next heartbeat, as a parked peer does.  What keeps a forged refusal from
   * sticking is therefore the real peer's own traffic, which a forger cannot
   * withhold.
   */
  private withdrawRefusalOnGossip(from: NodeAddress, message: GossipMessage): void {
    const key = from.toString();
    if (!this.refusedBy.has(key)) return;
    const ownRun = this.selfAddress.incarnation;
    const selfKey = this.selfAddress.toString();
    const listsThisRun = message.members.some(
      (data) =>
        data.address.incarnation === ownRun
        && NodeAddress.fromJSON(data.address).toString() === selfKey
        && data.status !== 'down'
        && data.status !== 'removed',
    );
    if (!listsThisRun) return;
    this.refusedBy.delete(key);
    this.log.info(`${from} gossips this node as a member again; withdrawing its earlier refusal`);
  }

  /**
   * Whether every other member this node holds has refused it — each one is
   * `unreachable` here because it answered a heartbeat with
   * `membership-refused` (#940).
   *
   * {@link evaluateDowning} consults the provider at once on such a view
   * instead of waiting out `stable-after`.  The window exists so a verdict is
   * about a settled fact rather than a view read mid-churn, and this view is
   * as settled as one gets: no peer is merely silent, each has said, for this
   * very run, that it removed it.  Waiting would be time spent as a cluster of
   * one — leading, hosting the singleton, starting every shard the survivors
   * already run.  The provider still decides; under `KeepMajority` a node
   * every peer refuses is a minority of one.
   */
  private everyPeerRefuses(allMembers: readonly Member[]): boolean {
    const peers = allMembers.filter(
      (member) => !member.address.equals(this.selfAddress) && member.status !== 'down' && member.status !== 'removed',
    );
    return (
      peers.length > 0
      && peers.every((member) => member.status === 'unreachable' && this.refusedBy.has(member.address.toString()))
    );
  }

  /**
   * Whether this frame is newer than the last one accepted from the same
   * connection peer — the guard that makes a captured gossip frame worthless on
   * a second delivery, **to a receiver that holds a mark for that sender**
   * (#112).  The qualifier is load-bearing; see *What it does not close*.
   *
   * **What a replay buys without it.**  A gossip frame carries a snapshot of
   * the member map, and a member's `version` only moves when its status does,
   * so a frame captured off the wire stays byte-for-byte valid indefinitely.
   * Against a converged receiver that is harmless — every record loses the
   * `incoming.version <= existing.version` comparison in {@link mergeMember}.
   * What makes it an exploit is an entry the receiver has **deleted**:
   * {@link tombstonePruneTick} deletes an expired tombstone (the
   * failure-detector down path under `auto-down = on` deleted outright too,
   * until #1834).  That leaves `existing === undefined`, and that branch of
   * `mergeMember` has no lower version bound at all — so replaying a downed
   * member's own pre-down record brings it back at its old version, `up`, and
   * carrying the roles it had, which is what shard placement, singleton
   * hosting and downing quorums are computed from (#940, step B3).
   *
   * **Why a counter rather than a timestamp.**  The issue asked for a
   * wall-clock staleness window, and a window tight enough to bound a replay —
   * a few gossip intervals, so seconds — is an order of magnitude below every
   * other clock-skew budget here ({@link ClusterOptionsType.maxVersionSkewMs}
   * is five minutes, {@link MAX_WALL_CLOCK_SKEW_MS} a day).  A node a few
   * seconds off NTP would have *all* of its gossip dropped: a liveness failure
   * worse than the replay it prevents.  A per-sender counter compares a peer
   * only against itself, so it is skew-free, needs no knob, and refuses every
   * replay rather than those older than a window.
   *
   * **A sequence must also be plausible, and refusing is what makes the guard
   * hold.**  The number is stamped from the author's wall clock, so it gets the
   * same clock-skew budget a gossiped `version` gets
   * ({@link ClusterOptionsType.maxVersionSkewMs}) and for the same reason.  This
   * check used to sit one step later — the frame was admitted and only *adopting*
   * it as the mark was refused, on the argument that a frame numbered
   * `Number.MAX_SAFE_INTEGER` "is by definition not a recording of a real frame".
   * That argument does not survive the observation that only the **sequence** is
   * fabricated: the `members` array is still the recording, and there is no MAC
   * or signature anywhere on this wire to stop one field being rewritten.  So a
   * captured frame restamped absurdly far ahead was merged, left the mark
   * untouched, and was therefore merged **again on every delivery, without
   * limit** — against a warm receiver with a live sender, which is the one
   * configuration the guard was claimed to hold in (#940).
   *
   * Refusing it instead keeps the property the old split was reaching for and
   * loses nothing: the mark stays where the last plausible frame left it, so the
   * real node's next frame still out-numbers it and still merges.
   *
   * **Pinning is bounded, not closed.**  This comment used to say the pinning
   * exploit #114 closed on `version` was "closed on both sides" here.  It held
   * only *above* the budget: a captured frame restamped anywhere inside it —
   * `now + 4 min` against the five-minute default — was admitted, merged once,
   * and became the mark, and every genuine frame after it lost
   * `sequence > mark` until the wall clock caught up (#1262).  So once a sender
   * has a mark, the bound is derived from that sender rather than from `now`:
   * a node stamps its frames from its own clock ({@link nextGossipSequence}),
   * the receiver learns its offset from the frames it accepts
   * ({@link nextGossipSenderClock}), and a frame may run at most
   * {@link GOSSIP_SEQUENCE_LEAD_MS} past that offset.  A frame admitted at the
   * edge pins for at most that lead, and lifts the learned offset only at
   * {@link GOSSIP_SEQUENCE_OFFSET_DRIFT_PER_MS}, so repeated injections do not
   * walk the mark ahead.  The reading is per (member, incarnation)
   * ({@link gossipSenderClockOf}), so a mark pinned against one run does not
   * refuse the next.  What stays: an injector who keeps injecting at the edge
   * keeps the sender's own frames out for as long as it does so — no bound on a
   * wire without a MAC can stop that, and mTLS is the answer to it (#912) — and
   * a sender's *first* frame still meets only the skew budget, the case of
   * residual 2.  A sender that steps its clock forward by more than the lead is
   * refused until {@link GOSSIP_SEQUENCE_AHEAD_RESET_AFTER_MS} of such frames
   * makes the receiver forget its reading.
   *
   * `Number.isFinite` is checked here as well as by the frame guard
   * ({@link wireFrameProblem}) — `NaN` loses every `>` comparison, so an
   * unchecked one would sail past both the mark and the budget.  Local to the
   * decision that depends on it, for the reason `Member.fromData` re-checks
   * `status`.
   *
   * **What it does not close.**  Three things, and the second is why the
   * headline above carries a qualifier.
   *
   * 1. A peer that has earned standing can still *compose* a fresh frame naming
   *    a deleted address at its old version — that is not a replay at all.
   * 2. **A missing mark admits everything, and eviction of the sender is only
   *    one of three ways to be missing one.**  {@link deleteMember} drops an
   *    evicted member's mark; a fresh or restarted process starts with the map
   *    empty; and a member learned **third-party** never had one, because
   *    {@link rememberGossipSequence} only ever runs for the connection the
   *    frame arrived on.  Gossip is epidemic — this node files C as `up` on B's
   *    word — so that third case has the sender a full member throughout, with
   *    nothing evicted anywhere.  Refusing a frame from a peer with no mark is
   *    *not* the missing check: the first frame from every peer is one, so a
   *    receiver that refused them would never converge.  What an empty mark
   *    concedes is a two-frame bootstrap, the first frame installing the mark
   *    off its own recorded number — and against a third-party-learned sender,
   *    one frame, since the standing is already there.
   * 3. Which is why 1 and 2 both stay open: nothing keyed on the sender's own
   *    counter separates a recording from a live frame, because one counter
   *    stamped both.  What separates them is *which process* emitted them, and
   *    the only receiver-checkable statement of that is
   *    {@link NodeAddress.incarnation} — deliberately optional today, so a
   *    refusal resting on it is one an attacker opts out of by stripping the
   *    field.  Requiring it breaks every address-bearing frame field at once and
   *    waits on protocol versioning (#940, #823).  It would close a recording of
   *    a *previous* incarnation, which is the restart case and the bulk of the
   *    exposure; a node downed while still running, and a first sighting at a
   *    receiver holding no earlier incarnation of the subject, would survive it.
   *
   * Both counterfactuals are asserted in
   * `tests/unit/cluster/GossipReplayGuard.test.ts`.
   */
  private admitsGossipSequence(from: NodeAddress, sequence: number): boolean {
    const now = Date.now();
    if (!Number.isFinite(sequence) || sequence > now + this.maxVersionSkewMs) return false;
    const key = from.toString();
    const clock = this.gossipSenderClockOf(from);
    // No reading for this (member, incarnation): a first frame, which nothing
    // but the skew budget can bound.  Residual 2 below.
    if (clock === undefined) return true;
    const lastAccepted = this.acceptedGossipSequences.get(key);
    if (sequence <= now + this.allowedGossipOffset(clock, now) + GOSSIP_SEQUENCE_LEAD_MS) {
      return lastAccepted === undefined || sequence > lastAccepted;
    }
    if (!this.forgetsGossipSenderClock(key, clock, now)) return false;
    // The sender has run past its learned clock for long enough that the clock,
    // not the sender, is what is wrong — a forward step.  Judged as a first
    // frame from here: the skew budget it has already passed.
    this.acceptedGossipSequences.delete(key);
    this.gossipSenderClocks.delete(key);
    return true;
  }

  /**
   * The reading {@link admitsGossipSequence} holds a frame from `from` to — or
   * none, when there is none for the run that sent it (#1262).
   *
   * The run is the connection's incarnation when the transport knows it, and
   * otherwise the one on the member record held for the address.  Either is a
   * claim at the same trust level as the address the mark is keyed on: both
   * come from the handshake or from records that address has had admitted.  A
   * reading taken against another run is no reading at all, which is what
   * keeps a mark pinned against one process from refusing the next one.
   */
  private gossipSenderClockOf(from: NodeAddress): GossipSenderClock | undefined {
    const clock = this.gossipSenderClocks.get(from.toString());
    if (clock === undefined || clock.incarnation !== this.gossipSenderIncarnation(from)) return undefined;
    return clock;
  }

  /** Which run of `from` is speaking, as far as this node can tell — see {@link gossipSenderClockOf}. */
  private gossipSenderIncarnation(from: NodeAddress): string | undefined {
    return from.incarnation ?? this.members.get(from.toString())?.address.incarnation;
  }

  /**
   * The highest clock offset a frame from this sender may be credited with
   * now: the offset it has shown, allowed to rise by
   * {@link GOSSIP_SEQUENCE_OFFSET_DRIFT_PER_MS} since the last time a frame
   * pushed it to that limit, and by no more than one lead in all.  The cap is
   * what keeps a sender that has been quiet for a day from having banked a
   * day's worth of drift for an injector to spend.
   */
  private allowedGossipOffset(clock: GossipSenderClock, now: number): number {
    const drifted = clock.allowanceBase + (now - clock.allowanceBaseAt) * GOSSIP_SEQUENCE_OFFSET_DRIFT_PER_MS;
    return Math.min(clock.offset + GOSSIP_SEQUENCE_LEAD_MS, Math.max(clock.offset, drifted));
  }

  /**
   * Count one frame refused for running past the lead, and say whether the run
   * of such refusals is now long enough to forget the sender's learned clock
   * ({@link GOSSIP_SEQUENCE_AHEAD_RESET_AFTER_MS}).  Any accepted frame ends the
   * run — {@link rememberGossipSequence} writes a reading without one.
   */
  private forgetsGossipSenderClock(key: string, clock: GossipSenderClock, now: number): boolean {
    const aheadSince = clock.aheadSince ?? now;
    const aheadFrames = clock.aheadFrames + 1;
    if (now - aheadSince >= GOSSIP_SEQUENCE_AHEAD_RESET_AFTER_MS && aheadFrames >= GOSSIP_SEQUENCE_AHEAD_RESET_MIN_FRAMES)
      return true;
    this.gossipSenderClocks.set(key, { ...clock, aheadSince, aheadFrames });
    return false;
  }

  /**
   * Raise the high-water mark for a peer whose frame was just merged.
   *
   * **The only writer of {@link acceptedGossipSequences}, and it runs only
   * here** — inside the gossip path, for the connection the frame arrived on.
   * So a mark tracks the peers this node has *heard from*, never the peers it
   * merely knows about; that asymmetry is residual 2 on
   * {@link admitsGossipSequence} and is not an oversight to be fixed in this
   * method, because the number a third party reports about C says nothing about
   * where C's own counter has reached.
   *
   * **Only for an address the member map holds**, which is what bounds this map
   * by the same caps as that one.  Every frame carries the sender's own record
   * and the merge loop has just run over it, so an honest peer whose record was
   * admitted is on file by the time this is asked.  One whose record was refused
   * — a clock past `maxVersionSkewMs`, a full member map — gets no mark, which
   * costs nothing: its next frame is judged against no mark, as a first frame
   * is, and it is not a member to be replayed into anyway.
   *
   * Plausibility is not re-checked here: {@link admitsGossipSequence} refuses an
   * implausible frame outright, so nothing that reaches this point carries a
   * number the mark should not take.  Keeping the bound in one place is the
   * point — two copies of it is how the frame came to be admitted under a number
   * the mark itself rejected.
   */
  private rememberGossipSequence(from: NodeAddress, sequence: number): void {
    const key = from.toString();
    if (!this.members.has(key)) return;
    this.acceptedGossipSequences.set(key, sequence);
    this.gossipSenderClocks.set(key, this.nextGossipSenderClock(from, sequence));
  }

  /**
   * Fold an accepted frame into its sender's clock reading (#1262).
   *
   * A first frame — or the first of another run — sets the offset outright.
   * After that the offset only rises, and only as fast as
   * {@link allowedGossipOffset} lets it: a frame admitted at the edge of the
   * lead lifts the reading to the allowance and no further, so the bound the
   * next frame meets has not moved by the lead it just used.  Never lowered: a
   * delayed frame or a receiver that paused makes a genuine frame look older,
   * and tightening the bound on that evidence would refuse the frames after it.
   *
   * The run is read after the merge, so a frame that introduced a new
   * incarnation of the address files its reading under that incarnation.
   */
  private nextGossipSenderClock(from: NodeAddress, sequence: number): GossipSenderClock {
    const now = Date.now();
    const observed = sequence - now;
    const incarnation = this.gossipSenderIncarnation(from);
    const previous = this.gossipSenderClocks.get(from.toString());
    if (previous === undefined || previous.incarnation !== incarnation) {
      return {
        incarnation,
        offset: observed,
        allowanceBase: observed,
        allowanceBaseAt: now,
        aheadSince: undefined,
        aheadFrames: 0,
      };
    }
    const allowed = this.allowedGossipOffset(previous, now);
    if (observed > allowed) {
      return {
        incarnation,
        offset: allowed,
        allowanceBase: allowed,
        allowanceBaseAt: now,
        aheadSince: undefined,
        aheadFrames: 0,
      };
    }
    return { ...previous, offset: Math.max(previous.offset, observed), aheadSince: undefined, aheadFrames: 0 };
  }

  /**
   * Fold one frame's refusals into a WARN and the stock counter.
   *
   * The reason is a label rather than a metric name so an operator can alert
   * on "records are being refused at all" without knowing which guard fired,
   * and it is drawn from a closed union so the series count is fixed by this
   * file and not by what a peer sends — the cardinality trap #131 put a cap on.
   */
  private reportRefusals(from: NodeAddress, reason: GossipRefusalReason, count: number): void {
    if (count <= 0) return;
    this.log.warn(`gossip: dropped ${count} member record(s) from ${from} — ${this.refusalDetail(reason)}`);
    metricsOf(this.system)
      .counter(
        'cluster_gossip_records_refused_total',
        { reason },
        { help: 'Cumulative count of gossiped member records refused by a merge-path guard.' },
      )
      .inc(count);
  }

  /** The operator-facing half of one {@link GossipRefusalReason}. */
  private refusalDetail(reason: GossipRefusalReason): string {
    return match(reason)
      .with('map-cap', () => `maxMembers (${this.maxMembers}) / maxTombstones (${this.maxTombstones}) is full`)
      .with('version-skew', () => `version skew above maxVersionSkewMs (${this.maxVersionSkewMs}ms)`)
      .with('timestamp-skew', () => `implausible removedAt — more than ${MAX_WALL_CLOCK_SKEW_MS}ms ahead, or not a number`)
      .with(
        'replayed-frame',
        () =>
          'the frame does not out-number the last one accepted from that peer, or its sequence is not '
          + `a finite number within maxVersionSkewMs (${this.maxVersionSkewMs}ms) of this clock, or it runs `
          + `more than ${GOSSIP_SEQUENCE_LEAD_MS}ms past the clock that peer has shown — `
          + 'a replay, a duplicate, or a capture with its sequence rewritten',
      )
      .with(
        'self-claim',
        () =>
          'a status for this node itself that is neither the one it already holds nor the leader '
          + 'promoting it to up — this node is the author of its own status (#562)',
      )
      .with(
        'foreign-cluster',
        () =>
          'a node of a second cluster with this name — one that formed apart from this one, during a '
          + 'startup partition — which neither side ever admitted; the two are not merged (#1176)',
      )
      .with(
        'removed-run',
        () =>
          'a run this node removed — the same address and incarnation as a tombstone it holds; only a '
          + 'restart, with a new incarnation, can join again (#940, #823)',
      )
      .with(
        'rate-limit',
        () =>
          `the sender is over gossipFramesPerSecondPerSender (${this.gossipFramesPerSecondPerSender}); `
          + 'its frames are discarded whole until the budget refills (#1105)',
      )
      .exhaustive();
  }

  /**
   * Whether `from` may hand this node another gossip frame now (#1105).
   *
   * A token bucket per connection peer: it refills continuously at
   * {@link gossipFramesPerSecondPerSender} frames a second and holds at most
   * one second's worth, so a sender may burst to the budget and then keeps
   * pace with it.  The bound is on frames rather than on records because the
   * frame is what a sender chooses to send; what one frame can carry is
   * {@link maxFrameBytes}'s to bound.
   *
   * Not `util/TokenBucket`, whose refill keeps the latest instant it has seen:
   * after the wall clock steps backwards it earns nothing until the clock is
   * past that instant again, which here would refuse every frame from the
   * peer for the length of the step — a partition.  This bucket refills from
   * the stepped clock and only declines to earn across the step itself.
   *
   * A refused frame is counted under `rate-limit` with every record it
   * carried, but the WARN is per **episode**, not per frame: one when a
   * sender first goes over, and one with the totals once a frame of its is
   * admitted again.  Per-frame logging would hand the sender the log
   * amplification the budget exists to take away.  The connection stays — a
   * loud but well-meaning peer should not cost a healthy link, the same
   * trade-off the map caps make.
   */
  private admitsGossipRate(from: NodeAddress, records: number): boolean {
    const rate = this.gossipFramesPerSecondPerSender;
    if (rate === 0) return true;
    const key = from.toString();
    // The system's clock, not `Date.now()`: the frames being counted are paced
    // by the scheduler that clock belongs to, so on a virtual clock — a
    // `ManualScheduler` driving a `MultiNodeSpec` — a wall-clock budget would
    // see minutes of virtual gossip arrive in milliseconds and refuse it.
    const now = this.system.clock.now();
    let budget = this.gossipSenderBudgets.get(key);
    if (budget === undefined) {
      if (this.gossipSenderBudgets.size >= GOSSIP_SENDER_BUDGET_SWEEP_THRESHOLD) this.sweepGossipSenderBudgets(now);
      budget = { frames: rate, refilledAt: now, refusedFrames: 0, refusedRecords: 0 };
      this.gossipSenderBudgets.set(key, budget);
    } else {
      // `max(0, …)`: a clock stepped backwards earns nothing rather than a debt.
      const elapsed = Math.max(0, now - budget.refilledAt);
      budget.frames = Math.min(rate, budget.frames + (elapsed * rate) / 1_000);
      budget.refilledAt = now;
    }
    if (budget.frames >= 1) {
      budget.frames -= 1;
      if (budget.refusedFrames > 0) {
        this.log.warn(
          `gossip: ${from} is back under gossipFramesPerSecondPerSender (${rate}); `
            + `${budget.refusedFrames} frame(s) carrying ${budget.refusedRecords} member record(s) were discarded`,
        );
        budget.refusedFrames = 0;
        budget.refusedRecords = 0;
      }
      return true;
    }
    if (budget.refusedFrames === 0) {
      this.log.warn(`gossip: discarding frames from ${from} — ${this.refusalDetail('rate-limit')}`);
    }
    budget.refusedFrames += 1;
    budget.refusedRecords += records;
    this.refusalCounts['rate-limit'] += records;
    metricsOf(this.system)
      .counter(
        'cluster_gossip_records_refused_total',
        { reason: 'rate-limit' },
        { help: 'Cumulative count of gossiped member records refused by a merge-path guard.' },
      )
      .inc(records);
    return false;
  }

  /**
   * Drop every budget idle for a second — refilled by then, so the same as
   * holding none.  An episode still open on one ends without its closing
   * WARN, which is the price of the bound.
   */
  private sweepGossipSenderBudgets(now: number): void {
    for (const [key, budget] of this.gossipSenderBudgets) {
      if (now - budget.refilledAt >= 1_000) this.gossipSenderBudgets.delete(key);
    }
  }

  private onEnvelope(from: NodeAddress, message: EnvelopeMessage): void {
    // Re-install the originating MDC + active trace context for the
    // duration of dispatch (#53, #10).  Local refs that the
    // dispatcher subsequently `tell`s capture this same context onto
    // the next envelope, so both trails keep flowing across hops.
    // A missing trace skips its wrapper; a missing MDC gets a *cleared*
    // one rather than none at all (#718, below).
    let dispatch: () => void = (): void => this.dispatchEnvelope(from, message);

    // Tracing: if the envelope carries a parent context, open a
    // `cluster.envelope.received` span so the trace explicitly
    // shows the network hop and downstream local-tells see this
    // span as their active parent.
    if (message.trace) {
      const tracer = tracerOf(this.system);
      const parentContext = tracer.extractContext(message.trace);
      if (parentContext) {
        const inner = dispatch;
        dispatch = (): void => {
          const span = tracer.startSpan('cluster.envelope.received', {
            parent: parentContext,
            kind: 'consumer',
            attributes: {
              'cluster.from': from.toString(),
              'cluster.to.path': message.to,
            },
          });
          try {
            tracer.withActiveSpan(span, inner);
          } finally {
            span.end();
          }
        };
      }
    }

    // The MDC arrives from a remote peer and is installed for the whole
    // dispatch, from where both shipped loggers read it.  Unfiltered, a peer
    // could overwrite JsonLogger's own `ts`/`level`/`source`/`msg` — its record
    // spreads the context last — and put a newline in any value, which forges
    // whole extra lines in ConsoleLogger's one-line-per-record output (#573).
    const context = message.context ? sanitizeWireLogContext(message.context) : undefined;
    // The same emptiness question the two `tell` paths ask, through the same
    // helper.  Its identity fast path cannot fire here — the sanitiser hands
    // back a fresh object every time — but a peer that sends `context: {}`, or
    // one whose every key the sanitiser rejected, must still be treated as
    // having sent nothing, rather than having its emptiness installed as a
    // context of its own.  What the two branches now differ in is *whose*
    // emptiness that is (#718) — and the `else` still costs no
    // `AsyncLocalStorage` frame on a node with no MDC open, because `runFresh`
    // skips the wrapper when there is no store to shadow.
    if (context && !LogContext.isEmpty(context)) {
      LogContext.run(context, dispatch);
    } else {
      // `runFresh`, not a bare call: an inbound frame that carries no context
      // must be dispatched under a *cleared* one, and there is a store to clear
      // (#718).  `TcpTransport.send` opens the outbound socket lazily, so the
      // socket — and every `onData` callback on it — is bound to the
      // `AsyncLocalStorage` store of whichever request first sent to that peer.
      // Unwrapped, `dispatchEnvelope`'s `ref.tell(body)` snapshots that store
      // onto the local envelope, and a peer's context-free frame is delivered
      // under one of *our* earlier requests' correlation ids.
      LogContext.runFresh(dispatch);
    }
  }

  private dispatchEnvelope(from: NodeAddress, message: EnvelopeMessage): void {
    // Rehydrate any ActorRef markers embedded in the user payload before
    // handing it off — downstream handlers (sharding, pubsub, …) just
    // forward `env.body` and shouldn't each duplicate the decode step.
    let decoded: EnvelopeMessage;
    if (message.serializerId === undefined) {
      decoded = { ...message, body: decodeRefs(message.body, this, from) };
    } else {
      const body = this.deserializedBody(from, message as EnvelopeMessage & { serializerId: number });
      if (body === undefined) return;
      decoded = { kind: 'envelope', to: message.to, from: message.from, body: body.value };
      if (message.context !== undefined) decoded.context = message.context;
      if (message.trace !== undefined) decoded.trace = message.trace;
    }

    // 1. Explicit per-path handler (pub-sub mediator, singleton manager,
    //    sharding coordinator, …).
    const perPath = this._envelopeHandlersByPath.get(message.to);
    if (perPath) {
      perPath(decoded, from);
      return;
    }

    // 2. Resolve the target path locally and deliver directly — covers the
    //    case where a RemoteActorRef rebuilt from a WireActorRef targets an
    //    arbitrary user-spawned actor (no extension routing).  This also
    //    happens to be functionally identical to sharding's own
    //    dispatchEnvelope for region paths (both end in `ref.tell(body)`).
    //
    //    This step is the one place a remote party names its own target, so it
    //    is the one place a trust boundary can sit (#877, #964).  `_resolvePath`
    //    walks from the *root* cell and has no guardian scope, which is what
    //    made `/system/…` as reachable as `/user/…`; the policy is consulted
    //    before the walk, so a refusal never depends on whether the actor
    //    happens to exist and cannot double as an existence oracle.  A refused
    //    path returns rather than falling through to the catch-all below —
    //    otherwise step 3 is the bypass.
    const segs = parsePathSegments(decoded.to);
    // A singleton manager's path that nothing here claims: a peer elected this
    // node to host a singleton it never started, or started under another
    // name.  That is a lost message, not an intrusion — so it goes to dead
    // letters, where a metric and a test can see it, rather than to the trust
    // policy's `/system` refusal counter (#1211).  No actor is resolved, so the
    // trust boundary below loses nothing: the body is only published.
    if (isSingletonManagerPath(segs)) {
      this.deadLetterUnclaimedSingleton(decoded, from);
      return;
    }
    if (segs.length > 0) {
      const refusal = this._envelopeTrust.refusalFor(segs);
      if (refusal !== null) {
        this._envelopeTrust.report(from, 'envelope', refusal);
        return;
      }
      const refOpt = this.system._resolvePath(segs);
      if (refOpt.isSome()) {
        // The sender rides along as a ref to wherever the frame came from, so
        // `context.sender` names the remote actor the way it names a local
        // one (#1561).  The path is the peer's own claim about itself and is
        // used for nothing but addressing a reply *back to that peer* — a
        // forged `/system/…` here is refused by the peer's own trust policy
        // when the reply arrives, so it needs no gate on this side.
        const sender = decoded.from === null ? null : new RemoteActorRef(from, decoded.from, this);
        refOpt.value.tell(decoded.body as never, sender);
        return;
      }
    }

    // 3. Catch-all — kept for backward-compat with legacy handlers.
    if (this.envelopeHandler) {
      this.envelopeHandler(decoded, from);
    } else {
      this.log.warn(`no envelope handler registered, dropping message to ${message.to}`);
    }
  }

  /**
   * A singleton message for a manager this node does not run (#1211).  The
   * `ClusterSingleton` extension claims its managers' paths as soon as it
   * starts or hands out a proxy, and dead-letters on its own from then on; this
   * is the node that never touched it.
   *
   * The warning is latched once per incarnation, and names neither the path
   * nor the singleton: both are strings the peer chose, and a per-message
   * warning would be a log line a peer can write at line rate.
   */
  private deadLetterUnclaimedSingleton(envelope: EnvelopeMessage, from: NodeAddress): void {
    if (!this.warnedUnclaimedSingleton) {
      this.warnedUnclaimedSingleton = true;
      this.log.warn(
        `${from} routed a singleton message here, but this node never started the cluster `
          + 'singleton extension — the message is going to dead letters.  Call '
          + '`cluster.singleton.start(...)` on every node that may become the elected host.',
      );
    }
    const sender = envelope.from === null ? null : new RemoteActorRef(from, envelope.from, this);
    this.system.deadLetters.tell(new DeadLetter(envelope.body, sender, this.system.deadLetters));
  }

  /**
   * A `leave` is a node saying *"I am going away"* — a statement only that
   * node can truthfully make.  It was read from `message.node` instead of the
   * connection, and it writes a `removed` tombstone at `version + 2`, which
   * out-versions anything the victim can say about itself.  So one 120-byte
   * frame from anyone who could open a socket evicted any member, the eviction
   * gossiped to the whole cluster, and the victim could not argue its way back
   * — its own gossip stayed at its start epoch, below the tombstone.  Recovery
   * meant a restart, or waiting out the 24-hour tombstone TTL (#564).
   *
   * `handleWire` had the socket identity in hand the whole time and passed it
   * to the heartbeat and envelope handlers; this one just never asked for it.
   */
  private onLeave(from: NodeAddress, message: LeaveMessage): void {
    const peer = NodeAddress.fromJSON(message.node);
    if (!peer.equals(from)) {
      this.log.warn(`leave: refusing ${from}'s attempt to retire ${peer} — a node may only announce its own leave`);
      return;
    }
    const existing = this.members.get(peer.toString());
    if (!existing) return;
    this.log.info(`${peer} left the cluster (graceful leave; was ${existing.status} v${existing.version})`);
    const leaving = existing.withStatus('leaving');
    const removed = this.tombstoneOf(leaving);
    // Tombstone (don't delete) so a stale `up` gossip from a peer that
    // hasn't seen the leave yet can't resurrect this address —
    // `mergeMember`'s version check filters it out.  Public APIs
    // (`getMembers`, `upMembers`, `reachableMembers`) all skip
    // `removed` entries.  The `removedAt` stamp is what
    // `tombstonePruneTick` uses to drop the entry once `tombstoneTtlMs`
    // has elapsed (#75).
    this.setMember(removed);
    this.emit(new MemberLeft(leaving));
    this.emit(new MemberRemoved(removed));
    this.maybeEmitLeaderChange();
  }

  private gossipTick(): void {
    // Leader actions run on the gossip cadence, before the push: this is the
    // only timer armed unconditionally for the whole life of the node, so it
    // is what re-opens a membership gate whose count rose by a route that does
    // not end in `onGossip` — and, on a founder with no seeds, the only thing
    // that ever looks again (#837).
    this.leaderActionsTick();
    this.gossipRounds += 1;
    const targets = this.reachableMembers().filter((member) => !member.address.equals(this.selfAddress));
    const unreachable = this.unreachableGossipTarget();
    if (targets.length === 0 && unreachable === undefined) return;
    const gossip: GossipMessage = {
      kind: 'gossip',
      from: this.selfAddress.toJSON(),
      sequence: this.nextGossipSequence(),
      members: Array.from(this.members.values()).map((member) => this.memberDataForGossip(member)),
    };
    // Push to one random reachable peer each tick — epidemic style.
    if (targets.length > 0) this.transport.send(targets[Math.floor(Math.random() * targets.length)]!.address, gossip);
    // One frame for both: each receiver keeps its own high-water mark for this
    // node, so a shared sequence is delivered once per peer, as the seed round
    // shares one.
    if (unreachable !== undefined) this.transport.send(unreachable.address, gossip);
    // Stock metric: gossip rounds count.
    metricsOf(this.system)
      .counter('cluster_gossip_rounds_total', {}, { help: 'Cumulative count of gossip-push rounds initiated by this node.' })
      .inc();
  }

  /**
   * The `unreachable` member this round's gossip also goes to, on every
   * {@link unreachableGossipRounds}-th round — or none (#930, decision D-5).
   *
   * Gossip used to go to reachable members only, and a peer is marked
   * unreachable exactly when nothing arrives from it — so after a symmetric
   * partition neither side sent the other another frame, and the halves ran
   * as two clusters until a process restarted.  Heartbeats now reach
   * unreachable members on every beat ({@link heartbeatTick}), which is what
   * lets the failure detector see the link come back; this is what then
   * carries the membership the two sides changed while apart, without
   * spending a frame per round on a peer that may be gone for good.
   */
  private unreachableGossipTarget(): Member | undefined {
    if (this.unreachableGossipRounds === 0 || this.gossipRounds % this.unreachableGossipRounds !== 0) return undefined;
    const unreachable = Array.from(this.members.values()).filter(
      (member) => member.status === 'unreachable' && !member.address.equals(this.selfAddress),
    );
    if (unreachable.length === 0) return undefined;
    return unreachable[Math.floor(Math.random() * unreachable.length)];
  }

  /**
   * Heartbeat every member that is not on its way out — `unreachable` ones
   * included (#930, decision D-5).
   *
   * An unreachable peer is precisely the one worth probing: a heartbeat that
   * gets through is how it learns this node is back, and its own heartbeats are
   * how this node learns the same of it ({@link onHeartbeat} flips it to `up`
   * and the detector's next verdict marks it reachable).  Sending only to
   * reachable members made a symmetric partition permanent.  `down` and
   * `removed` members are excluded: those are decisions, not observations,
   * and nothing a heartbeat could say reverses them.
   */
  private heartbeatTick(): void {
    this.heartbeatSeq++;
    const hb: HeartbeatMessage = {
      kind: 'heartbeat',
      from: this.selfAddress.toJSON(),
      seq: this.heartbeatSeq,
      ts: Date.now(),
    };
    for (const member of this.members.values()) {
      if (member.address.equals(this.selfAddress)) continue;
      if (!member.isReachable() && member.status !== 'unreachable') continue;
      this.transport.send(member.address, hb);
    }
  }

  private failureDetectionTick(): void {
    for (const member of Array.from(this.members.values())) {
      if (member.address.equals(this.selfAddress)) continue;
      const decision = this.failureDetector.decide(member.address);
      // Before the status branches below, because this is the raw observation
      // they are two coarser readings of: one of them only fires for a member
      // that was `up`, the other only once the peer is being evicted.
      this.trackReachability(member, decision);
      // Heard from again, so no longer parked: forget the warning, and a
      // second silence is reported in its turn.
      if (decision !== 'down') {
        this.parkedWithoutResolver.delete(member.address.toString());
        this.parkedForProvider.delete(member.address.toString());
      }
      if (decision === 'unreachable' && member.status === 'up') {
        this.log.debug(`FD: ${member.address} → unreachable (heartbeat timeout)`);
        // Announces `MemberUnreachable` itself — see `emitStatusTransition` (#1428).
        this.updateMember(member.withStatus('unreachable'));
      } else if (decision === 'down' && member.status !== 'down' && member.status !== 'removed') {
        // A provider decides instead of the detector (#929), and with no
        // provider the detector removes on its own word unless the deployment
        // opted out with `auto-down = off`, which parks the peer (#1426).
        if (this.downing !== null || !this.failureDetectorAutoDown) {
          this.holdForResolver(member);
          continue;
        }
        // The default route: no provider and `auto-down = on`.  At info, because
        // it is a membership change no strategy and no operator ordered, and
        // the line someone reads afterwards to learn why a member went (#994).
        this.log.info(`FD: ${member.address} → down (was ${member.status}); auto-down removes it from membership`);
        const downed = member.withStatus('down');
        // Announces `MemberDown` itself — see `emitStatusTransition` (#1428).
        this.updateMember(downed);
        // Tombstoned, as every other removal is (`onLeave`,
        // `applyDowningDecision`, `down()`), so a peer whose view still carries
        // the member cannot re-introduce it: its record is the same run at a
        // lower version, and `mergeMember` refuses both.  It used to be
        // deleted, and with two survivors that did not delete it in the same
        // step a crashed member came back as `unreachable` from the other's
        // gossip and was removed again on every `down-after`, `MemberRemoved`
        // and all, while the same run could come back after its remote
        // watchers were told `addressTerminated` (#1834).  A restart on the
        // same `host:port` is a new incarnation and is readmitted over the
        // tombstone at once (`isRestartOf`); the same run is refused until the
        // prune, as after any other removal (#1477).  `removedAt` lets
        // `tombstonePruneTick` reclaim the entry (#75).
        //
        // Neither the delete nor the tombstone buys a partition+heal recovery:
        // under auto-down a symmetric partition that outlasts `down-after`
        // leaves each side holding the other's runs as removed, and they
        // rejoin only by restarting — the fork the docs describe, and why a
        // deployment that cannot afford it configures a strategy or turns
        // auto-down off (#930, #1426).
        const removed = this.tombstoneOf(downed);
        this.setMember(removed);
        this.emit(new MemberRemoved(removed));
      }
    }
    // Optional split-brain resolver — runs after the failure-detector
    // pass so it sees the latest unreachable set.
    if (this.downing) this.evaluateDowning();
  }

  /**
   * The detector said `down` and its word alone may not remove the peer: park
   * it at `unreachable` and evict nothing.  Two cases arrive here.
   *
   * - **A {@link DowningProvider} is configured** — eviction is the resolver's
   *   call (#929).
   * - **No provider, and auto-down is off** — the opt-out (#1426).  Nobody is
   *   going to decide, so the peer stays parked until an operator does
   *   (`down()`, `POST /cluster/down`) or the deployment configures a strategy.
   *   It is what a deployment chooses when a forked cluster costs more than a
   *   crashed node held as a member: the detector cannot tell a crash from a
   *   partition, and under a partition every node on each side reaches `down`
   *   for every node on the other at about the same moment, so the default
   *   removal forks the cluster.  Logged once per parked peer at warn
   *   ({@link reportParkedWithoutResolver}), or a crashed node would sit at
   *   `unreachable` for good with nothing in the log.
   *
   * **Why the detector must not evict when a provider is configured.**
   * `evaluateDowning` runs at the end of the same tick, and it builds
   * `view.unreachable` from members whose status *is* `unreachable`.  Evicting
   * first therefore handed the resolver a view this loop had already emptied:
   * every bundled strategy filters its candidates on that set, so a deleted
   * member reads as a healed cluster and the strategy decides nothing.  The
   * window the detector left was `down-after` minus `unreachable-after` — 3 s
   * on the reference defaults — and two strategies need more than that:
   * `LeaseMajority`'s acquire is asynchronous with a 5 s default budget, and a
   * stability window (#839) is measured in tens of seconds.
   *
   * **Why the re-mark is not redundant** with the `unreachable` arm above:
   * that arm only fires for a member that was `up`.  A peer that fell silent
   * while `joining`, `weakly-up` or `leaving` arrives here unmarked, and all
   * five bundled strategies filter their candidates to
   * `up | leaving | unreachable`, so leaving it unmarked would park it outside
   * every resolver's reach on every node but the leader.
   *
   * **Only `MemberUnreachable` is announced, never `MemberDown`.**  `MemberDown`
   * is a membership fact, and the detector's verdict is not one: what reacts to
   * it — `ClusterSingletonManager`'s reconciliation, remote death watch's
   * node-loss `Terminated` — would act on a peer that may still be running.
   * `updateMember` emits the transition itself, so this does not emit again.
   *
   * **What parking does and does not do.**  The peer stays a member — counting
   * against `maxMembers`, with no shard reallocated, no node-loss `Terminated`,
   * nothing that prunes on `MemberRemoved` pruning it, and no tombstone or
   * delete.  It does *not* keep a partitioned cluster at one singleton:
   * {@link leader} counts only `up` members, so parking the leader elects
   * another, and a singleton or shard coordinator that follows the leader
   * moves with it on `LeaderChanged`.  A parked peer returns to `up` on the
   * next heartbeat it sends this node ({@link onHeartbeat}), and after a
   * symmetric partition that heartbeat comes as soon as the network heals:
   * both sides keep heartbeating members they hold unreachable (#930).
   */
  private holdForResolver(member: Member): void {
    if (this.downing === null) this.reportParkedWithoutResolver(member);
    else this.reportParkedForProvider(member);
    if (member.status === 'unreachable') return;
    const holder = this.downing === null ? 'until it is removed (auto-down off)' : 'for the downing provider';
    this.log.debug(`FD: ${member.address} → down (was ${member.status}); holding at unreachable ${holder}`);
    this.updateMember(member.withStatus('unreachable'));
  }

  /**
   * Say, once per parking, that the detector has given up on `member` and the
   * configured provider now decides its fate (#994).
   *
   * At info rather than the warn {@link reportParkedWithoutResolver} uses:
   * here something *will* decide, so there is nothing for the operator to do —
   * but the moment the detector handed a peer over is the one an incident
   * timeline needs, and the provider's own verdict may come many seconds later
   * (a stability window, a lease acquire).  Once per parking, not per tick:
   * {@link parkedForProvider} is cleared with the same edges as
   * {@link parkedWithoutResolver}.
   */
  private reportParkedForProvider(member: Member): void {
    const key = member.address.toString();
    if (this.parkedForProvider.has(key)) return;
    this.parkedForProvider.add(key);
    this.log.info(
      `${member.address} parked at unreachable (failure detector: silent past down-after; was ${member.status}) — `
        + 'the downing provider decides whether it is removed',
    );
  }

  /**
   * Say, once per parking, that nothing is going to remove `member` (#1426).
   *
   * At warn because it is the opt-out's one visible cost: with no strategy
   * and auto-down off, a crashed node stays a member indefinitely, and the
   * operator who has to act is told which node, which two keys put the
   * cluster in this state, and the three ways out.  Not repeated per tick —
   * see {@link parkedWithoutResolver}.
   */
  private reportParkedWithoutResolver(member: Member): void {
    const key = member.address.toString();
    if (this.parkedWithoutResolver.has(key)) return;
    this.parkedWithoutResolver.add(key);
    const { cluster: clusterKeys, management: managementKeys } = ConfigKeys;
    this.log.warn(
      `FD: ${member.address} was declared down by the failure detector and is parked at unreachable; `
        + 'nothing will remove it — no split-brain strategy is configured '
        + `(${clusterKeys.splitBrainResolver.activeStrategy} = off) and `
        + `${clusterKeys.failureDetector.autoDown} is off.  If the node is gone, remove it with `
        + `Cluster.down(address) or POST /cluster/down (${managementKeys.enableDownEndpoint} = on), `
        + 'or configure a strategy.',
    );
  }

  /**
   * Fold one detector verdict into {@link reachability} and emit
   * {@link ReachabilityChanged} when it moved (#161).
   *
   * Transition-only, and silent on a peer that has been healthy since this node
   * first saw it: a subscriber wants the edges, and announcing "still fine" for
   * every member on every tick would bury them.
   */
  private trackReachability(member: Member, decision: FailureDecision): void {
    const key = member.address.toString();
    // A downed or tombstoned peer has had its detector sample forgotten, and
    // `decide` answers `'healthy'` for an address it has no sample for — so
    // without this the eviction itself would read as a recovery.
    if (member.status === 'down' || member.status === 'removed') {
      this.reachability.delete(key);
      return;
    }
    const reachable = decision === 'healthy';
    const previous = this.reachability.get(key);
    if (previous === reachable) return;
    this.reachability.set(key, reachable);
    // This node's own detector now holds the member unreachable, so any mark
    // on it is this node's observation too, from here until it is cleared —
    // not a peer's word to be waited out (#1828).  Kept rather than read off
    // the detector at the heartbeat: by the time the heartbeat that should
    // clear the mark arrives, the detector has heard the member again, and a
    // node whose mark first arrived through gossip held its own verdict as a
    // stranger's for a whole stable-after.  After a partition healed, every
    // node on the far side did that at once, nobody cleared the mark, and the
    // cluster disagreed about who was up for that long — a node that saw its
    // peers unreachable hosted a singleton beside the agreed one.
    if (!reachable) this.unreachableOnPeerWordSince.delete(key);
    if (previous === undefined && reachable) return;
    // At info, and here rather than at the status write: this is the edge of
    // this node's own verdict, so it is logged once per change however many
    // ticks the silence lasts — while the `unreachable` status can be rewritten
    // by gossip from a peer that hears the member fine and re-marked here on
    // the next tick, which would make a status-keyed line repeat at the
    // heartbeat cadence (#994).
    if (reachable) {
      this.log.info(`${member.address} marked reachable (failure detector: heard from it again)`);
    } else {
      const reason = decision === 'down' ? 'silent past down-after' : 'heartbeat timeout';
      this.log.info(`${member.address} marked unreachable (failure detector: ${reason})`);
    }
    this.emit(new ReachabilityChanged(member.address, reachable));
  }

  /**
   * Build a `ClusterPartitionView` from the current member set and
   * ask the configured `DowningProvider` to decide which addresses
   * (if any) need to be force-downed.  Debounces by the JSON shape of
   * the unreachable set + member view so a steady-state cluster
   * doesn't re-invoke the provider on every tick.
   *
   * In front of that sits the **stability window** (#839): the provider is not
   * asked at all until the view has held still for `stableAfterMs`.  Every
   * bundled strategy is a pure function of one view, so a view read mid-churn
   * — half the peers already `unreachable`, the rest about to be — produces a
   * verdict about a cluster that existed at no instant.  The window is what
   * makes a decision be about a settled fact.
   *
   * …with a ceiling on it, because a window with none is not a careful version
   * of arbitration but the absence of it: the fingerprint covers every
   * member's status, so any join, leave or transition anywhere restarts the
   * window, and a deployment whose membership moves more often than
   * `stable-after` would never arbitrate a partition at all.  Once one peer
   * has been continuously unreachable for `unreachableArbitrationDeadlineMs`,
   * that peer's silence is a settled fact whatever else is moving, and the
   * provider is consulted on it.
   *
   * No new timer: this method is already called from `failureDetectionTick`,
   * so the clock is `failureDetector.interval` and the window's resolution is
   * one heartbeat cadence (500 ms shipped).  That is invisible at the shipped
   * 20 s window and worth knowing at a 200 ms one.  The time is read once
   * per tick and handed to all three window calls, so one tick cannot be
   * measured against two different instants.
   *
   * It is read from `system.clock`, the clock the failure detector beside it
   * already uses (#1424).  On the wall clock the detector's verdicts arrived in
   * virtual time under a `ManualScheduler` while the window never opened, so a
   * spec on a virtual clock could not exercise a downing strategy at all.
   */
  private evaluateDowning(): void {
    if (!this.downing) return;
    const allMembers = Array.from(this.members.values());
    const unreachable = new Set<string>(
      allMembers.filter((member) => member.status === 'unreachable').map((member) => member.address.toString()),
    );
    // Cheap fingerprint — re-evaluate only when membership or
    // reachability shifts.  The fingerprint includes statuses so a
    // change like "leaving → unreachable" also triggers a re-check.
    const fingerprint = allMembers
      .map((member) => `${member.address.toString()}:${member.status}`)
      .sort()
      .join('|');
    this.appliedDecision.observe(fingerprint);
    const now = this.system.clock.now();
    const settled = this.stabilityWindow.observe(fingerprint, unreachable, now);
    if (!settled && !this.everyPeerRefuses(allMembers)) {
      // Escalation is asked first: stopping a cluster that cannot converge at
      // all outranks arbitrating one peer inside it, and the ceiling below
      // would otherwise put the provider in front of a switch an operator
      // turned on precisely to bypass every strategy.
      const unstableForMs = this.stabilityWindow.takeEscalation(unreachable, now);
      if (unstableForMs !== null) {
        this.downAllBecauseUnstable(unstableForMs, allMembers, unreachable, fingerprint);
        return;
      }
      if (!this.stabilityWindow.hasOutlastedChurn(now)) return;
    }
    // Debounce only when an evaluation on this very view produced an applied
    // decision.  Strategies that need multiple ticks to converge (e.g.
    // `LeaseMajority` with an in-flight `acquire()`) return an empty set on
    // the first call and a real decision on a later call WITH THE SAME
    // FINGERPRINT — an empty answer records nothing, so they are asked again.
    if (this.appliedDecision.covers(fingerprint)) {
      this.log.debug(`downing: a decision was already applied on this view; not asking again [${fingerprint}]`);
      return;
    }
    // Members this node downed earlier in the same partition count again, so
    // a peer detected later than `stable-after` after the first is judged
    // against the denominator the first decision was (#1807).
    this.downedInThisPartition.prune(now, this.tombstoneTtlMs);
    const view: ClusterPartitionView = this.downedInThisPartition.widen(
      { allMembers, unreachable, self: this.selfAddress },
      (peer) => this.failureDetector.lastSeen(peer).toNullable() ?? undefined,
    );
    let toDown: ReadonlySet<string>;
    try {
      toDown = this.downing.decide(view);
    } catch (err) {
      this.log.warn(`downing provider threw — treating as no decision`, err);
      return;
    }
    if (toDown.size === 0) return;
    this.applyDowningDecision(toDown, fingerprint);
  }

  /**
   * `down-all-when-unstable` has fired: stop the whole cluster, self included,
   * because the view never once held still for `stableAfterMs` across a run of
   * changes longer than `unstableEscalationDeadlineMs` (#839).
   *
   * Whether it fires is {@link StabilityWindow.takeEscalation}'s decision,
   * which also consumes the run so this announces itself exactly once; what
   * remains here is the announcement and the decision, because both need the
   * cluster's own log and member map.
   *
   * Announced at `warn` with the span and the member count.  An operator who
   * finds a cluster gone has to be able to find the line that says a timer did
   * it, not a strategy.
   */
  private downAllBecauseUnstable(
    unstableForMs: number,
    allMembers: readonly Member[],
    unreachable: ReadonlySet<string>,
    fingerprint: string,
  ): void {
    this.log.warn(
      `${ConfigKeys.cluster.splitBrainResolver.downAllWhenUnstable} is on and the membership `
        + `view has not held still for ${this.stableAfterMs} ms at any point in the last `
        + `${unstableForMs} ms, with ${unreachable.size} member(s) still unreachable — downing `
        + `all ${allMembers.length} member(s), this node included. No strategy was consulted: `
        + 'a view this unsettled is not evidence any of them could decide on.',
    );
    this.applyDowningDecision(new Set(allMembers.map((member) => member.address.toString())), fingerprint);
  }

  /**
   * Force-down every address in a decision — the one place a downing verdict
   * is turned into membership changes, whether it came from the provider or
   * from the unstable-escalation path.
   *
   * A decision that includes this node makes it leave, and with
   * {@link runCoordinatedShutdownWhenDown} on also run the coordinated-shutdown
   * pipeline with `ClusterDowningReason` (#1456) — see
   * {@link leaveAfterDowningSelf}, which ends in `SelfRemoved`.  This node's
   * own verdict is the whole of that trigger: a downing a *peer* decides about
   * this node is refused at the merge, so it never arrives here.  A node the
   * peers removed learns of it as a `membership-refused` answer to its
   * heartbeats, parks those peers, and comes here through its own provider
   * (#940).
   */
  private applyDowningDecision(toDown: ReadonlySet<string>, fingerprint: string): void {
    this.appliedDecision.record(fingerprint);
    const selfKey = this.selfAddress.toString();
    const downsSelf = toDown.has(selfKey);
    for (const key of toDown) {
      // Self gets handled via `leave()` below — it gossips a Leaving
      // notice to peers + drains the transport cleanly, which is
      // strictly better than just deleting ourselves out of our own
      // member map.
      if (key === selfKey) continue;
      const member = this.members.get(key);
      if (!member) continue;
      if (member.status === 'down' || member.status === 'removed') continue;
      const downed = member.withStatus('down');
      this.downedInThisPartition.record(downed, this.system.clock.now());
      // Announces `MemberDown` itself — see `emitStatusTransition` (#1428).
      this.updateMember(downed);
      // Tombstone (don't delete) so later gossip from peers that
      // haven't seen the force-down can't resurrect this address.
      // `removedAt` lets `tombstonePruneTick` reclaim the entry
      // after `tombstoneTtlMs` (#75).
      const removed = this.tombstoneOf(downed);
      this.setMember(removed);
      this.emit(new MemberRemoved(removed));
    }
    if (downsSelf) this.leaveAfterDowningSelf();
  }

  /**
   * The downing provider takes this node out between decisions, through the
   * binding `DowningProvider.bindSelfDown` hands it — `LeaseMajority` whose
   * applied win lost its lease (#1660).  The same route as a decision naming
   * this node, announced at warn with the provider's reason.  A node that has
   * already left, or never joined, has nothing to leave.
   */
  private onProviderDownsSelf(reason: string): void {
    if (!this.started) return;
    this.log.warn(`downing: the provider took this node out — ${reason}`);
    this.leaveAfterDowningSelf();
  }

  /**
   * The self-down half of {@link applyDowningDecision}: leave, then — with
   * {@link runCoordinatedShutdownWhenDown} on — run the pipeline (#1456).
   *
   * {@link leaveAtOnce} goes first because its synchronous departure is what
   * stops this node acting as a member: self moves to `leaving`, the reachable
   * peers are told, gossip and heartbeats stop, and the pipeline's
   * `cluster-leave` task is dropped, so the run cannot leave a second time.  The
   * run then starts beside the rest of the leave — the transport closing, the
   * sharding stopping — rather than behind it, and not behind a hand-off
   * either: the peers that downed this node do not wait for one.  A leave that
   * rejects, or never settles, must not be what keeps this
   * node's actors running: they are the second writer the decision exists to
   * stop.  `run()` is idempotent, so a run already under way, from a signal
   * or an operator, is joined rather than doubled, and
   * `coordinated-shutdown.terminate-actor-system` and `exit-process` still
   * decide what the run ends in.
   */
  private leaveAfterDowningSelf(): void {
    const firstLeave = this.started;
    void this.leaveAtOnce().catch((e) => this.log.warn(`self-leave after downing decision failed`, e));
    // The departure ran synchronously, so self is `leaving` and nothing here
    // speaks for this node any more.  The peers that decided the same thing
    // have tombstoned it; this node's own record follows, which is what
    // announces `MemberRemoved` and `SelfRemoved` for it (#940).
    if (firstLeave) this.markSelfRemoved();
    if (!this.runCoordinatedShutdownWhenDown) return;
    // At warn, like the escalation's own announcement: an operator who finds
    // this node gone has to be able to find the line that says its own
    // verdict, and not a signal, stopped it.
    this.log.warn(
      `${ConfigKeys.cluster.runCoordinatedShutdownWhenDown} is on and this node's own downing decision `
        + 'removed it — running the coordinated-shutdown pipeline with ClusterDowningReason',
    );
    void this.system
      .extension(CoordinatedShutdownId)
      .run(ClusterDowningReason.instance)
      .catch((e: unknown) =>
        this.log.error('the coordinated-shutdown pipeline this node started after downing itself halted', e),
      );
  }

  /**
   * Move this node's own record to `removed` once its own downing decision has
   * taken it out, announcing `MemberRemoved` and `SelfRemoved` (#940).
   *
   * The one place the real `Cluster` emits `SelfRemoved`.  It was declared,
   * exported, mapped by the DevTools tap and emitted by `MockCluster`, and
   * unreachable here: the self record went no further than `leaving`, so the
   * documented "stop when the cluster evicts me" handler never ran.  Only the
   * downing route ends here; a graceful {@link leave} still stops at `leaving`.
   */
  private markSelfRemoved(): void {
    const me = this.members.get(this.selfAddress.toString());
    if (me === undefined || me.status === 'removed') return;
    // Announces `MemberRemoved` and `SelfRemoved` itself — see
    // `emitStatusTransition` and `statusEventsOf` (#1428).
    this.updateMember(me.withRemoved(this.system.clock.now()));
  }

  /**
   * Whether `from` is allowed to make this claim.
   *
   * Gossip is epidemic — A learns about C from B — so "only C may speak for C"
   * cannot be the rule without ending convergence.  What was missing was any
   * rule at all: the merge was decided purely by version magnitude, and
   * versions are seeded from `Date.now()`, so an attacker could always pick a
   * winning number and rewrite any member's status, **including the receiving
   * node's own** (#562).
   *
   * Two rules, chosen to close that without touching how the cluster
   * converges:
   *
   * 1. **Nobody downgrades us.** A record about `selfAddress` is refused,
   *    with one exception: promotion out of `joining`/`weakly-up` into `up`.
   *    That one has to come from outside — it is the *leader's* decision, and
   *    a node cannot promote itself — so refusing it outright leaves every
   *    joining node stuck in `joining` forever. Every other claim about our
   *    own record is refused, which is what closes the exploit: it set our
   *    record to `removed`, and no version is high enough to earn that right.
   *    Accepting a forged promotion costs nothing, because a node that is
   *    `joining` is already trying to become `up`.
   * 2. **Third-party claims need a sender with standing.** Asserting something
   *    about *another* node requires the connection's peer to be a member this
   *    node already considers active. A sender may always assert its own
   *    record — that is the join announcement, and refusing it would mean no
   *    node could ever join.
   *
   * Rule 2 deliberately keys on the connection, not on `message.from`: a
   * payload field is the one thing an attacker fully controls.
   *
   * **What this is not.** It does not make an unauthenticated peer harmless.
   * `hello` carries no credential, so an attacker can announce itself, wait to
   * be promoted, and then satisfy rule 2. Closing that needs the handshake
   * bound to the TLS peer certificate — tracked separately. What these rules
   * do is remove the free-for-all: a claim now needs standing this node
   * granted, rather than a large number.
   *
   * **What it deliberately leaves alone:** `unreachable` still merges from
   * third parties. Unreachability is inherently a third-party observation —
   * "I cannot reach C" — and every peer must converge on the same view before
   * a downing provider decides. Refusing those claims would leave each node
   * with only its own reachability picture, and `KeepMajority` would compute a
   * different answer on every node.
   */
  private maySpeakFor(
    from: NodeAddress,
    senderStatus: MemberStatus | undefined,
    subject: NodeAddress,
    incomingStatus: MemberStatus,
  ): boolean {
    if (subject.equals(this.selfAddress)) {
      if (this.isOwnPromotion(incomingStatus)) return true;
      // A peer echoing the status we already hold is the ordinary content of
      // every round, not an event: our own record travels back to us in each
      // frame, and refusing it changes nothing the version comparison in
      // `mergeMember` would not have dropped anyway.  Logged, it is one WARN
      // per gossip interval per peer describing a healthy cluster — which is
      // how it came to be read as the cause of a failure that lay elsewhere.
      //
      // A peer that *contradicts* us is the #562 case and still surfaces, but
      // through `refusalCounts` like every other guard on this path: one line
      // and one counter increment per frame rather than per record (#131).
      if (incomingStatus !== this.members.get(this.selfAddress.toString())?.status) {
        this.refusalCounts['self-claim']++;
      }
      return false;
    }
    if (subject.equals(from)) return true; // a node announcing itself
    if (senderStatus === 'up' || senderStatus === 'weakly-up' || senderStatus === 'leaving') return true;
    this.log.debug(
      `merge: ignoring ${from}'s claim about ${subject} — sender is ` + `${senderStatus ?? 'not a member'}, not an active one`,
    );
    return false;
  }

  /**
   * The one transition on our own record that legitimately originates
   * elsewhere: the leader moving us out of `joining`/`weakly-up` into `up`
   * (see the promotion loop in `onGossip`).  Anything else about us — and in
   * particular any downgrade — we decide ourselves.
   */
  private isOwnPromotion(incomingStatus: MemberStatus): boolean {
    if (incomingStatus !== 'up') return false;
    const current = this.members.get(this.selfAddress.toString())?.status;
    return current === 'joining' || current === 'weakly-up';
  }

  /**
   * How far ahead of this node's wall-clock a gossiped member version may be
   * (#114).
   *
   * **What a far-future version buys.**  Versions are seeded from `Date.now()`
   * and bumped by 1 per status change, so in normal operation they track the
   * owner's own clock.  Nothing capped them at first, and a peer gossiping
   * `version: Number.MAX_SAFE_INTEGER` for any target won the merge and then
   * beat every legitimate update from that target forever — `MAX_SAFE_INTEGER
   * + 1` rounds back to itself in JS, so not even a fresh start-from-zero
   * re-incarnation could escape.  That is the coarse form.  The fine form is
   * that "highest version wins" also decides what happens the *first* time an
   * address is mentioned at all.  {@link maySpeakFor} waves a
   * self-announcement through unconditionally
   * (`subject.equals(from)`), because refusing it would mean no node could
   * ever join and the `hello` frame carries no credential to check it against
   * (#562, #912).  So a stranger can announce itself under an address that is
   * *about* to exist — the next pod of a StatefulSet, a node being replaced —
   * date it far ahead, attach roles of its own choosing, and drop the
   * connection.  The squat outlives it: `onGossip`'s promotion loop lifts
   * anything `joining` to `up` on the next leader tick, so the phantom enters
   * the active set carrying **the attacker's roles** — and roles are what
   * routing, sharding placement, singleton hosting and downing quorums are
   * computed from.  The real node, when it finally starts, seeds its version
   * from its own clock, which is lower, so the monotonicity check in
   * {@link mergeMember} drops its record and the phantom stays.
   *
   * **Why there is one cap and not two.**  This began as a pair: a generous
   * 24 h bound on every merge, and a tight one on the branch that *introduces*
   * an address, on the reasoning that refusing a record for an address already
   * on file freezes a member the cluster is using, while a first sighting has
   * nothing to freeze.  The split does not survive contact, because "already
   * on file" is a property of a map the sender has just written to:
   *
   * - Two records for the same address **in one frame**.  `mergeMember` reads
   *   `members.get(…)` per record, so the first creates the entry under the
   *   tight cap and the second — same frame, same peer — is an update and got
   *   the wide one.
   * - A frame with **no member records at all**.  `onGossip` used to end with
   *   a door that filed the frame's self-declared `from` by itself, so the
   *   next frame was an update too.  That door made a refusal cost one gossip
   *   round rather than being permanent, and the same property was the way
   *   around the cap.  It is gone (#939): a sender is introduced only by its
   *   own record, under this same cap.
   *
   * Any rule that lets a record *earn* the wide cap fails the same way, one
   * step later: without per-node credentials every step of the earning is
   * attacker-producible — pass the tight cap once, wait any interval, open a
   * second connection, get promoted and then speak as a third party.  So the
   * wide bound is not reachable from gossip at all any more.  It survives on
   * {@link MAX_WALL_CLOCK_SKEW_MS}, guarding the fields that are timestamps
   * rather than versions.
   *
   * **Why the default is minutes rather than seconds.**  A legitimate version
   * is the announcing node's wall-clock, so this is a clock-skew budget.  Five
   * minutes is the long-standing convention for exactly that judgement
   * (Kerberos has used it as its skew tolerance for decades), and the regimes
   * either side of it are far apart: an NTP-disciplined host sits milliseconds
   * from true, a host that never synced at all is hours out.
   *
   * **What a refusal costs.**  It is exclusion, and it is durable: a node
   * whose clock runs more than `maxVersionSkewMs` ahead of this one is not
   * filed at all — its own record is the only thing that could introduce it,
   * and that is the record refused — so it stays out, with the per-frame
   * `version-skew` WARN naming the cap on the receiving side, until its clock
   * comes back inside the budget.  Before #939 the sender door still filed it,
   * role-less, and before the single cap its second frame reversed the
   * verdict; neither softening is left.
   * Deployments whose clocks are known to run loose raise the knob.
   */
  private admitsVersion(incoming: Member): boolean {
    const maxAcceptableVersion = Date.now() + this.maxVersionSkewMs;
    if (Number.isFinite(incoming.version) && incoming.version <= maxAcceptableVersion) return true;
    this.refusalCounts['version-skew']++;
    return false;
  }

  /**
   * Whether the member map has room for the record `incoming` is about to
   * become, given whatever `existing` occupies today (#138).
   *
   * The map was unbounded, and every path that wrote to it set
   * unconditionally.  The other guards in front of the merge decide whether a
   * *claim* is believable; none of them bounds how *many* believable claims one
   * peer may make.  `maySpeakFor` waves a self-announcement through by design —
   * refusing it would mean no node could ever join — so a peer that opens a
   * connection per address, or one active peer asserting third-party records,
   * allocated an entry per name for free.
   *
   * **Why there are two caps.**  The obvious reading of the attack is "flood
   * phantom members", and that half sticks as well.  A phantom in `up` /
   * `joining` / `unreachable` is a member the failure detector watches from the
   * moment it is merged, and nothing ever heartbeats for it, so the detector
   * declares it `down` — both implementations do, φ measuring the silence from
   * registration.  Under the default `failure-detector.auto-down = on` that
   * verdict moves it to a tombstone, `downAfterMs` after the attacker stops
   * feeding it, which frees its live slot (#1834).  With a strategy configured or auto-down off it is parked
   * at `unreachable` like any silent peer instead, and holds a live slot until
   * a strategy or an operator removes it (#1426).  A
   * record gossiped as `removed` is watched by nothing at all, so only
   * {@link ClusterOptionsType.tombstoneTtlMs} reclaims it, a day later.  Two
   * residues with two lifetimes, so two separate numbers rather than one —
   * and `maxMembers` is the whole bound on the live one.
   *
   * **Why the question is about the transition, not the record.**  Capping only
   * *creation* left the two caps trading headroom with each other, and the
   * exchange rate was free: a `removed` record admitted under the tombstone cap
   * and then re-incarnated as `up` moved an entry out of the tombstone bucket
   * **without giving up a map slot**, so the next block of tombstones was
   * admitted too.  Alternating the two floods grew `members` without bound —
   * `maxMembers` and `maxTombstones` were both respected at every individual
   * step.  The live→tombstone direction is the mirror image of the same hole.
   * So a record that stays in its bucket is a free in-place update, and one
   * that changes bucket has to be admitted by the bucket it is moving into.
   *
   * **What "full" costs.**  A refused *tombstone* costs nothing when it would
   * have created an entry: it suppresses an address this node has no record of.
   * A refused *conversion* leaves the member live, where it is removed the way
   * any silent member is — by auto-down at `downAfterMs` under the default, by
   * a strategy, or by an operator, parked at `unreachable` until then.  A
   * refused *live* record costs one gossip round if it was legitimate, and the
   * operator has a WARN naming the cap.  Refusing the new entry rather than
   * evicting an old one is deliberate: eviction would let an attacker push real
   * members out, which is a strictly better exploit than the one being closed.
   *
   * Entries this node mints itself — self at startup, and the `removed`
   * tombstones written by `leave` / downing / {@link down} — never pass through
   * here.  They convert records this node authored, and capping its own
   * bookkeeping would be a liveness bug rather than a defence.
   */
  private admitsMember(incoming: Member, existing: Member | undefined): boolean {
    const wantsTombstone = incoming.status === 'removed';
    // Same bucket in and out: the entry is already counted, so nothing grows.
    if (existing !== undefined && (existing.status === 'removed') === wantsTombstone) return true;
    const cap = wantsTombstone ? this.maxTombstones : this.maxMembers;
    if (cap === 0) return true; // 0 = disabled
    const held = wantsTombstone ? this.tombstoneCount : this.members.size - this.tombstoneCount;
    if (held < cap) return true;
    this.refusalCounts['map-cap']++;
    return false;
  }

  private mergeMember(from: NodeAddress, senderStatus: MemberStatus | undefined, data: MemberData): void {
    const incoming = this.withLocalSelfIdentity(Member.fromData(data));

    if (!this.maySpeakFor(from, senderStatus, incoming.address, incoming.status)) return;

    // The same version bound whether the record creates an address or updates
    // one, because "does this address exist yet?" is a question about a map
    // the sender can write to first — see {@link admitsVersion}.  The refusal
    // is counted there and reported once per frame by `onGossip` rather than
    // logged per record.
    if (!this.admitsVersion(incoming)) return;

    // Reject expired tombstones from gossip — peers that haven't yet
    // pruned a long-dead address would otherwise resurrect it on
    // nodes that already pruned (#75).  Old nodes that pre-date the
    // `removedAt` field gossip without it; we treat such tombstones
    // as fresh (no age info ⇒ assume they need normal TTL) so a
    // mixed-version cluster still converges.
    // `removedAt` gets the same plausibility check as `version` above, and for
    // the same reason: it is a peer-supplied number that decides whether an
    // entry ages out.  Without it the age comparison fails *open* — with
    // `removedAt` at `Infinity` or `NaN`, `Date.now() - removedAt` is
    // `-Infinity` or `NaN`, neither of which is `>= ttl`, so the tombstone is
    // treated as fresh on every merge and never expires.  A far-future value
    // does the same via a negative age.  Since a tombstone suppresses its
    // address, an immortal one keeps that node from ever rejoining.
    if (incoming.status === 'removed' && incoming.removedAt !== undefined) {
      // Counted, not logged, for the same reason as the version cap above:
      // one frame can carry tens of thousands of these.
      const maxAcceptableRemovedAt = Date.now() + MAX_WALL_CLOCK_SKEW_MS;
      if (!Number.isFinite(incoming.removedAt) || incoming.removedAt > maxAcceptableRemovedAt) {
        this.refusalCounts['timestamp-skew']++;
        return;
      }
      const age = Date.now() - incoming.removedAt;
      if (age >= this.tombstoneTtlMs) {
        this.log.debug(
          `merge: dropping expired tombstone for ${incoming.address} ` + `(age ${age}ms ≥ ttl ${this.tombstoneTtlMs}ms)`,
        );
        return;
      }
    }
    const existing = this.members.get(incoming.address.toString());
    if (!existing) {
      // Last gate before the map grows — after every believability check, so a
      // record that was going to be dropped anyway never consumes cap headroom.
      if (!this.admitsMember(incoming, existing)) return;
      this.admitFirstSighting(incoming);
      return;
    }

    // Re-incarnation: a previously-removed (tombstoned) address can
    // be revived by a fresh start on the same `host:port`.  We
    // detect the new incarnation by its strictly higher base
    // version: each `Cluster.join` seeds its self-member with a
    // wall-clock-based epoch (see `_start`), so any state the new
    // node reports — directly via its initial gossip OR indirectly
    // via a peer that has already seen the rejoin — out-versions
    // the tombstone left over from its previous run.  Drop the
    // tombstone, treat the address as a fresh member, and emit the
    // matching status event so subscribers (ShardRegion, etc.)
    // re-allocate.  Without this branch, `mergeMember`'s strict
    // version monotonicity below would pin the address to
    // `removed` forever even though the higher version is the
    // newer truth.
    // The same run cannot come back (#940, #823).  Its version is its own to
    // choose — a stalled process that resumes, or anyone replaying its records,
    // can restamp it past the tombstone — but its incarnation is the identity
    // of the process the cluster removed, and only a restart mints a new one.
    // Cluster wire v2 carries the incarnation on every address, so this is the
    // refusal the tombstone could not make while a version was all it had.
    if (existing.status === 'removed' && this.isSameRun(existing, incoming)) {
      this.refusalCounts['removed-run'] += 1;
      return;
    }
    if (existing.status === 'removed' && incoming.version > existing.version) {
      // A revival vacates the tombstone bucket and occupies a live slot, so it
      // is the live cap's call — without this the two caps traded headroom for
      // free and the map grew past both (#138).
      if (!this.admitsMember(incoming, existing)) return;
      this.log.debug(
        `merge: ${incoming.address} re-incarnation (was removed v${existing.version}, now ${incoming.status} v${incoming.version})`,
      );
      this.admitFirstSighting(incoming);
      return;
    }

    if (
      incoming.version < existing.version
      || (incoming.version === existing.version && !this.winsEqualVersionTie(existing, incoming))
    ) {
      // Ignored for membership — but the overlays still land, or a claim
      // published after a member's last status change would never spread
      // (#1358, #844), and a label a previous-release relay stripped would
      // never come back (#843).  `from` goes to the two lanes that decide who
      // may *restate* a value, which is a question the identity lane does not
      // have, being fill-only.
      this.adoptStorageIdentities(existing, incoming);
      this.adoptConfigurationFacts(from, existing, incoming);
      this.adoptAppVersion(from, existing, incoming);
      return;
    }
    // The mirror of the revival check: a live member gossiped as `removed`
    // moves into the tombstone bucket, which frees a live slot for the next
    // flood while keeping the map entry.  Refused when the bucket is full; the
    // member then stays live and goes the way any silent member does — removed
    // by auto-down at down-after, or parked at `unreachable` until a strategy or
    // an operator removes it (#138, #1426).
    if (!this.admitsMember(incoming, existing)) return;
    if (this.isRestartOf(existing, incoming)) {
      this.replaceIncarnation(existing, incoming);
      return;
    }
    if (existing.status !== incoming.status) {
      this.log.debug(
        `merge: ${incoming.address} ${existing.status}→${incoming.status} (v${existing.version}→v${incoming.version})`,
      );
    }
    this.setMember(incoming);
    this.noteUnreachableOnPeerWord(existing.status, incoming);
    this.checkStorageIdentityAgreement(incoming);
    this.checkConfigurationAgreement(incoming);
    this.emitStatusTransition(existing, incoming);
  }

  /**
   * Whether `incoming` beats `existing` at the same version — the tie-break
   * that makes {@link mergeMember} a total order (#935).
   *
   * Versions advance by one from each node's own wall-clock epoch, so two
   * observers deciding about one member in the same step produce the same
   * number for different statuses routinely.  Dropping every record that was
   * not strictly newer kept whichever reached a node first, and neither side
   * then had a reason to send anything newer: the views diverged for good.  A
   * tie-break converges only if every node applies the same one, so it may
   * depend on nothing but the two records.
   *
   * **The order is the member lifecycle** — {@link MEMBER_STATUSES} in
   * declaration order, `joining` < `weakly-up` < `up` < `unreachable` <
   * `leaving` < `down` < `removed` — and the record further along wins.  Each
   * step is the one that must not be lost to arrival order:
   *
   * - `up` over `joining` / `weakly-up`: the leader's promotion supersedes the
   *   member's own stand-in for it.  The member's `weaklyUpAfterMs` timer
   *   writes `weakly-up@E+1` while the leader, promoting the `joining@E` it
   *   holds, writes `up@E+1`; the member that kept its own record never
   *   emitted `SelfUp` (#1493, the first pair this resolved).
   * - `unreachable` over `up`: a suspicion is cleared by a *newer* reachable
   *   record, which the failure detector writes once heartbeats resume; lost
   *   to a tie, it would hide a member nothing can hear.
   * - `leaving` over every live status: a leave is the member's own decision
   *   and is never undone.
   * - `down`, then `removed`, over everything: a downing decision or a
   *   tombstone lost to a tie leaves one half of the cluster counting a member
   *   the other half has written off — the split a resolver exists to prevent.
   *
   * Only the status decides.  Within one address, two records at one version
   * and one status say the same thing about membership; the overlays they
   * carry (storage identities, configuration facts, app version) have lanes of
   * their own, which {@link mergeMember} feeds either way.
   *
   * It grants a sender no reach it lacked: whatever may be said at an equal
   * version could already be said at version + 1, and the guards in front —
   * {@link maySpeakFor} above all, which keeps this node's own record its own —
   * run before the comparison.
   */
  private winsEqualVersionTie(existing: Member, incoming: Member): boolean {
    return MEMBER_STATUSES.indexOf(incoming.status) > MEMBER_STATUSES.indexOf(existing.status);
  }

  /**
   * Store a record for an address this node holds no live entry for — a
   * first sighting, a revival over a tombstone, or the new incarnation
   * {@link replaceIncarnation} makes room for — and announce it joined.
   *
   * If the record arrives already past `joining` (common via gossip merging),
   * the matching status event follows the `MemberJoined`, so subscribers
   * (ShardRegion, etc.) re-allocate.
   *
   * This is the one route by which an address becomes a live member, so it is
   * where the failure detector's entry for it starts — and its silence clock
   * with it, at the receipt of the frame that carried the record (#1103).  The
   * address holds no entry from an earlier run by now: {@link setMember} and
   * {@link deleteMember} forget one as the member leaves the live set.  The
   * only entry `register` can find in place is a configured seed's, fed by
   * that seed's own frames since this node first dialled it, which is the
   * history worth keeping.  A record that arrives as a tombstone gets none.
   */
  private admitFirstSighting(incoming: Member): void {
    this.setMember(incoming);
    this.noteUnreachableOnPeerWord(undefined, incoming);
    this.checkStorageIdentityAgreement(incoming);
    this.checkConfigurationAgreement(incoming);
    if (incoming.status !== 'removed') this.failureDetector.register(incoming.address);
    this.emit(new MemberJoined(incoming));
    if (incoming.status !== 'joining') {
      this.emitStatusTransition(new Member(incoming.address, 'joining', 0), incoming);
    }
  }

  /**
   * Whether `incoming` is a *different process* at `existing`'s address — a
   * restart on the same `host:port` — rather than the same run's next record
   * (#940, #1426).
   *
   * Both incarnations have to be known.  A record without one comes from a
   * peer that predates the field, or through a relay of that version that
   * stripped it, and then a restart and a reconnect look alike: the frame does
   * not say which process wrote it.  Such a record keeps the silent
   * replacement every record had before, because ending a run on a guess
   * would terminate watches that are still alive.
   *
   * A terminal incoming record is not a restart either.  `down` or `removed`
   * about the address already announces the end through the ordinary
   * transition, whichever run it names — one `MemberDown` or `MemberRemoved`,
   * which also reaches the stored run's watchers, since death watch is keyed
   * on the slot.  Taken as a restart, the same record would be announced as
   * the stored run's removal, then a `MemberJoined` for a member that arrives
   * already gone, then the end a second time, and the slot's replay mark
   * would go at once instead of with its entry (#112).
   */
  /** Whether two records name the same run of an address — both incarnations known and equal. */
  private isSameRun(existing: Member, incoming: Member): boolean {
    const before = existing.address.incarnation;
    return before !== undefined && before === incoming.address.incarnation;
  }

  private isRestartOf(existing: Member, incoming: Member): boolean {
    if (incoming.status === 'down' || incoming.status === 'removed') return false;
    const before = existing.address.incarnation;
    const after = incoming.address.incarnation;
    return before !== undefined && after !== undefined && before !== after;
  }

  /**
   * A new incarnation replaces the record of the old one: end the old run on
   * this node first, then let the new one join (#1426).
   *
   * The merge used to swap the two records by version and say nothing about
   * the old run, so everything that reacts to a member *leaving* never heard
   * that it had.  Remote death watch is the sharp case — it terminates the
   * watchers of a node's actors on `MemberDown` / `MemberRemoved` only, so a
   * watcher of an actor on the crashed run waited for a `Terminated` that
   * never came, while the actor it watched was long gone with its process.
   * Under the shipped `auto-down = on` that was every restart faster than
   * `down-after`; under `auto-down = off` it was every restart of a parked
   * peer, whose record nothing else removes.
   *
   * So the old run leaves the way the detector's own removal makes a member
   * leave — `MemberDown` unless it was down already, the entry deleted with its
   * per-address state, the detector's history forgotten, `MemberRemoved` —
   * and the new run is then admitted like a first sighting: `MemberJoined`,
   * and its status event if it arrives past `joining`.  Deleting rather than
   * tombstoning is safe here, because the new run's record takes the key at a
   * higher version at once, so a stale copy of the old run gossiped back later
   * is out-versioned rather than revived.
   *
   * Nothing about *whether* the record is accepted changes: it passed
   * `maySpeakFor` and the version comparison exactly as before.  The
   * incarnation only decides what is announced, which is why an optional field
   * is enough to act on here when it would not be enough to refuse on
   * ({@link NodeAddress.incarnation}).
   */
  private replaceIncarnation(existing: Member, incoming: Member): void {
    this.log.info(
      `merge: ${incoming.address} restarted (incarnation ${existing.address.incarnation} → `
        + `${incoming.address.incarnation}); the previous one is removed before the new one joins`,
    );
    const downed = existing.withStatus('down');
    // Announces `MemberDown` itself, and nothing when the old run was already
    // down — see `emitStatusTransition` (#1428).
    this.updateMember(downed);
    this.deleteMember(existing.address.toString());
    // Transient, like the detector route's: only the event carries it.
    this.emit(new MemberRemoved(downed.withStatus('removed')));
    this.admitFirstSighting(incoming);
  }

  /**
   * A gossiped record *about this node* keeps this node's own address object,
   * incarnation included (#940).
   *
   * {@link maySpeakFor} already refuses every claim about `selfAddress` except
   * an own promotion, and a promotion is merged wholesale — the incoming
   * record's version, roles **and address** replace the local ones.  For the
   * three fields the string form is built from that is invisible, because they
   * had to match for the record to be about this node at all.  For the
   * incarnation it is not: a peer running the previous version sends none, and
   * a hostile one can send whatever it likes, so the self record's identifier
   * would be whatever the last peer to promote us happened to say.
   *
   * **The roles are the sharpest case (#1104).**  The promotion exception asks
   * nothing of the sender — it cannot, see {@link isOwnPromotion} — so while
   * this node is `joining` any stranger's single frame could promote it *with
   * roles of the stranger's choosing*.  Roles are what shard placement,
   * singleton hosting, routing and downing quorums are computed from, and the
   * node would then gossip the substituted set onward as its own.  They are
   * this node's configuration ({@link selfRoles}), fixed for the life of the
   * incarnation, so the local set is taken outright.  A genuine leader
   * promotes from the record this node gossiped and carries the same set, so
   * the substitution changes nothing for it.  `removedAt` is kept from the
   * local record for the same reason: the only status a claim about this node
   * may set is `up`, and a tombstone timestamp belongs to no `up` record.
   *
   * What a promotion carries is the status, and a **version** no more than
   * one step past the record this node holds (#1797).  Taken as sent, the
   * version was bounded only by the #114 skew cap ({@link admitsVersion},
   * `maxVersionSkewMs`), so a stranger could date this node's own record up
   * to five minutes ahead; the node gossiped it on as its own, and a restart
   * inside that window lost to the ghost, its new seed version below it.  A
   * genuine promotion is always the `withStatus` successor of a record this
   * node gossiped — `joining@E` → `up@E+1`, `weakly-up@E+1` → `up@E+2`, and
   * the #935 tie `weakly-up@E+1` against `up@E+1` stays a tie — so the clamp
   * takes nothing from it.  Peers that learn the record from this node
   * converge on the clamped version; a peer a stranger feeds directly holds
   * what the stranger sent, which is the third-party claim #114 bounds.
   *
   * Substituting the local address is the one incarnation comparison that needs
   * no distributed agreement, because it only ever discards a peer's claim in
   * favour of a fact this node owns.  It is not a refusal: the promotion still
   * lands, which is what keeps a node joining a cluster whose leader predates
   * the field.
   */
  private withLocalSelfIdentity(member: Member): Member {
    if (!member.address.equals(this.selfAddress)) return member;
    // The store identities get the same substitution as the incarnation, for
    // the same reason (#1358): they are a fact this node owns.  A leader
    // promoting us from a view that predates our publication would otherwise
    // merge a self record without them — wholesale, per the rule above — and
    // wipe what only this node can know.  Taken outright rather than with
    // `??`, and that half matters as much (#1104): a node that has resolved
    // nothing yet — no persistence, or a store still starting — would
    // otherwise store the promotion's claims as its own, and since
    // `memberDataForGossip` stamps only a defined snapshot, gossip them onward
    // too.  A peer with a real journal would then report a mismatch for a
    // database this node never named and spend its once-per-kind latch on it,
    // so the genuine divergence that came later would go unreported.  Nothing
    // is lost by refusing the fallback: an identity resolved after the
    // promotion goes through `publishStorageIdentity` and rides every outgoing
    // self record from then on.
    const ownIdentities = this.selfStorageIdentitiesSnapshot();
    // The configuration facts are the same kind of thing one field over
    // (#844): what this node resolved for itself, which no peer is in a
    // position to restate.  A promotion merged wholesale from a view that
    // predates our publication would otherwise wipe them from the stored self
    // record, so `selfMember`, `getMembers` and every membership event would
    // report this node as publishing nothing.  What it would NOT stop is the
    // publishing itself: `memberDataForGossip` stamps outgoing frames from
    // `selfConfigurationFacts`, never from the record, so the frames stay
    // correct either way.  Worth stating precisely rather than overclaiming —
    // the field is read by operators and by the DevTools tap, and a self
    // record that contradicts the frames the same node is sending is its own
    // kind of wrong.  Taken outright, like the identities above: the
    // constructor publishes the framework's own facts before the first frame,
    // so a fallback could only ever fill an empty set — `checked-paths` set to
    // nothing, or only to names the application has not published yet — with
    // a peer's, and those are claims this node never made.
    const ownFacts = this.selfConfigurationFactsSnapshot();
    // The app version is the plainest of the three (#843): fixed for the life
    // of this incarnation and known before the first frame, so a peer's record
    // about it is an echo of ours or wrong.  Taken outright rather than with
    // `??`, so a promotion cannot hand a node that states none a label either.
    const ownAppVersion = this.selfAppVersion;
    const local = this.members.get(this.selfAddress.toString());
    const ownRemovedAt = local?.removedAt;
    const version = local === undefined ? member.version : Math.min(member.version, local.version + 1);
    if (
      member.address.incarnation === this.selfAddress.incarnation
      && version === member.version
      && ownIdentities === member.storageIdentities
      && ownFacts === member.configurationFacts
      && ownAppVersion === member.appVersion
      && ownRemovedAt === member.removedAt
      && sameRoles(this.selfRoles, member.roles)
    ) {
      return member;
    }
    return new Member(
      this.selfAddress,
      member.status,
      version,
      this.selfRoles,
      ownRemovedAt,
      ownIdentities,
      ownFacts,
      ownAppVersion,
    );
  }

  /**
   * The `removed` record a local removal leaves for `member` — `leave`,
   * `down()`, a downing decision and auto-down alike (#1834).
   *
   * Stamped from the wall clock, not {@link ActorSystem.clock}: `removedAt`
   * travels in gossip, and every peer's merge and {@link tombstonePruneTick}
   * age it against their own `Date.now()`, so a stamp on a virtual clock would
   * read as a tombstone that expired long ago.
   */
  private tombstoneOf(member: Member): Member {
    return member.withRemoved(Date.now());
  }

  /**
   * The single write door into {@link members}, so {@link tombstoneCount}
   * cannot drift from the map it describes.  Every mutation goes through here
   * or {@link deleteMember} — a `this.members.set(…)` elsewhere would silently
   * un-cap the tombstone half of #138.
   *
   * Keyed by `address.toString()` like every other entry; the map has no other
   * key shape.
   *
   * It is also where a member's failure-detector entry ends when the member
   * becomes a tombstone, whichever route stored it — a local removal or a
   * gossiped `removed` record (#1103).  Nothing decides about a tombstone, and
   * an entry left behind would be what its revival inherits: `register` is a
   * no-op on an existing entry, so the new run would be judged on the old
   * run's silence and read `unreachable` on the first detection tick.
   */
  private setMember(member: Member): void {
    const key = member.address.toString();
    const previous = this.members.get(key);
    if (previous?.status === 'removed') this.tombstoneCount--;
    if (member.status === 'removed') this.tombstoneCount++;
    if (previous?.status === 'up') this.upCount--;
    if (member.status === 'up') this.upCount++;
    if (previous !== undefined) this.countStatus(previous.status, -1);
    this.countStatus(member.status, 1);
    this.members.set(key, member);
    if (member.status !== 'unreachable') this.unreachableOnPeerWordSince.delete(key);
    this.publishMembersUp();
    if (member.status === 'removed') {
      this.failureDetector.forget(member.address);
      // The verdict goes with the sample, in the same step: left until the
      // next tick it would be a reachability entry for a member that is gone,
      // and on a revival it would read as a recovery (#161, #1834).
      this.reachability.delete(key);
      // A refusal is about a peer this node can no longer count on; once the
      // peer is a tombstone itself there is nothing left to count on (#940).
      this.refusedBy.delete(key);
    }
  }

  /** The matching delete — see {@link setMember}. */
  private deleteMember(key: string): void {
    const previous = this.members.get(key);
    if (previous === undefined) return;
    if (previous.status === 'removed') this.tombstoneCount--;
    if (previous.status === 'up') this.upCount--;
    this.countStatus(previous.status, -1);
    this.members.delete(key);
    this.publishMembersUp();
    // Same key space, same lifetime.  A verdict left behind here would make the
    // address's next incarnation look like a peer that had recovered.
    this.reachability.delete(key);
    this.unreachableOnPeerWordSince.delete(key);
    // Likewise, or the next incarnation's parking would go unreported (#1426).
    this.parkedWithoutResolver.delete(key);
    this.parkedForProvider.delete(key);
    // Likewise: a refusal belongs to the run that sent it, and the address's
    // next incarnation has refused nothing (#940).
    this.refusedBy.delete(key);
    // Likewise: a high-water mark outliving its member would refuse the first
    // frames of the address's next incarnation, whose counter starts from its
    // own clock rather than from where the previous one left off (#112).
    this.acceptedGossipSequences.delete(key);
    this.gossipSenderClocks.delete(key);
    this.gossipSenderBudgets.delete(key);
    // Likewise, or the next incarnation would inherit this one's silence clock
    // and interval window (#1103).  A tombstone's entry already went in
    // `setMember`; this is the one for the routes that delete a live member.
    this.failureDetector.forget(previous.address);
  }

  private updateMember(next: Member): void {
    const key = next.address.toString();
    const prev = this.members.get(key);
    this.setMember(next);
    if (prev) this.emitStatusTransition(prev, next);
    else this.emit(new MemberJoined(next));
  }

  /**
   * Stock metric: the members-up gauge, set from the two write doors into
   * {@link members} so every route keeps it current — the changes this node
   * makes itself and the ones it learns through the gossip merge alike.  It
   * used to be set in {@link updateMember} only, so a member another node
   * promoted, marked unreachable or removed left the figure stale until this
   * node changed something of its own, and the runbook's
   * `changes(cluster_members_up[15m])` flapping query read a quiet cluster.
   * Single value per node — labels are deliberately empty because the gauge is
   * always the local view's snapshot.
   */
  private publishMembersUp(): void {
    const metrics = metricsOf(this.system);
    metrics.gauge('cluster_members_up', {}, { help: 'Number of cluster members currently in `up` state.' }).set(this.upCount);
    // One series per status, every status always present, so a member that
    // moved from `up` to `unreachable` shows as one down here and one up
    // there — which a partition does and a rolling restart does not (#1855).
    // No address label: that is unbounded over a cluster's life (#658).
    for (const status of MEMBER_STATUSES) {
      metrics
        .gauge('cluster_members', { status }, { help: 'Number of cluster members in each status, as this node sees them.' })
        .set(this.statusCounts.get(status) ?? 0);
    }
  }

  private countStatus(status: MemberStatus, delta: number): void {
    this.statusCounts.set(status, (this.statusCounts.get(status) ?? 0) + delta);
  }

  /**
   * Announce `prev → next` if the status moved — and for every change made
   * through {@link updateMember} or the gossip merge, this is the only
   * announcement (#1428).  A caller of {@link updateMember} does not emit the
   * status event again.
   *
   * Four of them did: the detector's `unreachable` and no-provider `down` arms,
   * an applied downing decision, and the operator's {@link down} each followed
   * {@link updateMember} with an explicit `MemberUnreachable` or `MemberDown`.
   * A transition this node observed therefore reached every subscriber twice,
   * while the same transition learned through gossip arrived once.  This is
   * the copy worth keeping, for three reasons:
   *
   * - the `'events'` replay is built from the same {@link statusEventsOf}, so
   *   an early subscriber and a late one are told the same thing;
   * - it runs before any listener can change the member map — the explicit
   *   `MemberUnreachable` re-read the map after the listeners had run, and a
   *   listener that downed the peer meanwhile was then told it was unreachable
   *   with status `removed`, after `MemberRemoved`;
   * - it precedes {@link maybeEmitLeaderChange}, so when the peer that went
   *   down was leading, `MemberDown` comes before the `LeaderChanged` it caused
   *   rather than on both sides of it.
   *
   * Two explicit emits beside {@link updateMember} are not duplicates and stay:
   * `MemberRemoved` on the eviction paths, because {@link setMember} and
   * {@link deleteMember} announce nothing, and `MemberReachable` on recovery,
   * a reachability event that no status maps to.
   */
  private emitStatusTransition(prev: Member, next: Member): void {
    if (prev.status === next.status) return;
    for (const event of this.statusEventsOf(next)) this.emit(event);
    this.maybeEmitLeaderChange();
  }

  /**
   * The events that announce `member` in the status it currently holds.
   *
   * Shared by {@link emitStatusTransition} and the `'events'` replay so that a
   * late subscriber is told the same thing an early one was — the replay used
   * to carry its own, shorter idea of which statuses were worth mentioning, and
   * the two drifted.  A match that computes a value, so the arms stay inline.
   *
   * `joining` yields nothing: it is the state every member starts in, and
   * `MemberJoined` has already said so.
   */
  private statusEventsOf(member: Member): ReadonlyArray<ClusterEvent> {
    const isSelf = member.address.equals(this.selfAddress);
    return match(member.status)
      .with('up', () => (isSelf ? [new MemberUp(member), new SelfUp(member)] : [new MemberUp(member)]))
      .with('weakly-up', () => [new MemberWeaklyUp(member)])
      .with('unreachable', () => [new MemberUnreachable(member)])
      .with('down', () => [new MemberDown(member)])
      .with('leaving', () => [new MemberLeft(member)])
      .with('removed', () => (isSelf ? [new MemberRemoved(member), new SelfRemoved(member)] : [new MemberRemoved(member)]))
      .with('joining', () => [])
      .exhaustive();
  }

  private maybeEmitLeaderChange(): void {
    const newLeader = this.leader();
    const prev = this.currentLeader;
    const changed =
      prev.isSome() !== newLeader.isSome()
      || (prev.isSome() && newLeader.isSome() && !prev.value.address.equals(newLeader.value.address));
    if (changed) {
      this.currentLeader = newLeader;
      const prevStr = prev.fold(
        () => 'none',
        (member) => member.address.toString(),
      );
      const nextStr = newLeader.fold(
        () => 'none',
        (member) => member.address.toString(),
      );
      this.log.info(`leader changed: ${prevStr} → ${nextStr}`);
      this.emit(new LeaderChanged(newLeader));
    }
  }

  /**
   * Publish one sample of this node's membership view (#842).
   *
   * Through {@link emit}, so it reaches `system.eventStream` *and* every
   * `Cluster.subscribe` listener the way every other cluster event does — and
   * node-locally, never on `cluster.eventStream`: that bus fans out to every
   * peer, and a per-node periodic sample there costs N frames per node per
   * interval to say what each node can already read locally.
   *
   * Recomputed from the public accessors rather than kept as counters, because
   * a counter maintained beside the member map is a second copy of the same
   * fact and this is the surface that would report it when the two disagree.
   */
  private publishStatsTick(): void {
    const members = this.getMembers();
    this.emit(
      new ClusterStatsPublished(
        members.length,
        this.upMembers().length,
        members.filter((member) => member.status === 'unreachable').length,
        this.leader(),
        this.selfAddress,
      ),
    );
  }

  /**
   * Publish to `system.eventStream`, then call every subscribed listener in
   * subscription order.
   *
   * Walks a copy of the registrations, because a listener may subscribe or
   * unsubscribe from inside its own callback (#1294).  Walking the live array
   * skipped the listener after one that left — the splice moved it into the
   * slot the loop had just passed — and handed a listener that joined
   * mid-dispatch the event in flight on top of its replay.  A copy alone
   * trades that for the opposite mistake, calling a listener once more after
   * its unsubscribe has returned, which is what the `subscribed` check is for.
   */
  private emit(event: ClusterEvent): void {
    this.system.eventStream.publish(event as object);
    for (const registration of [...this._listeners]) {
      if (!registration.subscribed) continue;
      try {
        registration.listener(event);
      } catch (e) {
        this.log.warn('listener threw', e);
      }
    }
  }

  /**
   * Drop tombstones whose `removedAt` exceeds `tombstoneTtlMs` (and
   * the `tombstoneMinRetentionMs` floor).  Each peer makes the same
   * decision on its local clock — with TTL ≫ gossip propagation lag,
   * peers prune within seconds of each other and stale-gossip
   * resurrection is filtered out by `mergeMember`'s "expired
   * tombstone" guard.  See #75 for the full rationale.
   *
   * Tombstones lacking `removedAt` (older nodes pre-dating the field)
   * are kept — we have no age info to compare against.  They drop
   * out naturally when those nodes are upgraded or restart.
   */
  private tombstonePruneTick(): void {
    const now = Date.now();
    const cutoff = Math.max(this.tombstoneTtlMs, this.tombstoneMinRetentionMs);
    let pruned = 0;
    for (const [key, member] of this.members) {
      if (member.status !== 'removed') continue;
      if (member.removedAt === undefined) continue;
      if (now - member.removedAt < cutoff) continue;
      this.deleteMember(key);
      pruned++;
    }
    if (pruned > 0) {
      this.log.debug(
        `tombstone prune: dropped ${pruned} expired entr${pruned === 1 ? 'y' : 'ies'} `
          + `(ttl=${this.tombstoneTtlMs}ms, minRetention=${this.tombstoneMinRetentionMs}ms)`,
      );
    }
  }
}

/**
 * Say out loud that nothing named this node's advertised address, and what was
 * used instead (#944).
 *
 * The failure this replaces was silent by construction: a node that gossiped a
 * wildcard produced no error, no warning and a member map of one, and the only
 * way to tell a cluster that had not converged *yet* from one that never would
 * was to know this defect existed.  So the derivation announces itself, and
 * the level splits on whether the answer can be dialled from another machine:
 * a value from the environment is a working address and reads as information,
 * where the loopback fallback means no peer off this host can reach this node
 * — fine for a development run, a silent outage for anything else.
 *
 * Emitted from `join` rather than the constructor because only `join` holds
 * both the options as written and the value derived from them; the constructor
 * receives one field and cannot tell which it is.
 */
/**
 * A `tls` or `requirePeerIdentity` set beside an injected transport is a
 * setting that would reach nothing: the caller built that transport, and its
 * TLS is whatever they gave it (#1854).  Refused rather than ignored.  Only
 * the explicit layer is judged — `actor-ts.remote.tls` describes the
 * transport the cluster builds, and an application that injects its own does
 * not have to unset the deployment's file to do so.
 */
function refuseTlsBesideInjectedTransport(options: ClusterOptionsType): void {
  if (options.transport == null) return;
  const field = options.tls !== undefined ? 'tls' : options.requirePeerIdentity !== undefined ? 'requirePeerIdentity' : null;
  if (field === null) return;
  throw new OptionsError(
    `ClusterOptions: ${field} configures the transport the cluster builds, but a transport was injected — `
      + 'give that transport its TLS where it is constructed, or drop the injected transport',
    'ClusterOptions',
    field,
    field === 'tls' ? options.tls : options.requirePeerIdentity,
  );
}

function reportDerivedAdvertisedHost(system: ActorSystem, options: ClusterOptionsType): void {
  // The advertised port, not the bound one — they are the same number unless
  // the deployment published a different one, and naming the wrong one in the
  // line that exists to say what peers should dial is worse than saying
  // nothing (#845).
  const advertised = `${options.advertisedHost}:${resolveAdvertisedPort(options)}`;
  const looked = ADVERTISED_HOST_ENV_VARS.join(', ');
  if (options.advertisedHost === DEFAULT_ADVERTISED_HOST) {
    system.log.warn(
      `cluster: nothing named this node's advertised address (no routable host, no `
        + `advertisedHost, none of ${looked}), so it will tell peers to dial ${advertised} — reachable from this `
        + `machine only. Set ClusterOptions.withAdvertisedHost(...), ${ConfigKeys.remote.tcp.advertisedHost}, `
        + 'or the CLUSTER_HOST / POD_IP env var before running more than one node.',
    );
    return;
  }
  system.log.info(
    `cluster: binding ${options.host}:${options.port} and advertising ${advertised}, `
      + `taken from the environment (${looked}) because the bind host is a wildcard.`,
  );
}

/**
 * Whether two configuration-fact records state exactly the same thing (#844).
 *
 * The steady state of gossip is a peer restating what it already said, once
 * per round, so `Cluster.adoptConfigurationFacts` asks this before writing:
 * the answer decides between no work at all and a member-map replacement plus
 * an agreement check.
 *
 * Own keys and an `Object.hasOwn` read, for the reason the sanitiser in
 * `Member.ts` gives at length: fact names come off the wire and `constructor`
 * is spellable under {@link CONFIGURATION_FACT_NAME_PATTERN}, so an unguarded
 * `incoming[name]` is answered by `Object.prototype` rather than by the
 * record.  Stated precisely rather than overclaimed: with the key counts
 * compared first and values constrained to strings, the answer would be right
 * even without the guard — a prototype member is a function and never equals a
 * string.  It is here so the comparison never reads through a prototype at
 * all, which is what keeps the property from depending on the value type
 * staying `string`, exactly as `Member.ts`'s `defineProperty` write does on
 * the other side.
 */
function sameConfigurationFacts(held: ConfigurationFactsData, incoming: ConfigurationFactsData): boolean {
  const names = Object.keys(held);
  if (names.length !== Object.keys(incoming).length) return false;
  for (const name of names) {
    if (!Object.hasOwn(incoming, name) || incoming[name] !== held[name]) return false;
  }
  return true;
}

/**
 * Whether `incoming` describes a different run of its address than the record
 * held for it: both name an incarnation, and the two differ (#843, #1752).
 *
 * A restart is a new incarnation at the same `host:port`, so both runs'
 * records share one key in the member map and `NodeAddress.equals` cannot
 * tell them apart.  A peer that has not heard of the restart keeps gossiping
 * the previous run's record — its tombstone, or the live record of a run that
 * crashed — and `mergeMember` hands it to the overlays beside the record.
 * Such a record says nothing about the held run, whoever relays it, so none
 * of the three overlays takes anything from it.  A record without an
 * incarnation, from a peer that predates the field, is not judged.
 */
function namesAnotherRun(held: Member, incoming: Member): boolean {
  const heldRun = held.address.incarnation;
  const statedRun = incoming.address.incarnation;
  return heldRun !== undefined && statedRun !== undefined && heldRun !== statedRun;
}

/** Whether two role sets hold the same names — order-blind, as roles are. */
function sameRoles(held: ReadonlySet<string>, incoming: ReadonlySet<string>): boolean {
  if (held.size !== incoming.size) return false;
  for (const role of held) if (!incoming.has(role)) return false;
  return true;
}

/** Helper — creates an InMemoryTransport for tests. */
export function inMemoryTransport(system: ActorSystem, host: string, port: number): Transport {
  return new InMemoryTransport(new NodeAddress(system.name, host, port));
}
