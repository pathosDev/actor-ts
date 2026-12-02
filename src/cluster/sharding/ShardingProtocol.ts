import type { ActorRef } from '../../ActorRef.js';
import type { NodeAddress, NodeAddressData } from '../NodeAddress.js';

/**
 * Message types exchanged between ShardRegions and the ShardCoordinator.
 * They travel as plain actor messages (delivered locally or over the wire
 * as EnvelopeMessage.body) so the discriminator is a string `kind` property.
 */

export type RegisterRegion = {
  readonly kind: 'sharding.Register';
  readonly region: string; // full path of the sender region
  readonly node: NodeAddressData;
  readonly proxy: boolean;
  readonly hostedShards: number[]; // shards this region already hosts
  /**
   * The shard count this region hashes with.
   *
   * Routing is `hash(entityId) % numShards` computed independently on every
   * node, so two nodes that disagree place the *same* entity id in different
   * shards and each end up hosting a live instance of it — at different paths,
   * which is exactly why nothing collided and nothing warned (#633).  The
   * coordinator compares this against its own count and refuses the
   * registration outright rather than letting the split routing establish
   * itself.
   */
  readonly numShards: number;
  /**
   * The newest freshness token this region has seen per shard, as
   * `[shardId, token]` pairs (#1214) — see {@link HandOff.token}.
   *
   * A coordinator that has just taken over holds no record of the tokens its
   * predecessor issued, and a region refuses a `HandOff` whose token is not
   * newer than the last one it saw.  So the region says what it has seen, and
   * the coordinator issues above it: the regions are the only parties whose
   * view of the counter decides anything, and a new coordinator hears from each
   * of them — every region registers on the leader change — before it orders
   * one to give a shard up.
   *
   * Optional for reading only: a region of an earlier build sends none.
   */
  readonly shardTokens?: ReadonlyArray<readonly [number, number]>;
};

export type RegisterAcknowledgment = {
  readonly kind: 'sharding.RegisterAcknowledgment';
  readonly coordinator: string;
};

/**
 * Coordinator → region: your registration was rejected, here is why.
 *
 * A region registers asynchronously and retries, so a misconfiguration cannot
 * surface as a throw out of `ClusterSharding.start()` — the coordinator may
 * not even exist yet when that call returns.  This is the reply that carries
 * the verdict back to the node that got it wrong, where the region logs it at
 * error and stops re-registering until the coordinator moves.
 */
export type RegisterRefused = {
  readonly kind: 'sharding.RegisterRefused';
  readonly coordinator: string;
  /** The count the coordinator governs this type with. */
  readonly numShards: number;
  /** The count the refused registration claimed. */
  readonly regionNumShards: number;
};

/**
 * Coordinator → region: this coordinator holds no registration of yours —
 * register (#853, #849).
 *
 * A region registers off cluster events: its own start and every `MemberUp`,
 * `MemberRemoved` and `LeaderChanged`, plus a retry until it gets an answer.
 * A coordinator that loses its registry without any of those firing is left
 * with nobody to tell it what is there.  Three things do exactly that:
 *
 * - **a restart** — the coordinator's supervisor rebuilds it after one of its
 *   handlers throws, a user `AllocationStrategy` included, and the leader does
 *   not move, so no region sees a reason to register again.  Without a
 *   coordinator-state store the replacement knows no region at all and the
 *   type is headless; with one it re-seeds every region from the snapshot, and
 *   a seeded entry that never registers is swept once `stale-after` runs out —
 *   which evicted live regions that simply do not beat;
 * - **a snapshot load** on a new leader, which seeds entries the same way;
 * - **a lost {@link RegionEvicted}**, which leaves a live region believing it is
 *   registered while the coordinator holds no entry for it; its next beat
 *   names a region the coordinator does not know.
 *
 * So the coordinator asks, and the region answers with its ordinary
 * {@link RegisterRegion} — `hostedShards` and all, so the claim is adjudicated
 * like any other.  It is sent only to regions the coordinator has a concrete
 * reason to believe in — its predecessor's registry, a snapshot's entries, a
 * beat it just received — never to every member: a node that runs nothing for
 * the type would count the frame as a refused envelope.
 *
 * The answer is idempotent.  A region that is already registered re-registers
 * harmlessly, and one whose registration stands refused stays silent, as it
 * does for its own register loop, until the leader moves.
 */
export type RegistrationRequest = {
  readonly kind: 'sharding.RegistrationRequest';
  readonly coordinator: string;
};

export type GetShardHome = {
  readonly kind: 'sharding.GetShardHome';
  readonly shardId: number;
  readonly requester: string; // region path of the caller
  readonly requesterNode: NodeAddressData;
};

export type ShardHome = {
  readonly kind: 'sharding.ShardHome';
  readonly shardId: number;
  readonly region: string;
  readonly node: NodeAddressData;
  /**
   * The shard's freshness token as of this placement (#1214) — see
   * {@link HandOff.token}.  A region never refuses a `ShardHome` over its
   * token's age; it records it, so that a `HandOff` issued before the placement
   * is older than what the region has seen.  That is what makes a shard that
   * moved away and came back refuse the hand-off its previous stay was sent.
   * A `ShardHome` without one is refused all the same: without it a placement
   * back onto this region could not outdate that hand-off.
   */
  readonly token: number;
};

/**
 * The region's answer to a `HandOff`, sent the moment it starts giving the shard
 * up rather than when it is done — `HandOffComplete` is the second leg.
 *
 * There is no request type to match the name.  A `BeginHandOff` existed as a
 * declaration and nothing else: never constructed, never sent, never matched, in
 * any release (#681).  The live sequence has always been `HandOff` →
 * `BeginHandOffAcknowledgment` → `HandOffComplete`, and the coordinator's
 * handler for this leg is informational.
 */
export type BeginHandOffAcknowledgment = {
  readonly kind: 'sharding.BeginHandOffAcknowledgment';
  readonly shardId: number;
};

export type HandOff = {
  readonly kind: 'sharding.HandOff';
  readonly shardId: number;
  /**
   * Per-shard freshness token (#1214).  A region refuses a `HandOff` whose
   * token is not newer than the last one it saw for the shard, on a `HandOff`
   * or a {@link ShardHome}, and one that carries no token at all.
   *
   * The origin gate (#584) answers who may order a hand-off and the ownership
   * precondition makes a duplicate harmless, but neither orders frames in time:
   * `Transport` flushes what it buffered before a handshake completed, so an
   * authentic `HandOff` can land after the shard has moved on — away and back
   * again, or under a coordinator that has taken over since.
   *
   * The coordinator draws each token as `max(previous + 1, wall clock)`:
   * `previous + 1` keeps a shard's tokens strictly increasing under one
   * coordinator, and the wall-clock floor together with the tokens every region
   * reports in {@link RegisterRegion.shardTokens} carries the order across a
   * failover — see `ShardCoordinator.nextShardToken`.
   *
   * Added within wire version 3, so nothing negotiates it: a node of an earlier
   * build sends no token and has its hand-offs refused.
   */
  readonly token: number;
};

export type HandOffComplete = {
  readonly kind: 'sharding.HandOffComplete';
  readonly shardId: number;
  readonly region: string;
  readonly node: NodeAddressData;
};

export type RegionTerminated = {
  readonly kind: 'sharding.RegionTerminated';
  readonly region: string;
  readonly node: NodeAddressData;
};

/**
 * Region → coordinator: this region is still there (#853).
 *
 * The one signal the coordinator never had.  A region goes permanently silent
 * the moment it is acknowledged — `ShardRegion.register()` arms a retry that
 * `onRegisterAcknowledgment` cancels, and nothing beats afterwards — so a
 * region that is gone without having managed to send its
 * {@link RegionTerminated} is indistinguishable from a healthy idle one.  That
 * frame is single-shot and its send error is swallowed on the way down, which
 * is exactly the gap this is the backstop for.
 *
 * **It carries no `hostedShards`, and that is the whole design.**  The obvious
 * beat is a periodic re-`Register`, and since #948 a repeated claim is
 * *adjudicated* rather than ignored: a region whose `localShards` has drifted
 * would earn a `HandOff` per colliding shard on every beat — periodic entity
 * teardown on the wrong side — and each re-registration also re-runs the
 * `numShards` refusal, re-ships remembered entities and re-arms the register
 * retry.  A claim-free frame says only "I am here", which is all the sweep
 * needs.
 *
 * `node` is what {@link ShardCoordinator}'s authority gate compares against
 * the authenticated peer; a kind that names a node and is missing from that
 * map is accepted from anybody (#712).
 */
export type RegionHeartbeat = {
  readonly kind: 'sharding.RegionHeartbeat';
  readonly region: string;
  readonly node: NodeAddressData;
};

/**
 * Coordinator → region: you have been removed from the registry and your
 * shards have been re-homed (#853).
 *
 * The other half of the stale sweep, and without it the sweep is a
 * double-hosting bug rather than a backstop.  Eviction rewrites the
 * coordinator's own map and nothing else: {@link ShardMapUpdate} goes out over
 * the surviving registry, so the region that was just deleted is the one node
 * that is never told; nothing on the region side re-enters `ensureRegistered`
 * either, because the node is still up and the leader has not moved.  It
 * therefore kept `localShards`, kept its shard actors, and kept serving live
 * entities for shards a second region had just been given — two homes for one
 * shard, indefinitely, in exactly the case the sweep exists to catch.
 *
 * A region that is genuinely gone or wedged — the case the sweep is *for* —
 * never processes this, and the eviction stands unchanged.  One that was only
 * silent releases and registers again, which is the self-heal: the coordinator
 * cannot tell those apart from the outside, and this frame is what makes the
 * benign one converge instead of splitting.
 *
 * It carries no shard ids.  What the region has to give up is everything it
 * holds for the type — it is not registered any more, so an id-by-id list
 * could only be a second, staler copy of a set the region already has.
 */
export type RegionEvicted = {
  readonly kind: 'sharding.RegionEvicted';
  readonly coordinator: string;
  /**
   * How long the coordinator had heard nothing when it decided, in ms —
   * counted, for a region whose node was unreachable meanwhile, from the last
   * sweep that found the node parked rather than from the region's last frame
   * (`ShardCoordinator`'s `RegionInfo.lastSeenAtMs`).
   *
   * For the region's log line only, and deliberately: an operator reading
   * "evicted" on a node that is plainly healthy needs the number that
   * triggered it to know whether `stale-after` is set too tight.
   */
  readonly silentForMs: number;
};

export type EntityStarted = {
  readonly kind: 'sharding.EntityStarted';
  readonly shardId: number;
  readonly entityId: string;
};

/**
 * Why an entity stopped, as its shard saw it (#954).
 *
 * `'passivated'` is the one stop a shard asks for — a region passivation, an
 * entity's own `Passivate`, or a passivation releasing the slot of an entity
 * backing off — and the only one under which `rememberEntities` forgets the
 * entity.  `'unrequested'` is every other stop: a failure past the restart
 * budget, a failure under `stoppingStrategy`, a start that keeps failing, a
 * plain `stopSelf`.  The shard cannot tell those apart — `Terminated` carries
 * no cause — and need not: none of them is the system deciding the entity
 * should go away, so a remembered entity keeps its place in the registry.
 */
export type EntityStopReason = 'passivated' | 'unrequested';

export type EntityStopped = {
  readonly kind: 'sharding.EntityStopped';
  readonly shardId: number;
  readonly entityId: string;
  /**
   * Optional on the wire: a region from before #954 sends none, and a report
   * without one is read as `'passivated'` — the only meaning a stop had then.
   */
  readonly reason?: EntityStopReason;
};

export type RememberedEntities = {
  readonly kind: 'sharding.RememberedEntities';
  readonly shardId: number;
  readonly entityIds: string[];
};

/**
 * Region → coordinator: "re-send what you remember for this shard".
 *
 * Sent when a shard actor dies outside a handoff.  Ownership does not move in
 * that case, so neither `onRegister` nor `tryAllocate` runs and nothing else
 * would ever re-ship the registry — the shard comes back empty while the
 * coordinator still lists its entities.
 *
 * It carries no requester: the answer goes to whichever region `shardHome`
 * says owns the shard, which is the only region that could do anything with
 * it, and a region that has since lost the shard drops the reply anyway.
 */
export type GetRememberedEntities = {
  readonly kind: 'sharding.GetRememberedEntities';
  readonly shardId: number;
};

/* ----------------------- region ↔ shard (node-local) --------------------- */

/**
 * Addresses one entity by id instead of relying on `extractEntityId`.
 *
 * The region wraps every message bound for a local entity in this envelope
 * before handing it to the owning `Shard` — the shard has no extractor of its
 * own, and the id has already been computed one level up.  It is also the
 * on-the-wire shape a remote region forwards, so an envelope that arrives
 * inside a {@link ShardEnvelope} routes exactly like a locally created one.
 */
export type EntityEnvelope<TMessage = unknown> = {
  readonly kind: 'sharding.EntityEnvelope';
  readonly entityId: string;
  readonly message: TMessage;
};

/**
 * Region-driven passivation.  Both passivation policies — the idle sweep and
 * the `maxEntities` LRU — are decided by the region (it routes every message,
 * so it is the only place that sees activity across all shards on this node)
 * and executed by the shard that owns the entity.
 */
export type PassivateEntity = {
  readonly kind: 'sharding.PassivateEntity';
  readonly entityId: string;
};

/**
 * Region → region: hand `message` to shard `shardId` on the receiving node.
 *
 * A shard is addressable by path, but since #892 the actor behind that path
 * comes and goes — an empty one is stopped and re-created on demand — so a
 * path-addressed ref would drop whatever was sent while it was down (#901).
 * Remote shard traffic therefore goes to the region, which is always up and
 * materialises the shard before forwarding.  That is the shape the entity path
 * has always had: {@link ShardEnvelope} is addressed to the region too, never
 * to the entity itself.
 */
export type ToShard = {
  readonly kind: 'sharding.ToShard';
  readonly shardId: number;
  readonly message: unknown;
};

/** Pre-create remembered entities in a shard after it has been allocated here. */
export type StartEntities = {
  readonly kind: 'sharding.StartEntities';
  readonly entityIds: string[];
};

/* ----------------------------- introspection ---------------------------- */

/**
 * Bring an entity up without sending it anything (#151).  Useful to warm a
 * known-hot entity, or to re-establish one whose state is rebuilt in
 * `preStart`.
 */
export type StartEntity = {
  readonly kind: 'sharding.StartEntity';
  readonly entityId: string;
};

/**
 * Ask a shard what it is holding.  `replyTo` must be a ref the shard can
 * actually reach — an actor's own `self` works from any node; `ask()` works
 * when the shard is on the caller's node.  For the cluster-wide picture use
 * `ClusterSharding.shards()`, which routes its reply through the region.
 */
export type GetShardStats = {
  readonly kind: 'sharding.GetShardStats';
  readonly replyTo: ActorRef<ShardStats>;
};

export type ShardStats = {
  readonly kind: 'sharding.ShardStats';
  readonly shardId: number;
  readonly entityCount: number;
  readonly entityIds: ReadonlyArray<string>;
};

/** Coordinator → region leg of a cluster-wide stats query. */
export type GetShardRegionStats = {
  readonly kind: 'sharding.GetShardRegionStats';
  readonly queryId: number;
  readonly requester: string; // coordinator path
  readonly requesterNode: NodeAddressData;
};

export type ShardRegionStats = {
  readonly kind: 'sharding.ShardRegionStats';
  readonly queryId: number;
  readonly region: string;
  readonly node: NodeAddressData;
  readonly shards: ReadonlyArray<{
    readonly shardId: number;
    readonly entityCount: number;
    /** Whether the shard actor is materialised right now — see {@link ShardLocation}. */
    readonly resident: boolean;
  }>;
};

/**
 * Region → coordinator: the whole shard map with entity counts.  Replies are
 * addressed by path + node and correlated by id, like every other sharding
 * reply — an `ask` ref is not resolvable from another node, which is exactly
 * why the correlation machinery exists.
 */
export type GetClusterShardingStats = {
  readonly kind: 'sharding.GetClusterShardingStats';
  readonly correlationId: number;
  readonly requester: string; // region path of the caller
  readonly requesterNode: NodeAddressData;
  /** How long the coordinator waits for the regions it fanned out to. */
  readonly timeoutMs: number;
};

/** Where one shard lives, and how much it is holding.  Plain data — no refs. */
export type ShardLocation = {
  readonly shardId: number;
  readonly node: NodeAddressData;
  readonly regionPath: string;
  readonly entityCount: number;
  /**
   * Whether the owning region currently has a shard actor for it.  A shard
   * that passivated while empty stays allocated and addressable but is `false`
   * here until something wakes it — which `entityCount: 0` alone cannot tell
   * you, since a running-but-empty shard reports the same count.
   */
  readonly resident: boolean;
};

export type ClusterShardingStats = {
  readonly kind: 'sharding.ClusterShardingStats';
  readonly correlationId: number;
  readonly shards: ReadonlyArray<ShardLocation>;
};

/* --------------------- node-local queries on the region ------------------ */
/*
 * These two never leave the node.  `ClusterSharding` is a plain object, not an
 * actor, so it asks its own region — an in-process ask, whose reply ref works
 * — and lets the region do the cross-node part with the correlation machinery
 * it already owns.  That is also what lets the replies carry live `ActorRef`s:
 * they are built on the asking node, so nothing has to survive serialisation.
 */

/** `ClusterSharding.shards()` — answered with `ReadonlyArray<ShardInfo>`. */
export type GetShards = {
  readonly kind: 'sharding.GetShards';
  readonly timeoutMs: number;
};

/** `ClusterSharding.shardRefFor()` — answered with the shard's `ActorRef`. */
export type GetShardLocation = {
  readonly kind: 'sharding.GetShardLocation';
  readonly shardId: number;
};

/**
 * Coordinator → every registered region: the allocation map changed.
 *
 * Each region turns this into a local `ShardMapChanged` cluster event, which
 * is what gets the event onto *every* node — the coordinator only runs on the
 * leader, and a listener that only fires there is no use to a per-node panel.
 */
export type ShardMapUpdate = {
  readonly kind: 'sharding.ShardMapUpdate';
  readonly typeName: string;
  readonly version: number;
  /** `[shardId, regionKey][]` — a Map's wire shape. */
  readonly shards: ReadonlyArray<readonly [number, string]>;
  readonly regions: ReadonlyArray<{
    readonly key: string;
    readonly address: string;
    readonly path: string;
    readonly proxy: boolean;
    readonly shardCount: number;
  }>;
};

/**
 * Wraps a user message forwarded between ShardRegions, carrying the
 * information needed to route a reply back to the original asker.
 *
 * The origin region (where the ask started) stores the real sender keyed
 * by `correlationId` and forwards this envelope; the receiving region
 * materialises a synthetic sender ref bound to that correlationId so any
 * reply from the entity flows back as a `ShardReply`.
 */
export type ShardEnvelope = {
  readonly kind: 'sharding.Envelope';
  readonly message: unknown;
  readonly originNode: NodeAddressData | null;
  readonly originRegion: string | null;
  readonly correlationId: number | null;
};

/** Reply counterpart to {@link ShardEnvelope} — delivers a response to the asker. */
export type ShardReply = {
  readonly kind: 'sharding.Reply';
  readonly correlationId: number;
  readonly message: unknown;
};

export type ShardingMessage =
  | RegisterRegion
  | RegisterAcknowledgment
  | RegisterRefused
  | RegistrationRequest
  | GetShardHome
  | ShardHome
  | BeginHandOffAcknowledgment
  | HandOff
  | HandOffComplete
  | RegionTerminated
  | RegionHeartbeat
  | RegionEvicted
  | EntityStarted
  | EntityStopped
  | RememberedEntities
  | GetRememberedEntities
  | ShardEnvelope
  | ShardReply
  | EntityEnvelope
  | ToShard
  | PassivateEntity
  | StartEntities
  | StartEntity
  | GetShardStats
  | GetShardRegionStats
  | ShardRegionStats
  | GetClusterShardingStats
  | ClusterShardingStats
  | GetShards
  | GetShardLocation
  | ShardMapUpdate;

export function isShardingMessage(message: unknown): message is ShardingMessage {
  return (
    typeof message === 'object'
    && message !== null
    && typeof (message as { kind?: unknown }).kind === 'string'
    && (message as { kind: string }).kind.startsWith('sharding.')
  );
}

/**
 * Whether `value` can be a shard freshness token (#1214) — a positive safe
 * integer.  `unknown` because the wire is free to put anything in the field,
 * and a token that is not an integer, or one past the point where `+ 1` still
 * yields a larger number, cannot be ordered.
 */
export function isShardToken(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * A sharding frame together with the peer whose connection it arrived on.
 *
 * Used in **both** directions, because both ends acted on the `kind` string
 * alone.  Several of the region's inbound kinds are coordinator directives —
 * `HandOff` tears a shard's entities down, {@link RegionEvicted} tears every
 * shard's down, `ShardHome` moves ownership, `RememberedEntities` pre-creates
 * entities, `ShardMapUpdate` publishes an allocation map to every local
 * subscriber, `RegisterAcknowledgment` settles the register loop — and the
 * region used to honour all of them on the word of anything that could complete
 * a `hello` (#584).  Every one of the coordinator's inbound kinds is in turn a
 * claim about the sender's own node — which shards it hosts, that its region is
 * gone, where to send a reply — and the coordinator read those out of the
 * payload while the authenticated peer went in the bin (#712).  The identity is
 * known at the transport, but it has to survive the trip through the actor's
 * mailbox to be worth anything, which is what this wrapper is for.
 *
 * **Deliberately a class, not a `{ kind }` tag.**  A wire body is always plain
 * JSON, so a class instance is a shape the wire cannot mint — `instanceof` is
 * therefore proof the frame came through `Cluster._registerEnvelopeHandler`
 * (or from the coordinator on this very node) and not out of an attacker's
 * `body`.  A tagged object would not be: `singleton-deliver` is exactly that
 * shape and a JSON payload reproduces it verbatim.  This also survives the
 * non-canonical-`to` bypass, where a trailing slash misses the per-path handler
 * and the frame still reaches the region through generic path resolution —
 * unwrapped, and therefore refused.
 */
export class AuthenticatedShardingMessage {
  constructor(
    /** Connection-authenticated sender.  Never a value out of the payload. */
    readonly peer: NodeAddress,
    readonly message: ShardingMessage,
  ) {}
}
