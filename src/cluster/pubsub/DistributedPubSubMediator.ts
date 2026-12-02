import { match, P } from 'ts-pattern';
import { Actor } from '../../Actor.js';
import { ActorRef } from '../../ActorRef.js';
import type { Cancellable } from '../../Scheduler.js';
import { DeadLetter, Terminated } from '../../SystemMessages.js';
import { BidirectionalMultiMap } from '../../util/BidirectionalMultiMap.js';
import { DEFAULT_GOSSIP_INTERVAL_MS } from '../../util/Constants.js';
import { SenderClaimQuota } from '../../util/SenderClaimQuota.js';
import { SystemActorNames, SystemGroups, systemActorPath } from '../../internal/SystemPaths.js';
import {
  DEFAULT_MAX_REMOTE_NODES_PER_TOPIC,
  DEFAULT_MAX_SUBSCRIBERS_PER_TOPIC,
  DEFAULT_MAX_TOPIC_NAME_LENGTH,
  DEFAULT_MAX_TOPICS,
  DEFAULT_MAX_TOPICS_CLAIMED_PER_SENDER,
  DistributedPubSubOptionsValidator,
} from './DistributedPubSubOptions.js';
import type { DistributedPubSubOptions, DistributedPubSubOptionsType } from './DistributedPubSubOptions.js';
import { MemberRemoved, MemberUp } from '../ClusterEvents.js';
import { MAX_GOSSIP_ROUND_PARTS, PUBSUB_EAGER_GOSSIP_COALESCE_MS } from '../Constants.js';
import { GossipRoundAssembler, gossipWireBytes, splitGossipEntries, WIDEST_GOSSIP_ROUND_FIELDS } from '../GossipRounds.js';
import { NodeAddress } from '../NodeAddress.js';
import type { WireMessage } from '../Protocol.js';
import { RemoteActorRef } from '../RemoteActorRef.js';
import {
  AuthenticatedPubSubMessage,
  CurrentTopics,
  GetTopics,
  Publish,
  PubSubEnvelope,
  Subscribe,
  SubscribeAcknowledgment,
  SubscribeRejected,
  type PubSubGossipMessage,
  type PubSubPublishMessage,
  type PubSubPublishOneMessage,
  type PubSubSubscribeRejectionReason,
  type PubSubWireMessage,
  Unsubscribe,
  UnsubscribeAcknowledgment,
  UnsubscribeAll,
} from './Messages.js';

/**
 * Well-known path at which every node hosts its DistributedPubSubMediator.
 * Remote publishes target this path so the receiving mediator can fan out
 * to its local subscribers.
 */
export function mediatorPath(systemName: string): string {
  return systemActorPath(systemName, SystemGroups.clusterPubSub, SystemActorNames.pubSubMediator);
}

/** What the mediator accepts — from local actors and from remote mediators. */
export type MediatorMessage =
  | Subscribe
  | Unsubscribe
  | UnsubscribeAll
  | Publish
  | GetTopics
  | AuthenticatedPubSubMessage
  | PubSubPublishMessage
  | PubSubPublishOneMessage;

/**
 * Everything the mediator can find in its mailbox, including system traffic.
 * `Terminated` is in the union because the mediator watches its subscribers:
 * without the arm it would fall through to `onUnhandled` and a stopped
 * subscriber would never be removed (the shape of #709).
 */
export type MediatorInbox = MediatorMessage | Terminated;

/**
 * Where a topic's rotation stands — mutable on purpose, and held inside the
 * {@link TopicState} rather than in a `Map<topic, number>` of its own: a
 * cursor-only map would be one more registry to bound and to prune, while a
 * field is created and dropped with the topic it rotates over.
 *
 * The membership it rotates over no longer lives beside it — it moved into
 * `subscriptions` (#1037) — so `TopicState` *is* now a second map keyed by
 * topic, which this note previously argued against.  What the argument was
 * really about survives the move: there is still exactly one place that
 * decides a topic is finished ({@link DistributedPubSubMediator.maybeDropTopic}),
 * and the cursors are created and dropped there rather than needing a prune
 * of their own.
 */
type RotationCursor = { nextCandidateIndex: number };

/**
 * What a topic holds *besides* its local subscribers, which are one side of
 * the `subscriptions` relation instead.
 */
type TopicState = {
  /** Remote node addresses with at least one subscriber for this topic. */
  readonly remoteNodes: Set<string>;
  /**
   * Rotation for an anycast this node originates — it walks local subscribers
   * *and* remote claimants.
   */
  readonly originatedAnycast: RotationCursor;
  /**
   * Rotation for an anycast that already crossed a hop — it walks local
   * subscribers only, the sending mediator having chosen this node already.
   *
   * Separate from {@link TopicState.originatedAnycast} because the two
   * walk differently sized candidate lists.  Sharing one cursor meant the
   * inbound path wrote it back modulo the *local* count, leaving it below
   * that count for good and pinning every subsequent originated anycast to a
   * local subscriber — the remote half of the rotation was reachable only
   * after as many originated publishes in a row as there are local
   * subscribers.  A symmetric work queue, where every node both hosts workers
   * and publishes, alternates the two paths and so never got there (#155).
   */
  readonly forwardedAnycast: RotationCursor;
};

/** The cap a {@link Subscribe} ran into, and the value that cap was set to. */
type CapRefusal = {
  readonly reason: PubSubSubscribeRejectionReason;
  readonly limit: number;
};

/**
 * What the mediator knows about one local subscriber: where to send, and in
 * which shape.
 *
 * The shape lives here rather than per subscription because an actor has one
 * `onReceive` — see {@link Subscribe.deliverWithOrigin} — and because this
 * entry's lifetime already follows the subscriber's exactly: written with its
 * first subscription, dropped with its last.
 */
type SubscriberEntry = {
  readonly ref: ActorRef;
  readonly deliverWithOrigin: boolean;
};

/**
 * Cluster-wide publish/subscribe bus.  Every node hosts one mediator
 * which keeps a local Map<topic, subscribers> and gossip-replicates
 * the topic→node set so Publish can reach every subscriber with at
 * most one remote hop.
 *
 * Full-state gossip, not deltas: on its own timer, each mediator pushes
 * every topic name it holds local subscribers for to one random `up` peer,
 * and the receiver replaces that sender's contribution wholesale, so a
 * topic missing from the frame is dropped for that node.  A local
 * subscribe or unsubscribe, and a member reaching `up`, push the same set
 * to every `up` peer at once; the periodic round is the anti-entropy
 * behind those.
 *
 * A `Publish` is a broadcast by default and an anycast with
 * `delivery = 'one-subscriber'` — one subscriber cluster-wide, chosen by a
 * rotation over local subscribers and remote claimant nodes (#155).
 *
 * Every registry the mediator keeps is **bounded and watched**.  Three
 * axes grew without limit before: local subscribers per topic, distinct
 * topics (reachable from a peer's gossip, not just from local calls), and
 * remote claimants per topic.  Publish fan-out walks all three, so an
 * unbounded registry is a publish-latency problem as much as a memory one
 * (#139).
 */
export class DistributedPubSubMediator extends Actor<MediatorInbox> {
  private readonly topics = new Map<string, TopicState>();
  private gossipTimer: Cancellable | null = null;
  /**
   * The pending coalesced push to every peer, if one is scheduled — see
   * {@link eagerGossip}.  At most one at a time, which is the coalescing.
   */
  private eagerGossipTimer: Cancellable | null = null;
  private unsubscribeWire: (() => void) | null = null;
  private unsubscribeCluster: (() => void) | null = null;
  private version = 0;
  /** Numbers the rounds a topic list too large for one frame is sent in (#1261). */
  private gossipRound = 0;
  /** Parts of each peer's multi-frame round, held until it is complete. */
  private readonly gossipRounds = new GossipRoundAssembler<string>();
  /** What the last round could not send, so the warning is not repeated per send. */
  private lastGossipShortfall = '';
  /**
   * Peers whose first gossip frame this mediator has answered.
   *
   * A frame that *arrives* establishes the one thing a push cannot: that
   * the sender is running and its wire hook is registered.  Answering it is
   * therefore the half of the exchange that cannot be dropped for want of a
   * listener — see {@link handleGossip} for why that matters.
   *
   * Keyed by address string, and cleared for a peer by {@link forgetNode},
   * so a node that leaves and rejoins is answered again rather than treated
   * as still holding the registry it lost when it restarted.
   */
  private readonly answeredPeers = new Set<string>();

  /**
   * Which local subscribers each topic has, and which topics each subscriber
   * holds — one object owning both directions (#1037).  The reverse direction
   * is what `Terminated` needs: it carries only a ref, and deciding whether
   * that ref may be unwatched by scanning every topic would be O(topics) on a
   * path a subscriber controls the rate of.
   *
   * Keyed by **path string** on the subscriber side, never by ref identity:
   * `Terminated` carries the cell's own `self` ref, which need not be the
   * object that subscribed.
   */
  private readonly subscriptions = new BidirectionalMultiMap<string, string>(); // topic ↔ subscriber path
  /**
   * The {@link SubscriberEntry} behind each subscriber path — the fan-out
   * target, the delivery shape it asked for, and what `unwatch` needs.
   * Written with a subscriber's first subscription, dropped when its last one
   * goes, so its lifetime follows the relation exactly.
   */
  private readonly subscriberRefs = new Map<string, SubscriberEntry>();

  readonly options: DistributedPubSubOptionsType;

  private readonly maxSubscribersPerTopic: number;
  private readonly maxTopics: number;
  private readonly maxRemoteNodesPerTopic: number;
  private readonly maxTopicsClaimedPerSender: number;
  private readonly maxTopicNameLength: number;
  private readonly sendToDeadLettersWhenNoSubscribers: boolean;

  constructor(options: DistributedPubSubOptions) {
    super();
    this.options = options as DistributedPubSubOptionsType;
    new DistributedPubSubOptionsValidator().validate(this.options);
    this.maxSubscribersPerTopic = this.options.maxSubscribersPerTopic ?? DEFAULT_MAX_SUBSCRIBERS_PER_TOPIC;
    this.maxTopics = this.options.maxTopics ?? DEFAULT_MAX_TOPICS;
    this.maxRemoteNodesPerTopic = this.options.maxRemoteNodesPerTopic ?? DEFAULT_MAX_REMOTE_NODES_PER_TOPIC;
    this.maxTopicsClaimedPerSender = this.options.maxTopicsClaimedPerSender ?? DEFAULT_MAX_TOPICS_CLAIMED_PER_SENDER;
    this.maxTopicNameLength = this.options.maxTopicNameLength ?? DEFAULT_MAX_TOPIC_NAME_LENGTH;
    this.sendToDeadLettersWhenNoSubscribers = this.options.sendToDeadLettersWhenNoSubscribers ?? true;
  }

  override preStart(): void {
    const cluster = this.options.cluster;
    this.unsubscribeWire = cluster._onWire('pubsub-gossip', (message, from) =>
      this.handleGossip(message as unknown as PubSubGossipMessage, from),
    );
    // Remote publishes arrive via the envelope handler, not the wire hook.
    this.unsubscribeCluster = cluster.subscribe((evt) =>
      match(evt)
        .with(P.instanceOf(MemberRemoved), (e) => this.onMemberRemoved(e))
        .with(P.instanceOf(MemberUp), () => this.onMemberUp())
        .otherwise(() => this.onOtherClusterEvent()),
    );
    const interval = this.options.gossipIntervalMs ?? DEFAULT_GOSSIP_INTERVAL_MS;
    this.gossipTimer = this.system.scheduler.scheduleAtFixedRateFunction(interval, interval, () => this.gossipTick());
  }

  override postStop(): void {
    this.unsubscribeWire?.();
    this.unsubscribeCluster?.();
    this.gossipTimer?.cancel();
    this.eagerGossipTimer?.cancel();
    this.eagerGossipTimer = null;
  }

  override onReceive(message: MediatorInbox): void {
    match(message)
      .with(P.instanceOf(Subscribe), (m) => this.onSubscribe(m))
      .with(P.instanceOf(Unsubscribe), (m) => this.onUnsubscribe(m))
      .with(P.instanceOf(UnsubscribeAll), (m) => this.onUnsubscribeAll(m))
      .with(P.instanceOf(Publish), (m) => this.onPublish(m))
      .with(P.instanceOf(GetTopics), (m) => this.onGetTopics(m))
      // Remote Publish forwarded from another mediator, with the connection's
      // peer attached by the envelope handler.
      .with(P.instanceOf(AuthenticatedPubSubMessage), (m) => this.onAuthenticatedPubSubMessage(m))
      // The same two frames with no authenticated origin — a wire-shaped
      // object that reached this mailbox some other way.  Still routed, so a
      // subscriber that does not authorise keeps working, but delivered as
      // having come from nowhere rather than from this node.
      .with({ kind: 'pubsub-publish' }, (m) => this.onPubSubPublish(m, null))
      .with({ kind: 'pubsub-publish-one' }, (m) => this.onPubSubPublishOne(m, null))
      .otherwise((m) => this.onUnhandled(m));
  }

  /* ----------------------------- Command handlers ----------------------------- */

  private onSubscribe(message: Subscribe): void {
    const key = message.ref.path.toString();
    const changed = !this.subscriptions.has(message.topic, key);
    if (changed) {
      // The name bound is one of the caps: a name over it is never held, so
      // it can never reach the duplicate path above this check.
      const refusal = this.capRefusal(message.topic);
      if (refusal) {
        this.log.warn(
          `[pubsub] refusing a subscription to '${message.topic}' by ${key} — ` + `${refusal.reason} (${refusal.limit}) is full`,
        );
        this.replyToSubscriber(message, new SubscribeRejected(message.topic, refusal.reason, refusal.limit));
        return;
      }
    }
    this.getOrCreateTopicState(message.topic);
    // Booked on every accepted Subscribe, duplicate or not: only the pair is
    // idempotent, while the delivery shape the message carries is a statement
    // the subscriber is making again.
    this.rememberSubscription(message);
    if (changed) this.version++;
    this.log.debug(
      `[pubsub] subscribe '${message.topic}' by ${key} `
        + `(local subs now: ${this.subscriptions.get(message.topic).size}; ${changed ? 'new' : 'duplicate'})`,
    );
    this.replyToSubscriber(message, new SubscribeAcknowledgment(message));
    // Eager broadcast: peers learn about the new subscription within
    // one hop, deterministically.  Without this the random-peer-per-
    // tick gossip leaves a probabilistic gap (~1/2^N for N ticks)
    // where a publish-immediately-after-subscribe misses the new
    // subscriber.  Periodic gossip continues to handle anti-entropy.
    // Coalesced with whatever other churn follows it closely (#1261).
    if (changed) this.eagerGossip();
  }

  private onUnsubscribe(message: Unsubscribe): void {
    const key = message.ref.path.toString();
    let changed = false;
    if (this.subscriptions.delete(message.topic, key)) {
      this.forgetSubscriber(key, message.ref);
      this.version++;
      changed = true;
      this.maybeDropTopic(message.topic);
    }
    this.log.debug(`[pubsub] unsubscribe '${message.topic}' by ${key} (${changed ? 'removed' : 'not subscribed'})`);
    this.sender.forEach((s) => s.tell(new UnsubscribeAcknowledgment(message)));
    if (changed) this.eagerGossip();
  }

  private onUnsubscribeAll(message: UnsubscribeAll): void {
    if (this.dropSubscriber(message.ref)) this.eagerGossip();
  }

  /**
   * A watched subscriber stopped.  `Unsubscribe` is caller-cooperative and a
   * stopped actor cannot send one, so without this arm every subscriber that
   * dies mid-subscription stays in its topics, keeps them alive against the
   * topic cap, and costs a dead-lettered `tell` on every publish.
   */
  override onTerminated(message: Terminated): void {
    if (this.dropSubscriber(message.actor)) this.eagerGossip();
  }

  private onGetTopics(message: GetTopics): void {
    message.replyTo.tell(new CurrentTopics(Array.from(this.topics.keys()).sort()));
  }

  /** Broadcast or anycast — the only thing `delivery` decides. */
  private onPublish<T>(message: Publish<T>): void {
    if (message.delivery === 'one-subscriber') {
      this.publishToOneSubscriber(message);
      return;
    }
    this.publishToAllSubscribers(message);
  }

  private publishToAllSubscribers<T>(message: Publish<T>): void {
    const state = this.topics.get(message.topic);
    const remoteNodes = state ? this.remoteCandidatesOf(state) : [];
    this.log.debug(
      `[pubsub] publish '${message.topic}' → ${this.subscriptions.get(message.topic).size} local `
        + `+ ${remoteNodes.length} remote node(s)`,
    );
    // A `Publish` instance in this mailbox can only have come from a local
    // actor: the wire carries JSON, so no peer can mint the class, and the
    // mediator's own path is claimed by the per-path envelope handler, which
    // wraps whatever arrives.  This node is therefore the honest origin.
    const delivered = this.deliverLocal(message.topic, message.message, this.selfOrigin());
    const payload: PubSubPublishMessage = {
      kind: 'pubsub-publish',
      topic: message.topic,
      body: message.message,
    };
    for (const node of remoteNodes) this.sendWire(node, payload);
    if (delivered === 0 && remoteNodes.length === 0) this.deadLetter(message.topic, message.message);
  }

  /**
   * Anycast: exactly one subscriber, cluster-wide, gets the body.
   *
   * Candidates are this node's local subscribers listed individually plus one
   * entry per remote node claiming the topic.  Node granularity for the remote
   * half is not a simplification but the finest the registry supports: #80
   * deliberately dropped per-node subscriber counts from the gossip frame, so
   * how many subscribers sit behind a claim is not knowable here.  Akka's
   * group anycast routes at exactly the same granularity.
   *
   * Selection rotates a per-topic cursor instead of drawing at random.  A work
   * queue is the reason the mode exists and low-volume queues are where a
   * uniform draw shows: ten tasks over three workers leaves one of them idle
   * often enough to look like a bug.  A rotation also gives a test something
   * to assert, where a distribution only gives it something to sample.
   *
   * The cursor is {@link SubscriberSet.originatedAnycast} and belongs to this
   * path alone — {@link onPubSubPublishOne} rotates a shorter candidate list
   * and keeps its own.
   */
  private publishToOneSubscriber<T>(message: Publish<T>): void {
    const state = this.topics.get(message.topic);
    const localSubscribers = this.localSubscribersOf(message.topic);
    const remoteNodes = state ? this.remoteCandidatesOf(state) : [];
    const candidateCount = localSubscribers.length + remoteNodes.length;
    this.log.debug(
      `[pubsub] publish '${message.topic}' to one of ${localSubscribers.length} local `
        + `+ ${remoteNodes.length} remote candidate(s)`,
    );
    if (!state || candidateCount === 0) {
      this.deadLetter(message.topic, message.message);
      return;
    }
    const index = this.rotate(state.originatedAnycast, candidateCount);
    const local = localSubscribers[index];
    if (local) {
      if (!this.tellSubscriber(local, message.topic, message.message, this.selfOrigin())) {
        this.deadLetter(message.topic, message.message);
      }
      return;
    }
    this.sendWire(remoteNodes[index - localSubscribers.length]!, {
      kind: 'pubsub-publish-one',
      topic: message.topic,
      body: message.message,
    });
  }

  /**
   * A publish frame that came off a connection, so the peer behind it is
   * known.  Re-dispatched on `kind` here rather than in {@link onReceive},
   * because only the wrapper carries the identity the two handlers need — and
   * the wrapper is exactly what a peer cannot forge.
   *
   * The inner frame is still entirely peer-chosen, so a `kind` this mediator
   * has no arm for lands in {@link onUnhandled} just as an unwrapped one does.
   */
  private onAuthenticatedPubSubMessage(message: AuthenticatedPubSubMessage): void {
    match(message.message)
      .with({ kind: 'pubsub-publish' }, (m) => this.onPubSubPublish(m, message.peer))
      .with({ kind: 'pubsub-publish-one' }, (m) => this.onPubSubPublishOne(m, message.peer))
      .otherwise((m) => this.onUnhandled(m));
  }

  private onPubSubPublish(message: PubSubPublishMessage, origin: NodeAddress | null): void {
    // Zero local subscribers here means the sending node acted on a topic
    // claim we no longer honour — the message travelled a hop and reached
    // nobody, which is exactly what dead letters are for.
    if (this.deliverLocal(message.topic, message.body, origin) === 0) {
      this.deadLetter(message.topic, message.body);
    }
  }

  /**
   * An anycast that crossed a hop.  The sending mediator already chose this
   * node, so the only choice left is which local subscriber — and a topic with
   * none means the claim it routed on is stale, the same dead-letter case as
   * {@link onPubSubPublish}.  It is deliberately not re-routed: a second hop
   * would trade the at-most-one-hop guarantee for a race with the gossip that
   * is about to correct the sender anyway.
   *
   * Rotates {@link SubscriberSet.forwardedAnycast}, not the cursor
   * {@link publishToOneSubscriber} uses — see that field for why one cursor
   * across both lists starved the remote half.
   */
  private onPubSubPublishOne(message: PubSubPublishOneMessage, origin: NodeAddress | null): void {
    const state = this.topics.get(message.topic);
    const subscribers = this.localSubscribersOf(message.topic);
    if (!state || subscribers.length === 0) {
      this.deadLetter(message.topic, message.body);
      return;
    }
    const target = subscribers[this.rotate(state.forwardedAnycast, subscribers.length)]!;
    if (!this.tellSubscriber(target, message.topic, message.body, origin)) {
      this.deadLetter(message.topic, message.body);
    }
  }

  /**
   * Something the dispatch table has no arm for.  Version skew across a
   * rolling upgrade has a silent direction — a mediator that predates a frame
   * kind used to drop it here without a delivery, a dead letter or a log line,
   * which from the outside is indistinguishable from a healthy cluster with
   * nothing to do.  This node can only fix its own half of that, and does:
   * whatever it cannot route becomes observable (#155).
   *
   * The hand-rolled `deadLetters.tell(new DeadLetter(…))` this used to end
   * with was the prototype for `Actor.unhandled`, so it now calls that
   * instead (#1178).  Same letter, same recipient, plus the counter — which
   * matters here more than anywhere, since version skew produces these at
   * message rate and the dead-letter store that would otherwise count them is
   * `off` by default.
   */
  private onUnhandled(message: MediatorInbox | PubSubWireMessage): void {
    const kind = (message as { kind?: unknown } | null)?.kind;
    this.log.warn(
      `[pubsub] no handler for '${String(kind ?? message)}' → dead letters — `
        + 'a peer may be speaking a newer wire protocol than this node',
    );
    this.unhandled(message);
  }

  /** Fan out to local subscribers; returns how many actually got the body. */
  private deliverLocal<T>(topic: string, body: T, origin: NodeAddress | null): number {
    let delivered = 0;
    for (const path of this.subscriptions.get(topic)) {
      const entry = this.subscriberRefs.get(path);
      if (entry && this.tellSubscriber(entry, topic, body, origin)) delivered++;
    }
    return delivered;
  }

  /**
   * A topic's local subscriber entries, in subscription order — the local half
   * of the anycast candidate list, and the reason the rotation stays
   * positional.  `subscriptions` holds paths, so this is where they are
   * resolved back to what `tell` needs.
   */
  private localSubscribersOf(topic: string): SubscriberEntry[] {
    const entries: SubscriberEntry[] = [];
    for (const path of this.subscriptions.get(topic)) {
      const entry = this.subscriberRefs.get(path);
      if (entry) entries.push(entry);
    }
    return entries;
  }

  /**
   * One delivery attempt, in the shape this subscriber asked for.  A
   * subscriber that throws costs only itself.
   */
  private tellSubscriber<T>(entry: SubscriberEntry, topic: string, body: T, origin: NodeAddress | null): boolean {
    const payload = entry.deliverWithOrigin ? new PubSubEnvelope(topic, body, origin) : body;
    try {
      entry.ref.tell(payload as never);
      return true;
    } catch (e) {
      this.log.warn(`pubsub: subscriber ${entry.ref} threw on delivery`, e);
      return false;
    }
  }

  /**
   * This node, as the origin of a publish that started here.
   *
   * A separate helper only so the two local-publish call sites cannot drift
   * apart from each other, and so the claim they make has one place to be
   * read: the address is this node's own, never a value off the wire.
   */
  private selfOrigin(): NodeAddress {
    return this.options.cluster.selfAddress;
  }

  /**
   * Remote nodes claiming `topic`, this node excluded — one anycast candidate
   * and one broadcast envelope each.  Self is filtered because a stale claim
   * naming us would otherwise cost a wire round trip back into this mailbox.
   *
   * Sorted by address, and that is load-bearing for the anycast half: the
   * rotation is positional, while `remoteNodes` is a `Set` whose insertion
   * order `handleGossip` re-draws on every round — it deletes the sending
   * peer from every topic and re-adds it, so a claimant migrates to the end
   * of the order simply by gossiping.  A cursor over that walks no rotation
   * at all: a peer can be served twice running or skipped for a full turn,
   * purely from gossip timing.  Sorting costs O(n log n) per publish over a
   * list already capped by `maxRemoteNodesPerTopic` and, in practice, by the
   * cluster size — against a broadcast that then sends one frame per entry,
   * it does not register.
   */
  private remoteCandidatesOf(state: TopicState): NodeAddress[] {
    const candidates: NodeAddress[] = [];
    for (const nodeString of [...state.remoteNodes].sort()) {
      const node = NodeAddress.parse(nodeString);
      if (node.equals(this.options.cluster.selfAddress)) continue;
      candidates.push(node);
    }
    return candidates;
  }

  /** Advance one rotation cursor, returning the index it handed out. */
  private rotate(cursor: RotationCursor, candidateCount: number): number {
    const index = cursor.nextCandidateIndex % candidateCount;
    cursor.nextCandidateIndex = (index + 1) % candidateCount;
    return index;
  }

  /**
   * Route a publish that reached nobody to the system's dead letters.
   *
   * Silence was the old behaviour and it hides the single most common
   * pub-sub mistake — a typo in a topic name looks identical to a topic
   * whose subscribers have not gossiped in yet.  The `recipient` is the
   * mediator rather than a subscriber because there was none; the topic
   * travels in the `DeadLetter`'s message via the log line below it.
   */
  private deadLetter<T>(topic: string, body: T): void {
    if (!this.sendToDeadLettersWhenNoSubscribers) return;
    this.log.debug(`[pubsub] publish '${topic}' reached no subscriber → dead letters`);
    this.system.deadLetters.tell(new DeadLetter(body, this.sender.toNullable(), this.self));
  }

  /* --------------------------------- Gossip ---------------------------------- */

  private gossipTick(): void {
    const peers = this.options.cluster.upMembers().filter((m) => !m.address.equals(this.options.cluster.selfAddress));
    if (peers.length === 0) return;
    const frames = this.buildGossipFrames();
    // Push to one random peer — epidemic dissemination.
    const target = peers[Math.floor(Math.random() * peers.length)]!;
    this.sendGossip(target.address, frames);
  }

  /**
   * Send the current subscription state to **every** peer, within
   * {@link PUBSUB_EAGER_GOSSIP_COALESCE_MS}.  Used after local subscribe /
   * unsubscribe so a follow-up publish doesn't have to wait several gossip
   * ticks for the random-peer-per-tick scheme to reach every node — and after
   * a member reaches `up`, which is both the first chance to tell that member
   * anything and the retry for every peer that was not yet listening when we
   * subscribed (#1193).  Periodic `gossipTick` continues to run as
   * steady-state anti-entropy.
   *
   * Coalesced rather than sent on the spot (#1261): every call inside the
   * window shares one push, built when it fires, so a burst of N churn events
   * costs one full-list send per peer instead of N.  Built at fire time is
   * what keeps it correct — the receiver replaces this node's claims with the
   * list wholesale, so the one push has to carry the state the burst ended
   * in, not the state any single event saw.  Runs on the actor system's
   * scheduler, like {@link gossipTick}, and is cancelled in {@link postStop}.
   */
  private eagerGossip(): void {
    if (this.eagerGossipTimer !== null) return;
    this.eagerGossipTimer = this.system.scheduler.scheduleOnceFunction(PUBSUB_EAGER_GOSSIP_COALESCE_MS, () =>
      this.flushEagerGossip(),
    );
  }

  /** The push {@link eagerGossip} scheduled: the current list to every `up` peer. */
  private flushEagerGossip(): void {
    this.eagerGossipTimer = null;
    const peers = this.options.cluster.upMembers().filter((m) => !m.address.equals(this.options.cluster.selfAddress));
    if (peers.length === 0) return;
    const frames = this.buildGossipFrames();
    for (const peer of peers) {
      this.sendGossip(peer.address, frames);
    }
  }

  /** Every frame of one round to one peer, in order — the receiver needs them all. */
  private sendGossip(to: NodeAddress, frames: ReadonlyArray<PubSubGossipMessage>): void {
    for (const frame of frames) this.sendWire(to, frame);
  }

  /**
   * The local topic list, as one frame or as the frames of one round.
   *
   * The receiver replaces this node's claims with what arrives, so a list too
   * large for the transport's frame cap cannot be sent as a slice: it goes
   * out as a round, applied once complete (#1261).  It used to go out as one
   * frame regardless, which the transport now drops at the sender and the
   * peer used to answer by dropping the whole connection.
   */
  private buildGossipFrames(): PubSubGossipMessage[] {
    const whole = this.buildGossip();
    const budget = this.options.cluster.transport.maxFrameBytes ?? Number.POSITIVE_INFINITY;
    if (!Number.isFinite(budget) || gossipWireBytes(whole) <= budget) {
      this.reportGossipShortfall(0, 0, false);
      return [whole];
    }
    const envelopeBytes = gossipWireBytes({ ...this.gossipFrameOf([]), ...WIDEST_GOSSIP_ROUND_FIELDS });
    // `"topic",` — the comma is counted for every entry, one more than the
    // encoder writes, so the sum errs high.
    const split = splitGossipEntries(whole.entries, envelopeBytes, budget, (topic) => gossipWireBytes(topic) + 1);
    this.reportGossipShortfall(split.oversize, split.largestOversizeBytes, split.tooManyParts);
    if (split.tooManyParts) return [];
    const round = this.gossipRound++;
    const parts = split.frames.length;
    return split.frames.map((part, index) => ({ ...this.gossipFrameOf(part), round, part: index, parts }));
  }

  /**
   * Say what a round could not carry — once per change, not once per send.
   * Both cases leave a peer's view of this node incomplete, and neither
   * resolves itself: a topic name longer than a frame, or a topic list
   * needing more frames than a round may have.
   */
  private reportGossipShortfall(oversize: number, largestBytes: number, tooManyParts: boolean): void {
    const shortfall = oversize > 0 || tooManyParts ? `${oversize}/${largestBytes}/${tooManyParts}` : '';
    if (shortfall === this.lastGossipShortfall) return;
    this.lastGossipShortfall = shortfall;
    if (tooManyParts) {
      this.log.warn(
        `[pubsub] the local topic list needs more than ${MAX_GOSSIP_ROUND_PARTS} gossip frames `
          + "at the transport's max-frame-bytes, so it is not gossiped and peers do not see it",
      );
    }
    if (oversize > 0) {
      this.log.warn(
        `[pubsub] ${oversize} topic name(s) are left out of gossip — the longest is ${largestBytes} bytes, `
          + "more than one frame can carry at the transport's max-frame-bytes",
      );
    }
  }

  private localTopics(): string[] {
    // Only topic names — the receiver doesn't use the per-topic
    // subscriber lists (it only tracks "node N has at least one
    // subscriber for topic T"), so omitting them keeps the wire
    // payload proportional to the topic count, not the subscriber
    // count.  See `handleGossip` for the consuming side.
    // Walks `topics` rather than `subscriptions.lefts()` so the order stays
    // the topic-registry order it has always been, not subscription order.
    const entries: string[] = [];
    for (const topic of this.topics.keys()) {
      if (!this.subscriptions.hasLeft(topic)) continue;
      entries.push(topic);
    }
    return entries;
  }

  /** The whole local topic list in one frame — what is sent whenever it fits. */
  private buildGossip(): PubSubGossipMessage {
    return this.gossipFrameOf(this.localTopics());
  }

  private gossipFrameOf(entries: ReadonlyArray<string>): PubSubGossipMessage {
    return {
      kind: 'pubsub-gossip',
      from: this.options.cluster.selfAddress.toJSON(),
      entries,
      version: this.version,
    };
  }

  /**
   * Keyed on the connection's peer, not on `message.from`.  The gossip
   * *replaces* the sender's contribution wholesale — that is how a node's
   * unsubscribes propagate — so trusting the payload's self-declared address
   * let any peer name another node and wipe every topic subscription that node
   * had registered cluster-wide (#582).
   *
   * The caps apply here too, and that is the half that matters most: a peer
   * naming 100 000 topics it "has subscribers for" allocates 100 000 entries
   * on every receiver, and no local `Subscribe` had to be involved.  A claim
   * over a cap is dropped and logged rather than refused on the wire — the
   * frame is otherwise well-formed, and dropping the connection over it
   * would let one noisy peer cost a healthy link.
   *
   * Two bounds apply, and neither touches local subscribes (#1074).  A claim
   * that would open a topic this mediator does not track yet is held to
   * {@link maxTopics} counted over the topics only peers claim — a pool of
   * its own, which used to be the same budget a local `Subscribe` spends, so
   * a peer naming `maxTopics` topics denied every local subscription to a new
   * one.  And each sender holds at most {@link maxTopicsClaimedPerSender}
   * claims ({@link SenderClaimQuota}), so the first peer to fill that pool
   * cannot deny it to the others.
   */
  private handleGossip(message: PubSubGossipMessage, from: NodeAddress): void {
    const senderAddr = from.toString();
    const frameEntries = Array.isArray(message.entries) ? message.entries : [];
    const outcome = this.gossipRounds.offer(senderAddr, message, frameEntries);
    if (outcome.kind === 'invalid') {
      this.log.warn(`[pubsub] dropped a gossip frame from ${senderAddr} — ${outcome.reason}`);
      return;
    }
    if (outcome.kind === 'complete') this.applyGossip(senderAddr, outcome.entries);
    this.answerFirstFrame(senderAddr, from);
  }

  /** Replace `senderAddr`'s topic claims with one complete topic list. */
  private applyGossip(senderAddr: string, entries: ReadonlyArray<string>): void {
    // First, clear any remote-node claims this sender used to have — we
    // always replace its contribution wholesale to stay in sync.
    for (const [topic, state] of this.topics) {
      state.remoteNodes.delete(senderAddr);
      this.maybeDropTopic(topic);
    }
    const quota = new SenderClaimQuota(this.maxTopicsClaimedPerSender);
    let refusedByCaps = 0;
    let refusedNames = 0;
    for (const topic of entries) {
      // The names are the peer's choice, so the length bound a local
      // Subscribe is held to applies here as well (#1261) — and a frame is
      // JSON, so an entry need not be a string at all.
      if (typeof topic !== 'string' || topic.length > this.maxTopicNameLength) {
        refusedNames++;
        continue;
      }
      const existing = this.topics.get(topic);
      // A name repeated in one frame is one claim, already held.
      if (existing?.remoteNodes.has(senderAddr) === true) continue;
      if (!existing && this.peerOnlyTopicCount() >= this.maxTopics) {
        refusedByCaps++;
        continue;
      }
      if (existing && existing.remoteNodes.size >= this.maxRemoteNodesPerTopic) {
        refusedByCaps++;
        continue;
      }
      if (!quota.take()) continue;
      this.getOrCreateTopicState(topic).remoteNodes.add(senderAddr);
    }
    if (refusedByCaps > 0 || quota.refused > 0) {
      this.log.warn(
        `[pubsub] dropped ${refusedByCaps + quota.refused} topic claim(s) gossiped by ${senderAddr}, `
          + `which now holds ${quota.claimed} — ${quota.refused} past maxTopicsClaimedPerSender `
          + `(${this.maxTopicsClaimedPerSender}), ${refusedByCaps} because maxTopics (${this.maxTopics}, `
          + `topics only peers claim) / maxRemoteNodesPerTopic (${this.maxRemoteNodesPerTopic}) is full`,
      );
    }
    if (refusedNames > 0) {
      this.log.warn(
        `[pubsub] dropped ${refusedNames} topic claim(s) gossiped by ${senderAddr} whose name is not a string `
          + `or is longer than maxTopicNameLength (${this.maxTopicNameLength})`,
      );
    }
  }

  /**
   * Hand this node's topics back to a peer the first time it gossips.
   * Answered on any of its frames, a round's first part included: the frame
   * proves the sender is up and routing, whether or not its round is
   * complete yet.
   */
  private answerFirstFrame(senderAddr: string, from: NodeAddress): void {
    // Answer the first frame each peer sends.  Both sides push their state
    // when membership moves, but a push is aimed at an address, not at a
    // listener: a node joins its cluster before it starts the extension that
    // registers this hook, so a push sent into that window reaches a
    // `Cluster` with nowhere to route it and is dropped without a trace.
    // Whichever mediator starts last hears from nobody — every peer announced
    // itself while it was not yet listening — and a broadcast it publishes
    // then reaches only the subset it happens to have learnt, which is what
    // made the second burst of `12-pubsub-fanout` stall on one node while the
    // first burst, published from the node that started first, always
    // arrived (#1193).
    //
    // This frame is proof of the opposite: the sender is up and routing.
    // Handing our state back along it makes the exchange symmetric however
    // the two startups interleaved.  Once per peer — answering every frame
    // would double the steady gossip rate, and `gossipTick` remains the
    // anti-entropy that covers whatever this does not.
    if (!this.answeredPeers.has(senderAddr)) {
      this.answeredPeers.add(senderAddr);
      this.sendGossip(from, this.buildGossipFrames());
    }
  }

  private onMemberRemoved(e: MemberRemoved): void {
    this.forgetNode(e.member.address);
  }

  /**
   * A peer reached `up` — push our topics to it, rather than only counting
   * the event.
   *
   * {@link onSubscribe} already refuses the random-peer-per-tick bet for the
   * subscribe event, and its comment spells out the odds it refuses.  But
   * {@link eagerGossip} takes the membership it sees *at subscribe time* as
   * final, so a mediator that subscribes before its cluster has converged
   * broadcasts to nobody — and nothing ever asked again, because this arm
   * only bumped `version`, a field every receiver ignores.  The membership
   * half of the same bet was left standing (#1193).
   *
   * Re-broadcasting rather than addressing the new member alone is not just
   * the cheaper thing to write.  The subscribe-time broadcast may have
   * reached a *subset* — a peer whose own mediator was not yet listening
   * drops the frame — so every membership change is also the retry that
   * those peers never got.  The payload is topic names, and a member comes
   * up far less often than a topic is published to; `eagerGossip` already
   * accepts the same cost on every local subscribe.
   *
   * A frame can still land before the recipient has registered its own wire
   * hook — a node joins its cluster before it starts the extensions that use
   * it — which is exactly why a frame is *answered* rather than only sent;
   * see {@link answeredPeers}.
   */
  private onMemberUp(): void {
    this.version++;
    // `updateMember` writes the member before it emits, so the new peer is
    // already in `upMembers()` here and this reaches it.
    this.eagerGossip();
  }

  private onOtherClusterEvent(): void {
    /* other events ignored */
  }

  private forgetNode(addr: NodeAddress): void {
    const key = addr.toString();
    // Dropped with the claims, so a rejoin is answered rather than assumed
    // to still hold what it had before it left.
    this.answeredPeers.delete(key);
    this.gossipRounds.forget(key);
    for (const [topic, state] of this.topics) {
      state.remoteNodes.delete(key);
      this.maybeDropTopic(topic);
    }
  }

  /* ---------------------------------- Helpers --------------------------------- */

  private getOrCreateTopicState(topic: string): TopicState {
    let state = this.topics.get(topic);
    if (!state) {
      state = {
        remoteNodes: new Set(),
        originatedAnycast: { nextCandidateIndex: 0 },
        forwardedAnycast: { nextCandidateIndex: 0 },
      };
      this.topics.set(topic, state);
    }
    return state;
  }

  /**
   * Drop a topic once nothing holds it — no local subscriber and no remote
   * claim.  The single place that prunes `topics`, and the reason the cursors
   * need no pruning of their own: they are dropped with the entry that carries
   * them.  The guard used to be written out at four call sites, which is three
   * chances for the two halves of "finished" to disagree.
   */
  private maybeDropTopic(topic: string): void {
    const state = this.topics.get(topic);
    if (!state) return;
    if (!this.subscriptions.hasLeft(topic) && state.remoteNodes.size === 0) {
      this.topics.delete(topic);
    }
  }

  /**
   * How many tracked topics have no local subscriber — the pool a peer's
   * claims are held to by {@link maxTopics} (#1074).  Every topic with a local
   * subscriber has an entry in {@link topics}, so the difference is exact.
   */
  private peerOnlyTopicCount(): number {
    return this.topics.size - this.subscriptions.leftSize;
  }

  /**
   * The cap a fresh local subscription to `topic` would breach, or `null` when
   * there is room.  A topic with no local subscriber yet is a new entry in the
   * local pool, and there the topic cap is the one at stake rather than the
   * per-topic subscriber cap.
   *
   * `maxTopics` counts `subscriptions.leftSize` here — the topics with a local
   * subscriber — and not `topics`, which also holds topics only peers claim
   * (#1074).  Counting those let a peer's gossip spend the budget a local
   * `Subscribe` needs.  The peer-only topics are bounded on the gossip side
   * instead ({@link peerOnlyTopicCount}), so dropping them from this count
   * leaves no pool unbounded.  A topic a peer claims is not thereby free to
   * subscribe to locally: its first local subscriber spends a local slot like
   * any other.
   */
  private capRefusal(topic: string): CapRefusal | null {
    if (topic.length > this.maxTopicNameLength) {
      return { reason: 'maxTopicNameLength', limit: this.maxTopicNameLength };
    }
    const locallyHeld = this.subscriptions.hasLeft(topic);
    if (!locallyHeld && this.subscriptions.leftSize >= this.maxTopics) {
      return { reason: 'maxTopics', limit: this.maxTopics };
    }
    if (locallyHeld && this.subscriptions.get(topic).size >= this.maxSubscribersPerTopic) {
      return { reason: 'maxSubscribersPerTopic', limit: this.maxSubscribersPerTopic };
    }
    return null;
  }

  /**
   * Answer a `Subscribe` on its `replyTo`, falling back to the sender.
   *
   * Neither is guaranteed: `mediator.tell(new Subscribe(…))` from outside an
   * actor has no sender, and `replyTo` is optional.  A refusal that reaches
   * nobody is worth a log line — an acknowledgment that does is not.
   */
  private replyToSubscriber(message: Subscribe, reply: SubscribeAcknowledgment | SubscribeRejected): void {
    const target = message.replyTo ?? this.sender.toNullable();
    if (target) {
      target.tell(reply as never);
      return;
    }
    if (reply instanceof SubscribeRejected) {
      this.log.warn(
        `[pubsub] ${reply} could not be delivered — the Subscribe carried no replyTo ` + 'and arrived without a sender',
      );
    }
  }

  /**
   * Book a local subscription and start watching the subscriber.  A subscriber
   * on several topics is watched once — `hasRight` is what distinguishes its
   * first subscription from a later one.
   *
   * The entry is rewritten on every subscription, not only the first, so a
   * subscriber that changes its mind about {@link Subscribe.deliverWithOrigin}
   * gets what it just asked for.  The shape is per subscriber by design — see
   * that field — so the last word wins rather than the first.
   */
  private rememberSubscription(message: Subscribe): void {
    const key = message.ref.path.toString();
    if (!this.subscriptions.hasRight(key)) this.context.watch(message.ref);
    this.subscriberRefs.set(key, {
      ref: message.ref,
      deliverWithOrigin: message.deliverWithOrigin,
    });
    this.subscriptions.add(message.topic, key);
  }

  /**
   * Drop the death watch once a subscriber's last subscription is gone.  The
   * pair itself is already removed by the caller; there is nothing else to
   * unlink, because the relation prunes a participant that holds nothing.
   */
  private forgetSubscriber(key: string, ref: ActorRef): void {
    if (this.subscriptions.hasRight(key)) return;
    this.subscriberRefs.delete(key);
    this.context.unwatch(ref);
  }

  /**
   * Remove `ref` from every topic it subscribed to — the shared body of
   * `UnsubscribeAll` and `Terminated`.  Returns whether anything changed, so
   * the caller only pays for an eager gossip round when it did.
   *
   * Reads the subscriber's own side of the relation rather than scanning every
   * topic, which is what the reverse direction is for: a mass termination of
   * per-request subscribers would otherwise cost O(topics) each.
   */
  private dropSubscriber(ref: ActorRef): boolean {
    const key = ref.path.toString();
    // Snapshotted before the drop: `getKeys` hands back the live set, which
    // `deleteRight` is about to empty out from under the loop.
    const subscribed = [...this.subscriptions.getKeys(key)];
    if (!this.subscriptions.deleteRight(key)) return false;
    this.subscriberRefs.delete(key);
    this.context.unwatch(ref);
    for (const topic of subscribed) {
      this.version++;
      this.maybeDropTopic(topic);
    }
    return true;
  }

  private sendWire(to: NodeAddress, message: PubSubWireMessage): void {
    if (message.kind === 'pubsub-gossip') {
      // Gossip frames ride on the raw transport — they're system traffic.
      this.options.cluster.transport.send(to, message as unknown as WireMessage);
      return;
    }
    // Wrap in envelope so the receiver's Cluster routes it into the
    // mediator actor.  Publishes are "user" messages from the wire POV.
    //
    // Addressed with the **recipient's** system name, which is what
    // `NodeAddress` carries.  It used to be this node's, and a cluster whose
    // members share one system name — the ordinary shape — never noticed:
    // `Cluster.dispatchEnvelope` matches its per-path handler on the whole
    // path, so a frame naming the wrong system missed it and was delivered by
    // generic path resolution instead, which strips the system authority and
    // resolves to the very same mediator.  The delivery looked identical and
    // was not: that route hands over the raw body with no sender, so a
    // subscriber that asked for `deliverWithOrigin` silently got `null` from
    // every peer whose system name differed from ours (#706).
    this.options.cluster._sendEnvelope(to, {
      kind: 'envelope',
      to: mediatorPath(to.systemName),
      from: null,
      body: message,
    });
  }
}
