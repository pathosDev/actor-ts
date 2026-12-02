/**
 * The `cluster` stream (#204) — topology and membership history.
 *
 * Uses `cluster.subscribe`, not the event stream: only the direct
 * listener replays current state on subscribe, so a panel opened ten
 * minutes into a run still renders the cluster as it actually is
 * instead of waiting for the next membership change.
 *
 * Shard maps arrive through `ShardMapChanged`.  There is no way to
 * enumerate sharded types up front — the framework never registers them
 * centrally — so the tap learns each type the first time the
 * coordinator republishes it.  A freshly opened panel therefore shows
 * shards from the first republish onwards, which is at most one
 * coordinator tick away.  The event carries the region table alongside
 * the assignment map, so the panel renders both without having to read
 * the coordinator's DistributedData snapshot the way the management
 * endpoint does.
 */
import { SWEEP_INTERVAL_MS } from '../Constants.js';
import type { Cluster } from '../../cluster/Cluster.js';
import type { Member } from '../../cluster/Member.js';
import {
  ClusterFormed,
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
  ShardMapChanged,
  ShardRegionRegistered,
  ShardRegionRegistrationRefused,
  type ClusterEvent,
} from '../../cluster/ClusterEvents.js';
import { match, P } from 'ts-pattern';
import {
  clusterEventPayload,
  clusterSnapshotPayload,
  shardMapChangedPayload,
  type ClusterEventName,
  type ClusterMemberInfo,
  type DevToolsStreamId,
  type DevToolsStreamPayload,
  type ShardMapInfo,
} from '../protocol/index.js';
import type { ActorSystem } from '../../ActorSystem.js';
import type { Cancellable } from '../../Scheduler.js';
import type { DevToolsTap } from '../DevToolsServer.js';
import type { ClusterMembership } from '../internal/ClusterMembership.js';

/** Constructor of one of the member-carrying cluster events. */
type MemberEventClass = new (member: Member) => { readonly member: Member };

/** Constructor identity → wire name, for the structurally identical family. */
const MEMBER_EVENT_NAMES = new Map<MemberEventClass, ClusterEventName>([
  [SelfUp, 'self-up'],
  [SelfRemoved, 'self-removed'],
  [MemberJoined, 'member-joined'],
  [MemberUp, 'member-up'],
  [MemberWeaklyUp, 'member-weakly-up'],
  [MemberUnreachable, 'member-unreachable'],
  [MemberReachable, 'member-reachable'],
  [MemberDown, 'member-down'],
  [MemberLeft, 'member-left'],
  [MemberRemoved, 'member-removed'],
]);

export class ClusterTap implements DevToolsTap {
  readonly stream: DevToolsStreamId = 'cluster';

  private emit: ((payload: DevToolsStreamPayload) => void) | null = null;
  private unsubscribe: (() => void) | null = null;
  private sweeper: Cancellable | null = null;
  /** Latest shard map per sharded type, as learned from events. */
  private readonly shardMaps = new Map<string, ShardMapInfo>();
  constructor(
    private readonly cluster: Cluster,
    private readonly system: ActorSystem,
    /**
     * Shared with the overview.  Two memories of who is in the cluster
     * disagreed the moment a node left: this panel kept it listed while
     * the overview counted only the living.
     */
    private readonly membership: ClusterMembership,
  ) {}

  install(emit: (payload: DevToolsStreamPayload) => void): void {
    this.emit = emit;
    this.sweeper = this.system.scheduler.scheduleAtFixedRateFunction(SWEEP_INTERVAL_MS, SWEEP_INTERVAL_MS, () => this.sweep());
    // Snapshot replay, so the current membership arrives as one event this tap
    // discards rather than as a burst of member events it would forward to
    // every client (#161).  This used to be a `replaying` flag around the
    // subscribe call — correct only because the replay happens to be
    // synchronous, and silently wrong the day it stops being.
    this.unsubscribe = this.cluster.subscribe((event) => this.onClusterEvent(event), { replayMode: 'snapshot' });
  }

  uninstall(): void {
    this.sweeper?.cancel();
    this.sweeper = null;
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.emit = null;
  }

  snapshot(): ReadonlyArray<DevToolsStreamPayload> {
    return [this.currentSnapshot()];
  }

  /** Live membership, plus everyone recently in it. */
  private currentSnapshot(): DevToolsStreamPayload {
    const now = Date.now();
    return clusterSnapshotPayload(
      now,
      this.cluster.selfAddress.toString(),
      this.cluster.leader().fold(
        () => null as string | null,
        (m) => m.address.toString(),
      ),
      this.membership.members(now),
      [...this.shardMaps.values()],
    );
  }

  /** Re-state the list when a retained member ages out of it. */
  private sweep(): void {
    const before = this.membership.members().length;
    this.membership.refresh();
    if (this.membership.members().length !== before) this.emit?.(this.currentSnapshot());
  }

  private onClusterEvent(event: ClusterEvent): void {
    match(event)
      .with(P.instanceOf(LeaderChanged), (e) => this.onLeaderChanged(e))
      .with(P.instanceOf(ShardMapChanged), (e) => this.onShardMapChanged(e))
      .with(P.instanceOf(CurrentClusterState), () => this.onCurrentClusterState())
      .with(P.instanceOf(ReachabilityChanged), (e) => this.onReachabilityChanged(e))
      .with(P.union(P.instanceOf(ShardRegionRegistered), P.instanceOf(ShardRegionRegistrationRefused)), () =>
        this.onShardRegistrationEvent(),
      )
      .with(P.instanceOf(MemberConfigurationMismatch), () => this.onConfigurationMismatch())
      .with(P.instanceOf(ClusterStatsPublished), () => this.onStatsPublished())
      .with(P.instanceOf(ClusterFormed), () => this.onClusterFormed())
      .otherwise((e) => this.onMemberEvent(e));
  }

  /**
   * A periodic membership sample is not a membership change, and this panel
   * renders changes.  The same figures already reach the dashboard on
   * `StatsTap`'s own ticker, so forwarding them here would give one number two
   * periodic sources — which is how two views of one cluster start disagreeing
   * about it (#842).
   *
   * An explicit arm rather than a fall-through, for the reason
   * {@link onShardRegistrationEvent} states: `otherwise` leads to
   * {@link onMemberEvent}, whose whole contract is that every event it sees
   * carries a `member`, and this one has none.
   *
   * **The compiler cannot catch its absence, and that was measured.**  Deleting
   * this arm *and* dropping the type from the `Exclude` below compiles clean:
   * `ClusterStatsPublished` carries `leader: Option<Member>`, which makes it
   * structurally assignable to {@link LeaderChanged}, and `Exclude` works by
   * assignability — so the union member vanishes from `onMemberEvent`'s
   * parameter on its own and `event.member` never has to be explained.
   * Deleting the arm alone compiles clean as well, because `ts-pattern` narrows
   * what reaches `otherwise` by the same assignability.  At runtime it would
   * then reach {@link onUnknownEvent}, which used to be an empty method, so no
   * test could see the difference either; its report is what the stats test
   * and the cluster-event inventory now look for (#1502).
   *
   * The compiler guards one kind of fall-through only.  An event that carries
   * no `member` and is not structurally assignable to any class an earlier arm
   * takes — the two {@link onShardRegistrationEvent} handles are of that kind,
   * though they share `type` with {@link ShardMapChanged} — does not compile
   * once it reaches `otherwise`.  One that carries a `member`
   * ({@link MemberConfigurationMismatch}) or a `leader: Option<Member>` (this
   * one, and {@link CurrentClusterState}) always does.
   */
  private onStatsPublished(): void {
    /* not a membership change */
  }

  /**
   * A founding is recorded by the node's own formation memory and carries no
   * `member`; the membership change it goes with — this node coming up —
   * already arrived as a member event.  An explicit arm for the reason
   * {@link onShardRegistrationEvent} gives (#1549).
   */
  private onClusterFormed(): void {
    /* not a membership change */
  }

  /**
   * A configuration divergence carries a `member`, so without this arm it
   * would fall through to {@link onMemberEvent} with nothing at compile time to
   * stop it — to the type checker it is one more member event — and be
   * reported there as an event the tap has no arm for.  That is the wrong
   * report, for the reason {@link onShardRegistrationEvent} states: it is a
   * known event that no panel renders.  Of the tests, only the cluster-event
   * inventory notices this arm missing (#1502).  The membership is unchanged;
   * what diverged is what the two nodes are configured for, and there is no
   * configuration panel to say so in.
   */
  private onConfigurationMismatch(): void {
    /* not a membership change */
  }

  /**
   * The cluster panel renders membership, and a region's registration — taken
   * or refused — is not a membership change.  It says something about one
   * node's sharding, which the shard panel already reads from
   * `ShardMapChanged`.
   *
   * An explicit arm rather than letting these fall through: `otherwise` leads
   * to {@link onMemberEvent}, whose whole contract is that every event it sees
   * carries a `member`.  Falling through would have been handled at runtime by
   * the unknown-event path, which is the wrong report — these events are known,
   * they simply have no panel — and it would have typed `event.member` on
   * something that has none.
   */
  private onShardRegistrationEvent(): void {
    /* not a membership change */
  }

  /**
   * The ten member events are structurally identical — every one is
   * `{ member: Member }` — so neither TypeScript nor `ts-pattern` can
   * tell them apart in the union, and only the constructor identity
   * carries the distinction.  Hence a lookup rather than ten arms.
   */
  private onMemberEvent(
    event: Exclude<
      ClusterEvent,
      | LeaderChanged
      | ShardMapChanged
      | CurrentClusterState
      | ReachabilityChanged
      | ShardRegionRegistered
      | ShardRegionRegistrationRefused
      | MemberConfigurationMismatch
      | ClusterStatsPublished
      | ClusterFormed
    >,
  ): void {
    const name = MEMBER_EVENT_NAMES.get(event.constructor as MemberEventClass);
    if (name === undefined) {
      this.onUnknownEvent(event);
      return;
    }
    this.emit?.(clusterEventPayload(Date.now(), name, this.toMemberInfo(event.member)));
    // Membership moved, so re-state the whole list.  Events alone tell a
    // client what changed but not that a departed node is still being
    // remembered, which is the point of keeping it.
    this.emit?.(this.currentSnapshot());
  }

  private onLeaderChanged(event: LeaderChanged): void {
    const leader = event.leader.fold(
      () => null as string | null,
      (m) => m.address.toString(),
    );
    this.emit?.(clusterEventPayload(Date.now(), 'leader-changed', undefined, leader));
  }

  /**
   * The subscription's own replay.  Nothing to forward: no client is attached
   * when `install` runs, and every one that attaches later is handed the same
   * membership by {@link snapshot}, read from the cluster at that moment rather
   * than from whatever it looked like when the server started.
   */
  private onCurrentClusterState(): void {}

  /**
   * The serving node's failure detector gained or lost sight of a peer.
   *
   * Carried with the member so the panel has a subject to name, and because the
   * pair is the point: `status` is what the cluster agrees on, `reachable` is
   * what this node sees, and the two disagreeing is what a partition looks like
   * from inside one.
   */
  private onReachabilityChanged(event: ReachabilityChanged): void {
    const member = this.cluster.getMembers().find((candidate) => candidate.address.equals(event.address));
    this.emit?.(
      clusterEventPayload(
        Date.now(),
        'reachability-changed',
        member === undefined ? undefined : this.toMemberInfo(member),
        undefined,
        event.reachable,
      ),
    );
  }

  private onShardMapChanged(event: ShardMapChanged): void {
    const shardMap: ShardMapInfo = {
      typeName: event.type,
      leader: this.cluster.leader().fold(
        () => '',
        (m) => m.address.toString(),
      ),
      takenAtMs: Date.now(),
      regions: event.regions.map((region) => ({
        key: region.key,
        address: region.address,
        path: region.path,
        proxy: region.proxy,
        shardCount: region.shardCount,
      })),
      shardHome: [...event.shards].map(([shard, regionKey]) => ({ shard, regionKey })),
    };
    this.shardMaps.set(event.type, shardMap);
    this.emit?.(shardMapChangedPayload(Date.now(), shardMap));
  }

  /**
   * An event of this build's own union that no arm took.
   *
   * It cannot be a newer node's event: the tap listens through
   * `cluster.subscribe`, which only this process's `Cluster` feeds — its own
   * transitions, plus what sharding hands it through `_publishClusterEvent`.
   * So every call here is a union member this file has no arm for, a gap in
   * the tap rather than in the data, and an empty method is what kept that gap
   * invisible (#1502).  Debug, because a gap is a defect to be caught before
   * release rather than a condition an operator can act on.
   */
  private onUnknownEvent(event: ClusterEvent): void {
    this.system.log.debug(
      `[devtools] the cluster tap has no arm for ${event.constructor.name},` + ' so the cluster panel never saw it',
    );
  }

  private toMemberInfo(member: Member): ClusterMemberInfo {
    return {
      address: member.address.toString(),
      status: member.status,
      roles: [...member.roles],
      version: member.version,
      isSelf: member.address.equals(this.cluster.selfAddress),
      lastSeenAtMs: Date.now(),
      gone: false,
    };
  }
}
