/**
 * A registry larger than one frame still reaches the peers (#1305, #1261).
 *
 * The Receptionist and the pub-sub mediator gossip their whole local registry
 * and the receiver replaces the sender's contribution with it.  One too large
 * for the transport's frame cap used to go out as one frame regardless: the
 * TCP transport drops such a frame at the sender (d8b45335), so no peer ever
 * learned the registry, and before that the peer dropped the whole
 * connection.  It now goes out as a round of frames applied once complete.
 *
 * The transport here is the in-memory one with TCP's send-side rule bolted on:
 * a frame whose encoded payload exceeds `maxFrameBytes` is counted and
 * dropped, exactly as `encodeOrReport` does it.  The cap is small enough that
 * the registries below need several frames and large enough that the
 * cluster's own membership traffic fits.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Actor } from '../../../../src/Actor.js';
import type { ActorSystem } from '../../../../src/ActorSystem.js';
import { Cluster } from '../../../../src/cluster/Cluster.js';
import { ClusterOptions } from '../../../../src/cluster/ClusterOptions.js';
import { NodeAddress } from '../../../../src/cluster/NodeAddress.js';
import { encodeFrame } from '../../../../src/cluster/Protocol.js';
import type { WireMessage } from '../../../../src/cluster/Protocol.js';
import { DistributedPubSubId, Publish, Subscribe } from '../../../../src/cluster/pubsub/index.js';
import { DistributedPubSubOptions } from '../../../../src/cluster/pubsub/DistributedPubSubOptions.js';
import { InMemoryTransport } from '../../../../src/cluster/Transport.js';
import { Find, Listing, ReceptionistId, ReceptionistOptions, Register, ServiceKey } from '../../../../src/discovery/index.js';
import { LogLevel, NoopLogger } from '../../../../src/Logger.js';
import { TestKit } from '../../../../src/testkit/TestKit.js';
import { TestKitOptions } from '../../../../src/testkit/TestKitOptions.js';
import { awaitCondition, sleep } from '../../../util/AwaitCondition.js';

/** Payload bytes one frame may carry on these transports. */
const FRAME_CAP_BYTES = 4_096;
/** Enough long names that the registry needs several frames at the cap. */
const ENTRY_COUNT = 80;
const LONG_SUFFIX = 'x'.repeat(60);

/** The length prefix `encodeFrame` writes ahead of the payload. */
const FRAME_HEADER_BYTES = 4;

class CappedInMemoryTransport extends InMemoryTransport {
  readonly maxFrameBytes = FRAME_CAP_BYTES;
  /** Kinds of the frames refused for size, in order. */
  readonly dropped: string[] = [];

  override send(to: NodeAddress, message: WireMessage): void {
    if (encodeFrame(message).byteLength - FRAME_HEADER_BYTES > this.maxFrameBytes) {
      this.dropped.push(message.kind);
      return;
    }
    super.send(to, message);
  }
}

class Service extends Actor<string> {
  override onReceive(): void {
    /* registered, never told */
  }
}

type Node = {
  readonly kit: TestKit;
  readonly system: ActorSystem;
  readonly cluster: Cluster;
  readonly transport: CappedInMemoryTransport;
};

const nodes: Node[] = [];
afterEach(async () => {
  for (const node of nodes.splice(0)) {
    try {
      await node.cluster.leave();
    } catch {
      /* teardown is best-effort */
    }
    await node.system.terminate();
  }
});

async function startNode(systemName: string, port: number, seeds: string[] = []): Promise<Node> {
  const kitOptions = TestKitOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  const kit = TestKit.create(systemName, kitOptions);
  const transport = new CappedInMemoryTransport(new NodeAddress(systemName, 'h', port));
  const clusterOptions = ClusterOptions.create()
    .withHost('h')
    .withPort(port)
    .withSeeds(seeds)
    .withTransport(transport)
    .withFailureDetector({ heartbeatIntervalMs: 50, unreachableAfterMs: 400, downAfterMs: 800 })
    .withGossipIntervalMs(80);
  const cluster = await Cluster.join(kit.system, clusterOptions);
  const node = { kit, system: kit.system, cluster, transport };
  nodes.push(node);
  return node;
}

async function startPair(systemName: string, basePort: number): Promise<readonly [Node, Node]> {
  const first = await startNode(systemName, basePort);
  const second = await startNode(systemName, basePort + 1, [`${systemName}@h:${basePort}`]);
  await awaitCondition(() => first.cluster.upMembers().length === 2 && second.cluster.upMembers().length === 2, {
    timeoutMs: 4_000,
    label: 'both nodes see a two-member cluster',
  });
  return [first, second];
}

describe('registry gossip larger than one frame (#1305, #1261)', () => {
  test('a Receptionist registry over the frame cap reaches the peer whole, and no frame is dropped', async () => {
    const [first, second] = await startPair('bounded-receptionist', 55_101);
    const receptionistOptions = ReceptionistOptions.create().withGossipIntervalMs(80);
    const firstReceptionist = first.system.extension(ReceptionistId).start(first.cluster, receptionistOptions);
    const secondReceptionist = second.system.extension(ReceptionistId).start(second.cluster, receptionistOptions);

    const keys: ServiceKey<string>[] = [];
    for (let index = 0; index < ENTRY_COUNT; index++) {
      const key = ServiceKey.of<string>(`service-${index}-${LONG_SUFFIX}`);
      keys.push(key);
      const service = first.system.spawn(Service, `service-${index}`);
      firstReceptionist.tell(new Register(key, service) as never);
    }

    const probe = second.kit.createTestProbe();
    const visibleOnSecond = async (key: ServiceKey<string>): Promise<boolean> => {
      probe.clearInbox();
      secondReceptionist.tell(new Find(key, probe) as never);
      const listing = (await probe.expectMessageType(Listing, 1_500)) as Listing<string>;
      return listing.refs.length === 1;
    };
    await awaitCondition(() => visibleOnSecond(keys[ENTRY_COUNT - 1]!), {
      timeoutMs: 5_000,
      label: 'the last registered key reached the peer',
    });
    // A round is applied whole, so the last key arriving means every key did.
    for (const key of keys) expect(await visibleOnSecond(key)).toBe(true);
    expect(first.transport.dropped).toEqual([]);
  }, 20_000);

  test('a pub-sub topic list over the frame cap reaches the peer whole, and no frame is dropped', async () => {
    const [first, second] = await startPair('bounded-pubsub', 55_201);
    const pubsubOptions = DistributedPubSubOptions.create().withGossipIntervalMs(100);
    const firstMediator = first.system.extension(DistributedPubSubId).start(first.cluster, pubsubOptions);
    const secondMediator = second.system.extension(DistributedPubSubId).start(second.cluster, pubsubOptions);

    const subscriber = first.kit.createTestProbe();
    const topics: string[] = [];
    for (let index = 0; index < ENTRY_COUNT; index++) {
      const topic = `topic-${index}-${LONG_SUFFIX}`;
      topics.push(topic);
      firstMediator.tell(new Subscribe(topic, subscriber));
    }

    // The last topic is in the last part of a round, so it reaching the peer
    // means the round was applied.  A publish is a `tell`, so whatever it
    // delivers lands a turn later than the call.
    const lastTopic = topics[ENTRY_COUNT - 1]!;
    await awaitCondition(
      async () => {
        secondMediator.tell(new Publish(lastTopic, 'last'));
        await sleep(25); // the delivery is a later turn than the publish
        return subscriber.hasMessage();
      },
      { timeoutMs: 5_000, label: 'a publish on the last topic reached the subscriber across nodes' },
    );
    subscriber.clearInbox();

    secondMediator.tell(new Publish(topics[0]!, 'first'));
    await awaitCondition(() => subscriber.hasMessage(), {
      timeoutMs: 2_000,
      label: 'a publish on the first topic reached the subscriber across nodes',
    });
    expect(first.transport.dropped).toEqual([]);
  }, 20_000);
});
