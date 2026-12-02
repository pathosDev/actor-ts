import { describe, expect, test } from 'bun:test';
import { Actor } from '../../../../../src/Actor.js';
import type { ActorRef } from '../../../../../src/ActorRef.js';
import { Cluster } from '../../../../../src/cluster/Cluster.js';
import { ClusterOptions } from '../../../../../src/cluster/ClusterOptions.js';
import { InMemoryTransport } from '../../../../../src/cluster/Transport.js';
import { NodeAddress } from '../../../../../src/cluster/NodeAddress.js';
import { Member } from '../../../../../src/cluster/Member.js';
import {
  Publish,
  Subscribe,
  SubscribeAcknowledgment,
  SubscribeRejected,
  Unsubscribe,
} from '../../../../../src/cluster/pubsub/index.js';
import { DistributedPubSubMediator } from '../../../../../src/cluster/pubsub/DistributedPubSubMediator.js';
import {
  DistributedPubSubOptions,
  type DistributedPubSubOptionsBuilder,
} from '../../../../../src/cluster/pubsub/DistributedPubSubOptions.js';
import { DeadLetter } from '../../../../../src/SystemMessages.js';
import { LogLevel, NoopLogger } from '../../../../../src/Logger.js';
import type { BidirectionalMultiMap } from '../../../../../src/util/BidirectionalMultiMap.js';
import { TestKit } from '../../../../../src/testkit/TestKit.js';
import { TestKitOptions } from '../../../../../src/testkit/TestKitOptions.js';
import type { TestProbe } from '../../../../../src/testkit/TestProbe.js';
import { awaitCondition } from '../../../../util/AwaitCondition.js';

/**
 * #139 — three registries in the mediator grew without a bound: local
 * subscribers per topic, distinct topics, and the remote nodes claiming a
 * topic.  Publish fan-out walks all three, so bounding them is a latency
 * guarantee as much as a memory one.  #857 adds the HOCON knobs and the
 * dead-letter escape for a publish that reached nobody.
 *
 * Every case here runs against a **directly spawned** mediator rather than
 * the extension's: the caps are per-mediator options, and holding the
 * instance is also what gives the gossip case a handle on the private
 * `handleGossip` the wire hook would otherwise own.
 */

type Node = {
  readonly kit: TestKit;
  readonly cluster: Cluster;
};

/** A spawned mediator plus the private surface the cap assertions read. */
type Mediator = {
  readonly ref: ActorRef<unknown>;
  readonly internals: MediatorInternals;
};

/** Private surface the cap assertions need — read-only, never mutated here. */
interface MediatorInternals {
  readonly topics: Map<string, { remoteNodes: Set<string> }>;
  /** topic ↔ subscriber path (#1037) — local membership lives here now. */
  readonly subscriptions: BidirectionalMultiMap<string, string>;
  readonly subscriberRefs: Map<string, unknown>;
  handleGossip(
    message: { kind: 'pubsub-gossip'; from: unknown; entries: ReadonlyArray<string>; version: number },
    from: NodeAddress,
  ): void;
}

class Subscriber extends Actor<unknown> {
  override onReceive(): void {}
}

async function startNode(systemName: string, port: number): Promise<Node> {
  const kitOptions = TestKitOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  const kit = TestKit.create(systemName, kitOptions);
  const clusterOptions = ClusterOptions.create()
    .withHost('h')
    .withPort(port)
    .withSeeds([])
    .withTransport(new InMemoryTransport(new NodeAddress(systemName, 'h', port)))
    .withFailureDetector({ heartbeatIntervalMs: 50, unreachableAfterMs: 200, downAfterMs: 400 })
    .withGossipIntervalMs(80);
  const cluster = await Cluster.join(kit.system, clusterOptions);
  return { kit, cluster };
}

async function stopNode(node: Node): Promise<void> {
  await node.cluster.leave();
  await node.kit.system.terminate();
}

/**
 * Spawn a mediator we hold the instance of.  The extension owns the one at
 * the well-known path and hands back only a ref, which is not enough to read
 * the topic map or drive gossip directly.
 */
async function spawnMediator(
  node: Node,
  name: string,
  mediatorOptions: DistributedPubSubOptionsBuilder,
): Promise<Mediator> {
  let captured: DistributedPubSubMediator | null = null;
  const ref = node.kit.system.spawn(() => {
    captured = new DistributedPubSubMediator(mediatorOptions);
    return captured;
  }, name);
  await awaitCondition(() => captured !== null, {
    timeoutMs: 4_000, label: `the ${name} instance was captured`,
  });
  return { ref: ref as ActorRef<unknown>, internals: captured! as unknown as MediatorInternals };
}

/** Subscribe to the system's dead letters so an unrouted publish is visible. */
function watchDeadLetters(node: Node): TestProbe {
  const probe = node.kit.createTestProbe();
  node.kit.system.eventStream.subscribe(probe, DeadLetter);
  return probe;
}

describe('DistributedPubSub — subscriber and topic caps (#139)', () => {
  test('a Subscribe past maxSubscribersPerTopic is answered with SubscribeRejected', async () => {
    const node = await startNode('ps-cap-topic', 51401);
    const mediatorOptions = DistributedPubSubOptions.create()
      .withCluster(node.cluster)
      .withGossipIntervalMs(100)
      .withMaxSubscribersPerTopic(1);
    const mediator = await spawnMediator(node, 'capped-per-topic', mediatorOptions);

    const first = node.kit.createTestProbe();
    const second = node.kit.createTestProbe();
    mediator.ref.tell(new Subscribe('news', first, first));
    await first.expectMessageType(SubscribeAcknowledgment, 500);

    mediator.ref.tell(new Subscribe('news', second, second));
    const rejected = await second.expectMessageType(SubscribeRejected, 500);
    expect(rejected.topic).toBe('news');
    expect(rejected.reason).toBe('maxSubscribersPerTopic');
    expect(rejected.limit).toBe(1);

    // Refused means refused: a publish must not reach the second probe.
    mediator.ref.tell(new Publish('news', 'headline'));
    await first.expectMessage('headline', 500);
    await second.expectNoMessage(60);

    await stopNode(node);
  });

  test('a Subscribe to a new topic past maxTopics is answered with SubscribeRejected', async () => {
    const node = await startNode('ps-cap-topics', 51402);
    const mediatorOptions = DistributedPubSubOptions.create()
      .withCluster(node.cluster)
      .withGossipIntervalMs(100)
      .withMaxTopics(1);
    const mediator = await spawnMediator(node, 'capped-topics', mediatorOptions);

    const probe = node.kit.createTestProbe();
    mediator.ref.tell(new Subscribe('first-topic', probe, probe));
    await probe.expectMessageType(SubscribeAcknowledgment, 500);

    mediator.ref.tell(new Subscribe('second-topic', probe, probe));
    const rejected = await probe.expectMessageType(SubscribeRejected, 500);
    expect(rejected.reason).toBe('maxTopics');
    expect(rejected.limit).toBe(1);

    // Joining a topic that already exists still works — the cap is on how
    // many topics exist, not on how often the map is touched.
    const other = node.kit.createTestProbe();
    mediator.ref.tell(new Subscribe('first-topic', other, other));
    await other.expectMessageType(SubscribeAcknowledgment, 500);

    await stopNode(node);
  });

  test('gossiped topic claims are capped too — a peer cannot allocate topics at will', async () => {
    // The axis that needs no local Subscribe at all: `handleGossip` used to
    // create an entry for every topic name a peer sent.
    const node = await startNode('ps-cap-gossip', 51403);
    const mediatorOptions = DistributedPubSubOptions.create()
      .withCluster(node.cluster)
      .withGossipIntervalMs(100)
      .withMaxTopics(3);
    const mediator = await spawnMediator(node, 'capped-gossip', mediatorOptions);

    const peer = new NodeAddress('ps-cap-gossip', 'h', 51499);
    const flood = Array.from({ length: 500 }, (_, i) => `fake-topic-${i}`);
    mediator.internals.handleGossip(
      { kind: 'pubsub-gossip', from: peer.toJSON(), entries: flood, version: 1 },
      peer,
    );

    expect(mediator.internals.topics.size).toBe(3);

    await stopNode(node);
  });

  test('#1074 — a local Subscribe after a gossip flood is still acknowledged', async () => {
    // `maxTopics` used to be one budget shared by local subscribes and peer
    // claims, so a peer naming `maxTopics` topics denied every local Subscribe
    // to a new one — and kept doing so, since the claims are renewed each round.
    const node = await startNode('ps-cap-shared-budget', 51421);
    const mediatorOptions = DistributedPubSubOptions.create()
      .withCluster(node.cluster)
      .withGossipIntervalMs(60_000)
      .withMaxTopics(10);
    const mediator = await spawnMediator(node, 'shared-budget', mediatorOptions);

    const peer = new NodeAddress('ps-cap-shared-budget', 'h', 51499);
    const flood = Array.from({ length: 10 }, (_, i) => `peer-topic-${i}`);
    mediator.internals.handleGossip(
      { kind: 'pubsub-gossip', from: peer.toJSON(), entries: flood, version: 1 },
      peer,
    );
    expect(mediator.internals.topics.size).toBe(10);

    const probe = node.kit.createTestProbe();
    mediator.ref.tell(new Subscribe('orders', probe, probe));
    await probe.expectMessageType(SubscribeAcknowledgment, 500);

    await stopNode(node);
  });

  test('#1074 — the local budget counts only topics with a local subscriber', async () => {
    // The other side of the split: a topic a peer claims does not become free
    // to subscribe to locally once the local budget is spent.
    const node = await startNode('ps-cap-local-budget', 51422);
    const mediatorOptions = DistributedPubSubOptions.create()
      .withCluster(node.cluster)
      .withGossipIntervalMs(60_000)
      .withMaxTopics(1);
    const mediator = await spawnMediator(node, 'local-budget', mediatorOptions);

    const probe = node.kit.createTestProbe();
    mediator.ref.tell(new Subscribe('mine', probe, probe));
    await probe.expectMessageType(SubscribeAcknowledgment, 500);

    const peer = new NodeAddress('ps-cap-local-budget', 'h', 51499);
    mediator.internals.handleGossip(
      { kind: 'pubsub-gossip', from: peer.toJSON(), entries: ['theirs'], version: 1 },
      peer,
    );
    expect(mediator.internals.topics.has('theirs')).toBe(true);

    mediator.ref.tell(new Subscribe('theirs', probe, probe));
    const rejected = await probe.expectMessageType(SubscribeRejected, 500);
    expect(rejected.reason).toBe('maxTopics');

    await stopNode(node);
  });

  test('#1074 — one sender may claim at most maxTopicsClaimedPerSender topics; senders do not share it', async () => {
    const node = await startNode('ps-cap-per-sender', 51423);
    const mediatorOptions = DistributedPubSubOptions.create()
      .withCluster(node.cluster)
      .withGossipIntervalMs(60_000)
      .withMaxTopics(1_000)
      .withMaxTopicsClaimedPerSender(5);
    const mediator = await spawnMediator(node, 'per-sender', mediatorOptions);

    const loud = new NodeAddress('ps-cap-per-sender', 'h', 51498);
    const quiet = new NodeAddress('ps-cap-per-sender', 'h', 51499);
    const claimsOf = (sender: NodeAddress): number => Array.from(mediator.internals.topics.values())
      .filter((state) => state.remoteNodes.has(sender.toString())).length;

    // A repeated name is one claim, not two.
    const loudEntries = ['repeat', 'repeat', ...Array.from({ length: 50 }, (_, i) => `loud-${i}`)];
    mediator.internals.handleGossip(
      { kind: 'pubsub-gossip', from: loud.toJSON(), entries: loudEntries, version: 1 },
      loud,
    );
    mediator.internals.handleGossip(
      { kind: 'pubsub-gossip', from: quiet.toJSON(), entries: ['quiet-0', 'quiet-1', 'loud-0'], version: 1 },
      quiet,
    );

    expect(claimsOf(loud)).toBe(5);
    expect(mediator.internals.topics.get('loud-3')?.remoteNodes.has(loud.toString())).toBe(true);
    expect(mediator.internals.topics.has('loud-4')).toBe(false);
    expect(claimsOf(quiet)).toBe(3);

    await stopNode(node);
  });

  test('a stopped subscriber is dropped by death watch, freeing its slot', async () => {
    const node = await startNode('ps-death-watch', 51404);
    const mediatorOptions = DistributedPubSubOptions.create()
      .withCluster(node.cluster)
      .withGossipIntervalMs(100)
      .withMaxSubscribersPerTopic(1);
    const mediator = await spawnMediator(node, 'watched-mediator', mediatorOptions);

    const doomed = node.kit.system.spawn(Subscriber, 'doomed-subscriber');
    const waiting = node.kit.createTestProbe();
    // Mailbox order makes this deterministic — `doomed` takes the only slot.
    mediator.ref.tell(new Subscribe('watched', doomed));
    mediator.ref.tell(new Subscribe('watched', waiting, waiting));
    await waiting.expectMessageType(SubscribeRejected, 500);

    doomed.stop();

    // Retrying the subscribe *is* the probe for "the stopped subscriber is
    // gone" — there is no other observable, and a fixed sleep would guess.
    let accepted: unknown = null;
    await awaitCondition(async () => {
      mediator.ref.tell(new Subscribe('watched', waiting, waiting));
      const reply = await waiting.receiveOne(1_000);
      if (reply instanceof SubscribeAcknowledgment) { accepted = reply; return true; }
      return false;
    }, { timeoutMs: 4_000, intervalMs: 25, label: 'death watch released the stopped subscriber' });
    expect(accepted).toBeInstanceOf(SubscribeAcknowledgment);
    expect(mediator.internals.subscriptions.get('watched').size).toBe(1);
    // The stopped subscriber left nothing on either side (#1037): the slot
    // coming back proves only that the forward entry went.
    expect(mediator.internals.subscriptions.size).toBe(1);
    expect(mediator.internals.subscriberRefs.size).toBe(1);

    await stopNode(node);
  });

  test('Unsubscribe frees the slot the cap was holding', async () => {
    const node = await startNode('ps-cap-release', 51405);
    const mediatorOptions = DistributedPubSubOptions.create()
      .withCluster(node.cluster)
      .withGossipIntervalMs(100)
      .withMaxSubscribersPerTopic(1);
    const mediator = await spawnMediator(node, 'release-mediator', mediatorOptions);

    const holder = node.kit.createTestProbe();
    const waiting = node.kit.createTestProbe();
    mediator.ref.tell(new Subscribe('slot', holder, holder));
    await holder.expectMessageType(SubscribeAcknowledgment, 500);
    mediator.ref.tell(new Subscribe('slot', waiting, waiting));
    await waiting.expectMessageType(SubscribeRejected, 500);

    mediator.ref.tell(new Unsubscribe('slot', holder));
    mediator.ref.tell(new Subscribe('slot', waiting, waiting));
    await waiting.expectMessageType(SubscribeAcknowledgment, 500);

    await stopNode(node);
  });
});

describe('DistributedPubSub — topic-name bound and coalesced eager gossip (#1261)', () => {
  test('a Subscribe naming a topic longer than maxTopicNameLength is answered with SubscribeRejected', async () => {
    const node = await startNode('ps-cap-name', 51424);
    const mediatorOptions = DistributedPubSubOptions.create()
      .withCluster(node.cluster)
      .withGossipIntervalMs(60_000)
      .withMaxTopicNameLength(8);
    const mediator = await spawnMediator(node, 'capped-name', mediatorOptions);

    const probe = node.kit.createTestProbe();
    mediator.ref.tell(new Subscribe('exactly8', probe, probe));
    await probe.expectMessageType(SubscribeAcknowledgment, 500);

    mediator.ref.tell(new Subscribe('nine-long', probe, probe));
    const rejected = await probe.expectMessageType(SubscribeRejected, 500);
    expect(rejected.topic).toBe('nine-long');
    expect(rejected.reason).toBe('maxTopicNameLength');
    expect(rejected.limit).toBe(8);
    expect(mediator.internals.topics.has('nine-long')).toBe(false);
    expect(mediator.internals.subscriptions.hasLeft('nine-long')).toBe(false);

    await stopNode(node);
  });

  test('a gossiped topic name longer than maxTopicNameLength is dropped on receipt', async () => {
    // The names in a peer's frame are untrusted input: bounding only local
    // subscribes would leave the receiving side holding whatever a peer sends.
    const node = await startNode('ps-cap-name-gossip', 51425);
    const mediatorOptions = DistributedPubSubOptions.create()
      .withCluster(node.cluster)
      .withGossipIntervalMs(60_000)
      .withMaxTopicNameLength(8);
    const mediator = await spawnMediator(node, 'capped-name-gossip', mediatorOptions);

    const peer = new NodeAddress('ps-cap-name-gossip', 'h', 51499);
    mediator.internals.handleGossip(
      {
        kind: 'pubsub-gossip',
        from: peer.toJSON(),
        entries: ['short', 'x'.repeat(5_000), 'exactly8', 42 as unknown as string],
        version: 1,
      },
      peer,
    );

    expect([...mediator.internals.topics.keys()].sort()).toEqual(['exactly8', 'short']);

    await stopNode(node);
  });

  test('a burst of local subscribes is coalesced into far fewer eager gossip sends than subscribes', async () => {
    const node = await startNode('ps-eager-coalesce', 51426);
    const peer = new Member(new NodeAddress('ps-eager-coalesce', 'h', 51498), 'up', 1);
    const realUpMembers = node.cluster.upMembers.bind(node.cluster);
    node.cluster.upMembers = () => [...realUpMembers(), peer];
    const sentToPeer: Array<ReadonlyArray<string>> = [];
    const realSend = node.cluster.transport.send.bind(node.cluster.transport);
    node.cluster.transport.send = (to, message) => {
      const frame = message as unknown as { kind?: string; entries?: ReadonlyArray<string> };
      if (to.equals(peer.address) && frame.kind === 'pubsub-gossip') {
        sentToPeer.push(frame.entries ?? []);
        return;
      }
      realSend(to, message);
    };
    const mediatorOptions = DistributedPubSubOptions.create()
      .withCluster(node.cluster)
      .withGossipIntervalMs(60_000);
    const mediator = await spawnMediator(node, 'coalescing', mediatorOptions);

    const burst = 20;
    const probe = node.kit.createTestProbe();
    for (let i = 0; i < burst; i++) mediator.ref.tell(new Subscribe(`burst-${i}`, probe, probe));
    for (let i = 0; i < burst; i++) await probe.expectMessageType(SubscribeAcknowledgment, 1_000);

    // The coalesced send still happens, and carries the whole list: the
    // receiver replaces this node's claims with it, so a partial list would
    // read as a run of unsubscribes.
    await awaitCondition(() => sentToPeer.at(-1)?.length === burst, {
      timeoutMs: 2_000, label: 'the peer was sent the full topic list',
    });
    expect(sentToPeer.length).toBeLessThanOrEqual(3);

    // Churn after the window has passed is announced again rather than lost.
    mediator.ref.tell(new Unsubscribe('burst-0', probe));
    await awaitCondition(() => sentToPeer.at(-1)?.length === burst - 1, {
      timeoutMs: 2_000, label: 'the unsubscribe reached the peer',
    });

    await stopNode(node);
  }, 8_000);
});

describe('DistributedPubSub — dead letters for an unrouted publish (#857)', () => {
  test('a publish with no subscribers lands in dead letters', async () => {
    const node = await startNode('ps-dead-letters', 51406);
    const mediatorOptions = DistributedPubSubOptions.create()
      .withCluster(node.cluster)
      .withGossipIntervalMs(100);
    const mediator = await spawnMediator(node, 'dead-letter-mediator', mediatorOptions);
    const deadLetters = watchDeadLetters(node);

    mediator.ref.tell(new Publish('nobody-listens', 'orphan'));

    const deadLetter = await deadLetters.expectMessageType(DeadLetter, 1_000);
    expect(deadLetter.message).toBe('orphan');
    expect(deadLetter.recipient.path.toString()).toContain('dead-letter-mediator');

    await stopNode(node);
  });

  test('the toggle turns it off, and a delivered publish never dead-letters', async () => {
    const node = await startNode('ps-dead-letters-off', 51407);
    const silentOptions = DistributedPubSubOptions.create()
      .withCluster(node.cluster)
      .withGossipIntervalMs(100)
      .withSendToDeadLettersWhenNoSubscribers(false);
    const silent = await spawnMediator(node, 'silent-mediator', silentOptions);
    const deadLetters = watchDeadLetters(node);

    silent.ref.tell(new Publish('nobody-listens', 'orphan'));
    await deadLetters.expectNoMessage(120);

    // And with the default (on), a publish that *is* delivered stays quiet —
    // the escape hatch must not fire on the happy path.
    const loudOptions = DistributedPubSubOptions.create()
      .withCluster(node.cluster)
      .withGossipIntervalMs(100);
    const loud = await spawnMediator(node, 'loud-mediator', loudOptions);
    const subscriber = node.kit.createTestProbe();
    loud.ref.tell(new Subscribe('heard', subscriber, subscriber));
    await subscriber.expectMessageType(SubscribeAcknowledgment, 500);
    loud.ref.tell(new Publish('heard', 'delivered'));
    await subscriber.expectMessage('delivered', 500);
    await deadLetters.expectNoMessage(120);

    await stopNode(node);
  });
});
