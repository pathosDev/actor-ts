/**
 * Tuned values shared across the cluster subsystem.
 *
 * A constant lives here when it is a cap, bound, timeout or cadence that
 * more than one cluster file reads — not when it is the built-in default of
 * a single options type (that belongs in the matching `XOptions.ts`), and
 * not when it is part of the wire format defined beside it (`Protocol.ts`'s
 * `HEADER_SIZE`, `WireValidation.ts`'s codepoints).
 *
 * The case this module exists for is the one `XOptions.ts` cannot express:
 * a default shared by *two* options types.  Co-location would put it in
 * both, which is the duplication it is supposed to prevent.
 *
 * This module imports nothing, so it can never close an import cycle —
 * the same property `XOptions.ts` has by construction.
 */

/**
 * How often the cluster sends heartbeats, in milliseconds.
 *
 * The cadence belongs to the cluster's heartbeat loop, not to the detection
 * algorithm: `Cluster` schedules both its heartbeat tick and its detection
 * tick from whichever detector is installed (`failureDetector.interval`).
 * So swapping `FailureDetector` for `PhiAccrualFailureDetector` without
 * naming options must not silently change how often the node talks to its
 * peers — which is exactly what two independent copies of this number
 * allowed.
 *
 * Mirrored by `actor-ts.cluster.failure-detector.heartbeat-interval` in
 * `reference.conf`, which is pinned to the simple detector's defaults by
 * `ClusterConfigDefaults.test.ts`.  Since #840 the φ-accrual detector is
 * selectable from that same block — and deliberately has no
 * `heartbeat-interval` of its own there: `createFailureDetector` imposes this
 * one on whichever implementation is installed, so the two copies cannot drift
 * back apart through config.
 */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 500;

/**
 * Maximum allowed deviation between a peer-supplied **wall-clock stamp** and
 * the local clock — 1 day.  Anything above is rejected as a corrupted or
 * forged frame.
 *
 * It guards the two fields that are timestamps rather than versions: a
 * tombstone's `removedAt`, which decides when the entry ages out, and a
 * heartbeat's `ts`.  Both are read for housekeeping, not for conflict
 * resolution, so the bound is tuned generous-but-finite — a node with a
 * 23-hour clock skew still prunes in step with its peers, while a frame
 * claiming `Number.MAX_SAFE_INTEGER` (≈ 285 000 years above now) is rejected
 * on the spot.
 *
 * Member **versions** are a different quantity and are held to the much
 * tighter, per-node configurable {@link ClusterOptionsType.maxVersionSkewMs}
 * — see {@link Cluster.admitsVersion} for why the two numbers are not one.
 */
export const MAX_WALL_CLOCK_SKEW_MS = 24 * 60 * 60 * 1_000;

/**
 * How long a connection may sit without its half of the handshake before it is
 * torn down and whatever it holds released.  A peer that accepts TCP but never
 * speaks the protocol would otherwise hold that resource — for the process's
 * lifetime.
 *
 * It bounds **both directions**, from the moment each connection exists: a dial
 * waiting on a `hello-ack` holds a `byPeer` slot and every frame aimed at that
 * address (#697), and an accepted socket waiting on a `hello` holds one of the
 * {@link MAX_INBOUND_CONNECTIONS} (#588).  Only the dial was ever bounded, and
 * the accepted socket was the cheaper of the two to abuse — no dial, no
 * membership, and on Bun not even a TLS handshake, since `open` fires before
 * the certificate exists to check.
 *
 * The same 5 s the dialling side gives itself, deliberately: that clock starts
 * before the TCP connect and the TLS handshake while this one starts after the
 * accept, so a peer that is still trying has always given up first, and the
 * accepting side can never be the deadline that punishes a slow-but-legitimate
 * one.
 *
 * Built-in default for `actor-ts.remote.handshake-timeout`, and for the
 * `handshakeTimeoutMs` field on both `ClusterOptionsType` and
 * `TcpTransportOptionsType` (#846) — a default shared by two options types,
 * which is what keeps it in this module rather than in either of them.
 *
 * **One key for both directions.**  The paragraph above is the reason: the
 * ordering it relies on is free while the two sides read one number, and a
 * dial/accept pair would hand an operator the ability to set the acceptor
 * stricter than the dialler and make a healthy peer permanently unjoinable.
 *
 * The **third** number in that story is `ClusterClient`'s per-contact-point
 * wait for its `hello-ack`.  It is the same 5 s and the same handshake seen
 * from the outside, and it lives in `ClusterClientOptions.ts` as
 * `DEFAULT_CLUSTER_CLIENT_CONNECT_TIMEOUT_MS` because it is that options
 * type's built-in default and the published default of
 * `actor-ts.cluster.client.connect-timeout` (#858).  A client is not a peer,
 * so it never joins the association this constant guards — which is why the
 * two are separate keys rather than one.
 */
export const HANDSHAKE_TIMEOUT_MS = 5_000;

/**
 * Cap on frames buffered while a handshake is outstanding.  The buffer exists
 * so a `send` racing the handshake is not lost; it is not a durable queue, and
 * an unbounded one turns a silently-stuck peer into a memory leak.  Oldest
 * frames are dropped first — the newest membership/heartbeat state is the
 * state worth keeping.
 *
 * Built-in default for `actor-ts.remote.outbound-queue-size` (#846), on both
 * `ClusterOptionsType` and `TcpTransportOptionsType`.  The key is named for
 * the *category* — frames held for a peer that cannot take them — rather than
 * for this one buffer, because #931's post-handshake backpressure queue is the
 * same quantity with the same drop-oldest policy and the same one-shot WARN,
 * and a HOCON key cannot be renamed without a breaking config change.
 */
export const MAX_PENDING_FRAMES = 1_000;

/**
 * Where a connection's frame-decode buffer starts, and the largest one it
 * keeps once it has nothing left to decode (#588).
 *
 * The decoder accumulates into a slab it grows by doubling, so the initial
 * size only decides how many growths an ordinary connection performs before
 * it settles — a few kilobytes covers every gossip, heartbeat and shard-map
 * frame this framework emits, so in practice that is one allocation for the
 * life of the connection.
 *
 * The retention bound is the other half: a slab is sized by the largest frame
 * it has ever had to hold, so one 16 MiB envelope would otherwise pin 16 MiB
 * per connection for the process's lifetime.  Above this size the slab is
 * released the moment the buffer drains, which costs one allocation on the
 * next chunk — worth paying for a frame size that, by definition, is rare.
 */
export const INITIAL_FRAME_BUFFER_BYTES = 8 * 1_024;
export const RETAINED_FRAME_BUFFER_BYTES = 64 * 1_024;

/**
 * How long a connection may hold a half-received frame without another byte
 * arriving before it is torn down (#588).
 *
 * This is a **stall** bound, not a budget for the frame: it is re-armed on
 * every chunk, so a peer shipping a large frame over a slow link is never
 * punished for being slow — only for going silent.  What it reclaims is the
 * socket that sends three bytes of a length prefix and then nothing.
 *
 * It is the *decode buffer* this gives back, and only for a socket that has
 * sent something.  A socket that sends nothing is not stalled mid-frame and
 * never reaches this deadline at all — {@link HANDSHAKE_TIMEOUT_MS} is what
 * covers that one, and the two are not interchangeable.
 *
 * Generous on purpose.  Together with {@link MAX_INBOUND_CONNECTIONS} it is
 * what bounds inbound decode memory at all, and the bound is the product of
 * the two — so the useful tightening is the connection count, not this.
 *
 * Built-in default for `actor-ts.remote.incomplete-frame-idle` (#846), on both
 * `ClusterOptionsType` and `TcpTransportOptionsType`.  Both validators refuse
 * a *resolved* value at or below `handshake-timeout` — this number included,
 * so raising the handshake deadline past it without moving this one is refused
 * too.  The paragraph above is why: the two deadlines cover disjoint failures,
 * and the handshake one is the shorter of the pair by construction.
 */
export const INCOMPLETE_FRAME_IDLE_MS = 30_000;

/**
 * How many inbound connections one transport accepts before it starts
 * refusing sockets outright (#588).
 *
 * A fully-meshed cluster needs one inbound connection per peer, so this is
 * also a ceiling on how many peers may dial *this* node — set far above any
 * topology this framework is built for, because refusing a legitimate peer is
 * a partition and holding an idle socket is not.  What it stops is the
 * unauthenticated caller opening sockets in a loop: each one carries a frame
 * decoder, so without a cap the resident cost of "connected but silent" was
 * unbounded.
 *
 * A cap is only worth what its slots' turnover is worth, which is why every
 * accepted socket is handed its slot against {@link HANDSHAKE_TIMEOUT_MS}: a
 * slot that no deadline reclaims turns the cap itself into the exploit — this
 * many silent sockets and every subsequent peer is refused, permanently.
 *
 * Refusing the newest rather than evicting the oldest is the same choice the
 * member-map caps make: eviction would let an attacker push established peers
 * off the node, which is a better exploit than the one being closed.
 *
 * Built-in default for `actor-ts.remote.max-inbound-connections` (#846), on
 * both `ClusterOptionsType` and `TcpTransportOptionsType`.  This is the half
 * of the inbound-memory bound worth moving, and the paragraph above is the
 * shape of the trade an operator is making when they do: set it from the real
 * peer count, with headroom for the `ClusterClient`s that dial in.
 */
export const MAX_INBOUND_CONNECTIONS = 1_024;

/**
 * How many distinct peer addresses one `MessageChannelTransport` remembers
 * (#945).
 *
 * The set behind `peers()` gains an entry for every distinct `from` that has
 * ever arrived on the port, and nothing ever removed one — a broker model owns
 * no per-peer connection, so there is no close event to prune on.  One
 * `postMessage` per address is therefore one permanent entry, and the resident
 * cost of "has posted at least once" was unbounded.
 *
 * Through a broker the ceiling is already the registered worker count, because
 * the broker rewrites `from` from the port the frame arrived on (#774).  This
 * cap is for the shape that has no broker: the transport is exported package
 * surface and two of them can be wired to each other's port directly, which is
 * how the manual wiring in `worker-mesh.mdx` and this transport's own suite
 * pair them.
 *
 * Refusing the newest rather than evicting the oldest, the same choice
 * {@link MAX_INBOUND_CONNECTIONS} makes — and the reader here sharpens it:
 * `transportReachesCluster` reports the node **not ready** unless `peers()`
 * still names an expected member, so evicting an established peer would take a
 * healthy node out of its load balancer. The frame itself is delivered either
 * way; the cap bounds the bookkeeping, never the traffic, because dropping
 * frames once the set filled would hand an attacker a denial of service in
 * place of the leak.
 *
 * **Refusal has the mirror failure, and it is the same reader.** Fill the set
 * ahead of a legitimate peer and that peer's first valid frame finds no slot;
 * nothing ever removes an entry, so it is never listed, and
 * `transportReachesCluster` reports the node not ready against it for the life
 * of the process — while its frames keep being delivered the whole time. So
 * the choice is not "safe versus unsafe" but *which* peer a full set locks
 * out, and the answer is the one that cannot be aimed: an attacker picks which
 * established peer to evict, and cannot pick which stranger arrives late.
 *
 * Two things make that tolerable in the configurations this framework ships,
 * and neither is a property of the cap:
 *
 * - **Through a broker**, `from` is rewritten to the port the frame arrived on
 *   (`WorkerBroker.withChannelSource`, #774), so the set is bounded by the
 *   registered worker count and this cap is unreachable.
 * - **Without a broker**, the wiring is point-to-point — one `MessagePort` pair
 *   per transport, the shape `worker-mesh.mdx` documents — so the only sender
 *   is the peer on the other end. A flooder there can lock out nobody but
 *   itself, which gains it nothing over staying silent.
 *
 * Validating the payload before recording the sender (`onFrame`) does **not**
 * close it, and used to read as though it did: the frames that fill the set
 * only have to be schema-valid, which a stranger posting invented addresses
 * manages at will. The ordering keeps *garbage* out of the set; it does not
 * decide who gets in first.
 *
 * `tests/unit/cluster/TransportFrameGuardContract.test.ts` asserts both sides
 * — the established peer keeps its slot, the late one is never ready — so
 * moving to eviction or to pruning has to re-argue this trade rather than
 * quietly reverse it.
 *
 * Sized like the inbound-connection cap and for the same reason: far above any
 * mesh this framework is built for — a worker per core, not a thousand — so
 * only traffic no honest broker produces ever reaches it.
 */
export const MAX_KNOWN_CHANNEL_PEERS = 1_024;

/**
 * How many keys a remote peer may contribute, and how long each value may be.
 * A context rides on *every* envelope and is stamped onto *every* log line the
 * receiving actor emits, so an oversized one is not a single large record —
 * it is a permanent tax on the node's log volume.
 */
export const MAX_CONTEXT_KEYS = 32;
export const MAX_CONTEXT_VALUE_LENGTH = 1_024;

/**
 * How long an incarnation identifier arriving off the wire may be (#940).
 *
 * Same reasoning as the context cap above, one field to the left: an
 * incarnation rides on *every* address, and an address rides on every member
 * record of every gossip frame — so an oversized one is retained per member,
 * for as long as that member is on file, and re-gossiped to every peer.  The
 * frame cap bounds one delivery; this bounds what a delivery may leave behind.
 *
 * Deliberately a length rather than a format: what this node mints is a UUID
 * (`NodeAddress.mintIncarnation`), but the *rule* has to admit whatever a peer
 * of another version mints, or the identifier becomes a second thing to
 * negotiate on a wire that has no version handshake yet (#823).  128 characters
 * is four UUIDs' worth of room and still a bound.
 */
export const MAX_NODE_INCARNATION_LENGTH = 128;

/**
 * How many gossip rounds a coordinator that has just become leader allows the
 * other members to learn so and register, before it places shards without
 * their claims (#1272) — see `ShardCoordinator.registrationWindowMs`.
 *
 * The regions learn of a leader change from gossip, which pushes to one random
 * peer per round, so three rounds is in reach of every member of a cluster of
 * eight with no unlucky draws, and of most of a larger one.  It is a window,
 * not a wait: it closes the moment every member has registered, so it is only
 * paid in full where a member never will — one that does not run the type.
 * That is why it is kept short and not the hand-off timeout's ten seconds:
 * a type started on some of the nodes of a cluster would sit for that long on
 * every leader change.
 *
 * A member the new leader hears of only *during* the window is the exception
 * (#1882): it gets one window of its own, the extensions together capped by
 * the hand-off timeout.  That costs nothing where the view stayed put, so the
 * partly-deployed type above still pays the window once.
 */
export const COORDINATOR_REGISTRATION_GOSSIP_ROUNDS = 3;

/**
 * How many seed-retry intervals a node that is already `up` waits between two
 * dials of the seeds it has not met (#1176).
 *
 * A node stops dialling its seeds once it is up, so two clusters that formed
 * while a startup partition kept them apart never sent each other a frame
 * again.  Dialling again is what lets them meet; doing it at the joining
 * cadence would put a steady trickle of frames on every seed for the life of
 * the cluster, so it is ten times slower — thirty seconds at the default.
 */
export const SEED_REDIAL_AFTER_UP_FACTOR = 10;

/**
 * How often a coordinator repeats a conflict release's `HandOff` while the
 * claimant has neither completed it nor stopped claiming the shard (#1272) —
 * see `ShardCoordinator.trackConflictRelease`.  Capped by `handOffTimeoutMs`.
 *
 * A second, not the rebalance interval: the stale copy runs beside the owner
 * for as long as the release waits, and the common reason a claimant dropped
 * the first one — it had not yet seen the leader change — clears within a few
 * gossip rounds.
 */
export const CONFLICT_RELEASE_RETRY_INTERVAL_MS = 1_000;

/**
 * How many `HandOff`s a conflict release sends before it gives up and logs the
 * claimant (#1272).  Five rounds of the interval above cover a region that is
 * slow to notice a leader change; a claimant still silent after them is not
 * one another send will reach, and its next registration is released again.
 */
export const CONFLICT_RELEASE_MAX_ATTEMPTS = 5;

/**
 * How long allocation changes are gathered before one `ShardMapUpdate` goes
 * out.  Long enough to fold a whole-cluster placement into a single
 * broadcast, short enough that a panel still feels live.
 */
export const SHARD_MAP_PUBLISH_DELAY_MS = 50;

/**
 * How many distinct requesters' `GetShardHome` the coordinator holds for one
 * shard it cannot place yet (#1219).
 *
 * The queue is emptied only when the shard is allocated, and any authenticated
 * member may ask — so without a bound, asking over and over for a shard that
 * no region can take grew the coordinator's heap for as long as it stayed
 * unplaceable.  A repeat of a request already waiting is not queued at all
 * (it would be answered with the same frame), so what this bounds is distinct
 * `(node, region)` pairs.  An honest cluster has one region per node per type,
 * and this node accepts at most {@link MAX_INBOUND_CONNECTIONS} peers, so the
 * same figure covers every honest requester with nothing to spare for a
 * flood.  The queue keeps its oldest entries; a request past the bound goes to
 * dead letters, and the region that sent it asks again with its next message.
 */
export const MAX_PENDING_SHARD_HOME_REQUESTS = 1_024;

/**
 * How many hex digits of `randomId` entropy a region's correlation id is drawn
 * from — its remote asks and its `shards()` queries alike (#1268).
 *
 * The id travels as a JSON number, so the protocol and a rolling upgrade are
 * untouched, and 13 hex digits (52 bits) is the most a number holds exactly
 * below `Number.MAX_SAFE_INTEGER`.  It replaced a counter from 1, which made
 * every live id a small integer any member could guess and answer.
 */
export const SHARD_CORRELATION_ID_HEX_DIGITS = 13;

/**
 * The longest entity id the coordinator writes into its remember-entities
 * registry (#1267).
 *
 * The id arrives in a lifecycle report off the wire and becomes a `Set` member
 * and a persisted row, which the next allocation turns back into a real entity
 * actor — so its size is the sender's to choose unless something bounds it.
 * 1 024 characters is many times any id an application derives from a key (a
 * UUID is 36) and still keeps one report from writing an unbounded row.
 */
export const MAX_REMEMBERED_ENTITY_ID_LENGTH = 1_024;

/**
 * How many remembered entities the coordinator keeps for one shard (#1267).
 *
 * The registry is durable and is pre-created as live entities on the next
 * allocation, so a member with a claim on a shard could otherwise grow both
 * without limit.  100 000 per shard is far above any population a shard is
 * sized for — a type that needs more wants more shards — and a report past it
 * is refused with a warning rather than silently dropped.
 */
export const MAX_REMEMBERED_ENTITIES_PER_SHARD = 100_000;

/**
 * The most entity-id bytes one `sharding.RememberedEntities` message carries
 * (#1825); a shard's registry larger than that travels in several.
 *
 * The two caps above put a shard's registry at up to ~100 MB of ids, and more
 * once UTF-8 and JSON escaping are paid, against a 16 MiB default
 * `max-frame-bytes` — and a peer refuses a frame past its cap on the length
 * prefix and drops the connection.  256 KiB is a small fraction of that cap,
 * so the envelope around the ids (target path, MDC, trace context) has room
 * to spare, and still ships the worst-case registry in a few hundred frames.
 * The coordinator also clamps it to a quarter of the transport's own cap, so a
 * lowered `max-frame-bytes` lowers the chunk with it.
 */
export const REMEMBERED_ENTITIES_CHUNK_BYTES = 256 * 1024;

/**
 * How long the singleton manager waits before re-spawning a child that died
 * unexpectedly (#1175).
 *
 * A pause rather than an immediate respawn, because the death that reaches
 * this path is often a supervision budget already exhausted — re-spawning
 * restarts that budget too, so coming straight back would turn a
 * crash-looping singleton into a hot loop.  One second is long enough to stay
 * out of that loop and short enough that a component whose job is
 * availability is not meaningfully absent.
 *
 * Not an option: the manager exposes no other timing knob, and the value only
 * matters in the failure case it damps.
 */
export const SINGLETON_RESTART_BACKOFF_MS = 1_000;

/**
 * Whether a singleton manager re-spawns its instance after an *unexpected*
 * death — `context.stopSelf()`, or a supervision budget exhausted — as opposed
 * to the planned teardown of a hand-over (#1175).
 *
 * Here rather than in an `XOptions.ts` for the reason
 * {@link DEFAULT_SINGLETON_HAND_OVER_TIMEOUT_MS} gives: the field it defaults
 * is on **two** options types, `StartSingletonOptionsType` and
 * `ClusterSingletonManagerOptionsType`.
 *
 * `true` is the availability-preserving answer, and a named constant rather
 * than the `?? true` it replaces because `actor-ts.cluster.singleton
 * .restart-on-termination` publishes it (#855) — a published default with no
 * constant behind it is a number `DocumentedDefaults` cannot check.
 */
export const DEFAULT_SINGLETON_RESTART_ON_TERMINATION = true;

/**
 * How long a singleton manager waits before re-`acquire()`ing a lease it
 * failed to take (#855).
 *
 * Here rather than in an `XOptions.ts` for the same reason as
 * {@link DEFAULT_SINGLETON_RESTART_ON_TERMINATION} above: two options types
 * carry the field.  Deliberately a *separate* constant from
 * `sharding/ShardCoordinatorOptions.ts`'s `DEFAULT_ACQUIRE_RETRY_INTERVAL_MS`,
 * which holds the same 5 s for the shard coordinator: that one is the built-in
 * default of a single options type (Constants rule 1) and lives with it, and
 * merging the two would couple a singleton's recovery latency to a sharded
 * type's for no reason beyond the numbers currently matching.
 *
 * Only reachable where the manager has a {@link Lease} — passed in code, or
 * built from `actor-ts.coordination.lease` by
 * `actor-ts.cluster.singleton.use-lease` (#1454).  Configurable because the
 * retry cadence *is* the recovery latency of a partition that heals: until an
 * acquire succeeds no node hosts the singleton and every proxy is buffering.
 */
export const DEFAULT_SINGLETON_ACQUIRE_RETRY_INTERVAL_MS = 5_000;

/**
 * How long an incoming singleton host waits for every eligible peer to confirm
 * it is not running an instance, before hosting anyway (#949).
 *
 * Here rather than in an `XOptions.ts` because the field it defaults is on
 * **two** options types — `StartSingletonOptionsType` (what
 * `cluster.singleton.start` accepts) and `ClusterSingletonManagerOptionsType`
 * (what the extension builds from it).  Co-location would put the number in
 * both, which is the duplication this module exists to prevent.
 *
 * Ten seconds, matching `DEFAULT_HAND_OFF_TIMEOUT_MS` in
 * `sharding/ShardCoordinatorOptions.ts`, and generous on purpose in the
 * direction that costs less.  The wait ends the moment the last peer answers,
 * so in a healthy cluster it is one network round trip and this number is
 * never reached.  What it has to survive is a *legitimately* slow stand-down:
 * the outgoing instance answers only after its `PoisonPill` has worked through
 * the whole mailbox and its `postStop` has run, and cutting that short is
 * precisely the second live singleton being avoided.  Reaching the timeout
 * means the invariant could not be proven — availability is chosen over it,
 * and the manager says so at `warn`.
 */
export const DEFAULT_SINGLETON_HAND_OVER_TIMEOUT_MS = 10_000;

/**
 * How many messages a singleton manager holds while a hand-over it started is
 * still outstanding, before it starts dead-lettering them (#949).
 *
 * The hand-over introduces a window that did not exist before: this node is
 * the elected host, every proxy already routes here, and the child is not
 * spawned yet because a peer has not finished standing down.  Without a buffer
 * the protocol would trade a second live singleton for message loss on every
 * host move, which is not the trade being made.
 *
 * Not an option, unlike the proxy's `bufferSize`: this window is bounded by
 * {@link DEFAULT_SINGLETON_HAND_OVER_TIMEOUT_MS} rather than by an outage of
 * unknown length, so there is no deployment in which the useful value differs.
 * A cap all the same — a sender in a hot loop must not be able to turn a
 * ten-second wait into an out-of-memory.
 */
export const SINGLETON_HAND_OVER_BUFFER_SIZE = 1_000;

/**
 * Largest warm-hand-over snapshot a singleton will put on the wire, before it
 * declines to ship one and lets the successor start cold (#194).
 *
 * Here rather than in an `XOptions.ts` for the same reason as
 * {@link DEFAULT_SINGLETON_HAND_OVER_TIMEOUT_MS}: it defaults a field on
 * **two** options types.
 *
 * One mebibyte, which is *not* the frame cap and deliberately nowhere near it.
 * Three reasons, in order of how much they cost to get wrong:
 *
 * - The frame cap is a hard failure, not a fallback.  A snapshot is base64 in
 *   a JSON frame, so it inflates by a third, and a frame over the receiver's
 *   cap makes the receiver drop the whole inter-node connection — heartbeats
 *   and gossip with it.  `handOverStateFitsFrame` in
 *   `singleton/WarmHandOver.ts` is the check that keeps this default from ever
 *   being the thing that trips it, and it derives from the live transport's
 *   number rather than from this one.
 * - The snapshot travels on the critical path of a host move, while the
 *   singleton is running nowhere.  Shipping ten megabytes to save a recovery
 *   is a slower outage, not a shorter one.
 * - A cap that declines is safe: declining is a cold start, which is what
 *   every singleton did before this feature existed.
 *
 * Raise it with `withMaxHandOverStateBytes` when a measured snapshot genuinely
 * needs more — the number that matters then is the transport's frame cap, not
 * this one.
 */
export const DEFAULT_SINGLETON_MAX_HAND_OVER_STATE_BYTES = 1_024 * 1_024;

/**
 * How long a singleton manager keeps a warm-hand-over snapshot for a successor
 * that has not asked for it yet (#194).
 *
 * The order this covers is the ordinary one.  Both nodes reconcile from their
 * own gossip, so the outgoing host often stops its instance *before* the
 * incoming host's request arrives — it reacted to the same membership change
 * and did not need to be asked.  Without a short retention the snapshot taken at
 * that moment has nobody to hand to, and the request a moment later is answered
 * with nothing; warm hand-over then works or not depending on which of two
 * independent gossip deliveries won.
 *
 * **Short on purpose, and the direction of the risk is why.**  A stale snapshot
 * is the one outcome worse than a cold start: it restores a generation of state
 * the cluster has already moved past, silently.  Two seconds is several
 * multiples of the round trip a genuine successor needs — it re-asks every
 * 500 ms, so it gets four attempts inside this window — and far too short for
 * another node to have hosted, run and stopped in between.  The snapshot is
 * also single-use and dropped the moment this node hosts again, so this bound is
 * the last of three rather than the only one.
 */
export const SINGLETON_HAND_OVER_STATE_RETENTION_MS = 2_000;

/**
 * How long a singleton manager holds a message routed to it while it does not
 * (yet) consider itself the host, before dead-lettering it (#637).
 *
 * A backstop, not the expected duration.  The window it covers is the two
 * sides of one election disagreeing: a joining node is an `up` member carrying
 * the role in its *peers'* views a gossip round before it is one in its own,
 * so every proxy already routes there while the node itself still answers
 * `wantHosted() === false` and has neither a child nor a hand-over to hold the
 * message against.  Those messages were dead-lettered, which is
 * "zero dropped messages" failing on the very transition #637 is about.
 *
 * The hold ends in one of two ways: a spawn on this node, which flushes it
 * into the new instance, or this timer, which dead-letters it.  Nothing else
 * discharges it — a reconcile that concludes "not the host" deliberately does
 * not, because a joining node's view answers `false` several times before it
 * can see that it hosts (see `ClusterSingletonManager.holdWhileHostingIsUndecided`).
 * So the timer is not a rare backstop, and a node that genuinely will not host
 * reports its dead letters this much later than it did before #637 — the
 * CHANGELOG's migration note for that change says so.
 *
 * This is the **floor**; the hold actually used is
 * {@link SINGLETON_HOST_DISAGREEMENT_HOLD_GOSSIP_ROUNDS} rounds of the cluster's
 * configured gossip, when that is longer (#1285).  Two seconds is two rounds at
 * the default cadence (`DEFAULT_GOSSIP_INTERVAL_MS` in `src/util/Constants.ts`),
 * so the default cluster holds exactly as long as before.  The derivation lives
 * in the manager, which can see the cluster, because this module imports
 * nothing from its own subsystem (see the header).
 *
 * Deliberately far below {@link DEFAULT_SINGLETON_HAND_OVER_TIMEOUT_MS}: that
 * one waits on another node's cooperation, this one waits on our own view
 * catching up.  If two rounds of gossip have not delivered that, holding
 * longer is holding a message for a host that is not coming.
 */
export const SINGLETON_HOST_DISAGREEMENT_HOLD_MS = 2_000;

/**
 * How many rounds of the cluster's configured gossip the host-disagreement
 * hold lasts at least (#1285) — see {@link SINGLETON_HOST_DISAGREEMENT_HOLD_MS}.
 *
 * Two, because the window is one round (a joining node is `up` in its peers'
 * views a round before its own) and the second is margin for the round that was
 * already in flight when the message arrived.
 */
export const SINGLETON_HOST_DISAGREEMENT_HOLD_GOSSIP_ROUNDS = 2;

/**
 * How often an outstanding {@link SingletonHandOverRequest} is re-sent while
 * the hand-over is still waiting (#949).
 *
 * A cadence rather than a count, and **not optional**, because it is not a
 * tuning knob — it is what makes the exchange correct at all. `Cluster._sendEnvelope`
 * is fire-and-forget: a frame sent while a handshake is still open competes for
 * {@link MAX_PENDING_FRAMES} and the oldest are dropped, so a single request can
 * simply never arrive.  Without a re-send that is indistinguishable from a peer
 * refusing to stand down, and the incoming host pays the whole
 * {@link DEFAULT_SINGLETON_HAND_OVER_TIMEOUT_MS} before hosting anyway.
 *
 * It also covers a peer whose manager appears *after* the request was sent —
 * a node calling `start()` or `ref()` a moment later than the incoming host.
 *
 * Half a second gives twenty attempts inside the default timeout, which is the
 * same order as the fifteen retries the singleton config block proposes (#855),
 * and re-sending is free of side effects: a peer with no instance acknowledges
 * again, and a peer already standing down is already on the requester's list.
 */
export const SINGLETON_HAND_OVER_RETRY_INTERVAL_MS = 500;

/**
 * How many fruitless seed-contact rounds pass before a node still stuck in
 * `joining` or `weakly-up` says why (#1351, #1493).
 *
 * The check behind this is exact rather than heuristic — no `up` member is
 * known and no self-election is scheduled, which together mean nothing can
 * promote this node — so the count is not there to raise confidence in the
 * diagnosis. It is there because the same condition holds *legitimately* for
 * the first few seconds of every cold start, while the peer that will form
 * the cluster is still coming up. A node that reports on the first round
 * would cry wolf on every ordinary simultaneous start.
 *
 * Three rounds is nine seconds at the default `seed-retry-interval` of 3 s —
 * long enough to cover a peer that is merely slow to boot (the case that
 * prompted the number was a peer taking about nine seconds to answer its
 * first `hello`), short enough that the line still arrives while an operator
 * is watching the start-up they just triggered.
 *
 * A count of rounds rather than a duration, because it is the *rounds* that
 * carry the evidence: each one is a full pass over the seed list with nothing
 * to show for it. A node configured with a slow retry interval has asked for
 * a correspondingly slower verdict.
 */
export const COLD_START_STALL_AFTER_SEED_ROUNDS = 3;

/**
 * How many distinct unclaimed wire-frame kinds a node names in its log before
 * it stops reporting new ones (#1178).
 *
 * `Cluster.onUnhandledWire` receives every frame kind that is not one of the
 * core ones — each extension's kinds arrive there and are dispatched from the
 * handler registry — and a kind nobody registered is either an extension this
 * node did not start or a peer speaking a protocol it does not know. Both are
 * worth one line; neither is worth one line per frame, because a rolling
 * upgrade produces them at message rate.
 *
 * A cap and not merely a remembered set, because `kind` arrives **off the
 * wire**: a peer inventing a fresh kind per frame would otherwise grow that
 * set without bound, which is the memory-growth shape this codebase caps
 * everywhere else it accepts a peer-supplied string. Eight is comfortably
 * above the number of wire kinds the framework's own extensions register
 * together, so an honest heterogeneous deployment never reaches it — and a
 * sender that does reach it has already been reported eight times.
 *
 * The counter is deliberately *not* capped with it: `actor_unhandled_total`
 * is the rate signal, and suppressing that is what #1179 is for.
 */
export const MAX_REPORTED_UNCLAIMED_WIRE_KINDS = 8;

/**
 * How many distinct configuration divergences a node reports before it stops
 * naming new ones (#844).
 *
 * `Cluster.checkConfigurationAgreement` latches on the **pair** — the fact and
 * the peer — rather than on the fact alone, because "the wire cap disagrees"
 * with no address in it is not something an operator can act on when the
 * second and third peers are the misconfigured ones.  That makes the latch set
 * grow with the member map, whose own cap an operator may set to `0`, so it
 * needs a bound of its own: both halves of the key come from gossip, and this
 * codebase caps every set keyed on peer-supplied strings.
 *
 * Thirty-two is several times the product an honest deployment produces — a
 * divergence is normally one setting across the nodes on the wrong side of a
 * rolling deploy — and reaching it means the node has already reported
 * thirty-two of them.
 *
 * The *enforcement* is deliberately not capped with it: barring a diverging
 * peer from placement is derived from the member record on every call, so it
 * stays correct for every peer whether or not its divergence was one of the
 * ones reported.
 */
export const MAX_REPORTED_CONFIGURATION_MISMATCHES = 32;

/**
 * The configuration fact carrying `SerializationExtension.bindingsDigest()` —
 * which serializers a node has and which classes it binds to them (#450).
 * Compared for equality like any other fact.  Named like a configuration path
 * by the facts' convention, though no HOCON key holds it: what it states is
 * what the code registered.
 */
export const SERIALIZATION_BINDINGS_DIGEST_FACT = 'actor-ts.serialization.bindings-digest';

/**
 * The configuration fact carrying the ids of every serializer a node can
 * decode, sorted and comma-separated (#450).  Compared by **containment**,
 * not equality: a peer agrees when it can decode every id this node encodes
 * a bound body with, so node types that deliberately register different
 * serializers can still agree.  A fact value is capped at 128 characters,
 * which is about thirty ids; a longer list is not published, and then not
 * checked.
 */
export const SERIALIZATION_DECODABLE_IDS_FACT = 'actor-ts.serialization.decodable-ids';

/**
 * How many characters of a peer-supplied frame `kind` reach a log line, and
 * therefore how much of one this node remembers (#1178).
 *
 * `isWireFrame` enforces only that `kind` is a string — unknown kinds pass on
 * purpose, so extensions can define their own — which leaves its length and
 * its contents entirely to the sender. Sixty-four characters is several times
 * the longest kind the framework itself registers
 * (`cluster-client-envelope`), so a real one is never clipped, and it bounds
 * both the log line and the entry `Cluster` keeps to avoid repeating itself.
 *
 * A length, not a format, for the same reason {@link MAX_NODE_INCARNATION_LENGTH} is:
 * the rule has to admit whatever an extension names its frames, including one
 * this build has never heard of.
 */
export const MAX_LOGGED_WIRE_KIND_LENGTH = 64;

/**
 * How many characters of each part of a node address — system name, host,
 * port — reach a log line when the address may be a peer's choice (#936).
 *
 * Per part rather than over the rendered `system@host:port`, because the host
 * and port are what an operator acts on and the system name comes first: one
 * bound over the whole string let a long system name push both off the end of
 * the line.  253 is the longest DNS name, so a real host is never clipped, and
 * three parts at this bound still keep the line finite.
 */
export const MAX_LOGGED_ADDRESS_PART_LENGTH = 253;

/**
 * How many characters of a free-form, peer-supplied string — a region path, an
 * entity id — reach a log line (#1220).
 *
 * Wider than {@link MAX_LOGGED_WIRE_KIND_LENGTH} because what it bounds is
 * longer by nature: a region path carries the system name, the guardian and the
 * type name, and an entity id is whatever the application chose.  256 keeps a
 * real path whole and still keeps one frame from writing an unbounded line.
 */
export const MAX_LOGGED_WIRE_TEXT_LENGTH = 256;

/**
 * How often each `EnvelopeTrust` refusal reason may reach the log, whatever
 * the refusal rate (#877).
 *
 * A folded WARN rather than a line per refusal, for the reason
 * `ClusterClientReceptionist.countSenderMismatch` states one seam over: an
 * envelope *is* a frame, so there is nothing to fold within one, and an
 * unthrottled line would let a peer write this node's log at message rate —
 * log amplification handed to the party whose probe was just turned away
 * (#131). The counter carries the rate; this only bounds the prose.
 *
 * Thirty seconds because the line's job is to be *noticed*, not to be
 * complete. The first refusal of each reason is reported at once, so an
 * operator who has just turned `untrusted-mode` on sees a missing allow-list
 * entry immediately; what this spaces out is the second thousand.
 *
 * Read by both wire seams through the one `EnvelopeTrust` a node builds, which
 * is why it is a constant here rather than a field on an options type: there
 * is no deployment in which the useful value differs, and a knob for it would
 * be a knob for how loud an attacker may make this node's log.
 */
export const ENVELOPE_REFUSAL_REPORT_INTERVAL_MS = 30_000;

/**
 * How often `Cluster` may log that it refused to send a frame to an address
 * that is neither a member nor a node it already holds a connection to (#936).
 *
 * The same thirty seconds as {@link ENVELOPE_REFUSAL_REPORT_INTERVAL_MS}, for
 * the same reason: the first refusal is reported at once and the rest are
 * folded into the next line, because a peer that embeds hostile refs in every
 * message it sends would otherwise decide how often this node logs.
 */
export const OUTBOUND_REFUSAL_REPORT_INTERVAL_MS = 30_000;

/**
 * How far ahead of a sender's established clock a gossip frame's `sequence`
 * may run once that sender has a high-water mark on the receiver (#1262).
 *
 * The sequence is a wall-clock stamp — a node numbers its frames
 * `max(previous + 1, Date.now())` — so a genuine frame sits at the sender's
 * clock offset from the receiver, give or take delivery delay.  The receiver
 * learns that offset from the frames it accepts and admits up to this much
 * beyond it.  It is also the most a frame admitted at the edge can *pin*: the
 * real sender, stamping its own clock, is past such a mark again once this
 * much time has gone by.  Before, the bound was `now + maxVersionSkewMs` (five
 * minutes, and a day before that), so one restamped capture refused the
 * sender's own frames for that long.
 *
 * Ten seconds covers what moves a genuine frame ahead of the offset the
 * receiver has learned: an offset learned from a first frame that was itself
 * delayed (a congested link, a paused receiver), and an NTP slew.  A forward
 * clock *step* larger than this is what
 * {@link GOSSIP_SEQUENCE_AHEAD_RESET_AFTER_MS} recovers from.
 */
export const GOSSIP_SEQUENCE_LEAD_MS = 10_000;

/**
 * How many per-sender gossip budgets `Cluster` holds before it sweeps out the
 * ones that have refilled (#1105).
 *
 * A full budget is the same as no entry at all, so the sweep loses nothing;
 * what it bounds is a peer that hands this node frames under ever-new
 * connection identities.  What survives a sweep is the senders active within
 * the last second, which the inbound connection cap already bounds.
 */
export const GOSSIP_SENDER_BUDGET_SWEEP_THRESHOLD = 1_024;

/**
 * How fast the learned clock offset of a gossip sender may rise, in
 * milliseconds per millisecond — one millisecond per second (#1262).
 *
 * The offset only ever rises, so a delayed frame or a paused receiver (both of
 * which make a frame look *older*) cannot tighten the bound under a healthy
 * sender.  Rising is rate-limited because every frame admitted at the edge of
 * {@link GOSSIP_SEQUENCE_LEAD_MS} would otherwise raise the offset by the lead
 * and the next frame's bound with it — a frame per second walking the mark an
 * hour ahead in an hour.  A thousand parts per million is twenty times the
 * drift of an undisciplined quartz clock, so a sender that drifts forward is
 * followed; one that *steps* forward is not, by design.
 */
export const GOSSIP_SEQUENCE_OFFSET_DRIFT_PER_MS = 0.001;

/**
 * How long a sender's gossip must have been refused as running too far ahead,
 * with nothing from it accepted in between, before the receiver forgets the
 * sender's learned clock and judges its next frame as a first frame — against
 * `maxVersionSkewMs` again (#1262).
 *
 * The escape hatch for a forward clock step larger than
 * {@link GOSSIP_SEQUENCE_LEAD_MS}: without it the step would be followed only
 * at {@link GOSSIP_SEQUENCE_OFFSET_DRIFT_PER_MS}, which for a one-minute step
 * is most of a day of refusing the sender's own gossip.  It is no shortcut for
 * an injector: any genuine frame accepted in between restarts the count, so
 * reaching it means keeping the real sender's frames out for this long, which
 * an injector able to do that achieves without the hatch.
 */
export const GOSSIP_SEQUENCE_AHEAD_RESET_AFTER_MS = 60_000;

/**
 * How many too-far-ahead frames, at least, {@link GOSSIP_SEQUENCE_AHEAD_RESET_AFTER_MS}
 * has to have seen before it forgets a sender's clock — so a single stray frame
 * at each end of the window is not a "streak" (#1262).
 */
export const GOSSIP_SEQUENCE_AHEAD_RESET_MIN_FRAMES = 3;

/**
 * How many events `JournalRememberEntitiesStore` lets accumulate behind its
 * last snapshot before it folds the stream into a new one and deletes the
 * prefix (#649).
 *
 * The actual interval is the larger of this and the size of the last
 * snapshot, so the cost of a compaction — a read of the stream and one
 * snapshot event — is paid at most once per that many appends, and a
 * coordinator start reads at most one snapshot plus one interval of tail.
 * A thousand keeps that tail well under a second to replay on every in-tree
 * journal, while a type with steady passivation churn still compacts often
 * enough that its log stops growing.
 */
export const REMEMBER_ENTITIES_COMPACTION_MIN_EVENTS = 1_000;

/**
 * The most frames one registry gossip round may be split into (#1305, #1261).
 *
 * A round is the Receptionist's or the pub-sub mediator's whole registry,
 * sent as consecutive frames to one peer when it does not fit in a single
 * frame, and applied by the receiver only once every part has arrived.  The
 * receiver buffers a round's parts until then, so this is also the bound on
 * how many frames one sender can make it hold: each part is at most the
 * transport's frame cap.  A round needing more parts is not sent, and the
 * sender says so.  64 frames of the default 16 MiB cap is far past any
 * registry the per-sender claim quotas would accept anyway.
 */
export const MAX_GOSSIP_ROUND_PARTS = 64;

/**
 * How long the pub-sub mediator gathers local subscription churn before it
 * pushes its topic list to every peer, in milliseconds (#1261).
 *
 * Every local subscribe, unsubscribe and subscriber death used to send the
 * whole list to every peer on the spot, so a burst of N subscriptions cost N
 * full sends per peer — O(peers x topics x name length) per event.  Holding
 * the push this long turns the burst into one send per peer.  It is short
 * because it is also latency the eager push exists to remove: a publish
 * right after a subscribe waits it out before the peers know.
 */
export const PUBSUB_EAGER_GOSSIP_COALESCE_MS = 10;
