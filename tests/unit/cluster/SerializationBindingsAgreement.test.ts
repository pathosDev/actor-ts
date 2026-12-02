import { afterEach, describe, expect, test } from 'bun:test';

import { Actor } from '../../../src/Actor.js';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { Cluster } from '../../../src/cluster/Cluster.js';
import { ClusterOptions } from '../../../src/cluster/ClusterOptions.js';
import { MemberConfigurationMismatch } from '../../../src/cluster/ClusterEvents.js';
import { SERIALIZATION_BINDINGS_DIGEST_FACT, SERIALIZATION_DECODABLE_IDS_FACT } from '../../../src/cluster/Constants.js';
import { NodeAddress } from '../../../src/cluster/NodeAddress.js';
import { RemoteActorRef } from '../../../src/cluster/RemoteActorRef.js';
import { InMemoryTransport } from '../../../src/cluster/Transport.js';
import { LogLevel } from '../../../src/Logger.js';
import { SerializationExtension, SerializationExtensionId } from '../../../src/serialization/SerializationExtension.js';
import type { Serializer } from '../../../src/serialization/Serializer.js';
import { awaitCondition } from '../../util/AwaitCondition.js';
import { RecordingLogger } from '../../util/RecordingLogger.js';

/**
 * #450 — once class bindings reach the wire, a node that lacks the serializer
 * a peer encodes with drops that peer's messages on arrival.  Each node now
 * publishes `bindings-digest` and `decodable-ids` as configuration facts; the
 * digest is compared for equality, the ids by containment, through the same
 * `MemberConfigurationMismatch` path as every other checked fact.
 */

class Order {
  constructor(readonly sku: string) {}
}
class Invoice {
  constructor(readonly total: number) {}
}

const ORDER_SERIALIZER_ID = 4_510;

const textSerializer = (id: number, name: string): Serializer => ({
  id,
  name,
  includesManifest: false,
  manifest: () => '',
  toBinary: (value) => new TextEncoder().encode(JSON.stringify(value)),
  fromBinary: (bytes) => JSON.parse(new TextDecoder().decode(bytes)),
});

describe('SerializationExtension.bindingsDigest', () => {
  const digestOf = (build: (extension: SerializationExtension) => void): string => {
    const extension = new SerializationExtension();
    build(extension);
    return extension.bindingsDigest();
  };

  test('is 64 hex characters and the same for two empty registries', () => {
    expect(digestOf(() => undefined)).toMatch(/^[0-9a-f]{64}$/);
    expect(digestOf(() => undefined)).toBe(digestOf(() => undefined));
  });

  test('does not depend on the order things were registered and bound in', () => {
    const forwards = digestOf((extension) => {
      extension.register(textSerializer(100, 'a'));
      extension.register(textSerializer(101, 'b'));
      extension.registerClass('order', Order);
      extension.registerClass('invoice', Invoice);
      extension.bind(Order, 100);
      extension.bind(Invoice, 101);
    });
    const backwards = digestOf((extension) => {
      extension.registerClass('invoice', Invoice);
      extension.register(textSerializer(101, 'b'));
      extension.bind(Invoice, 101);
      extension.registerClass('order', Order);
      extension.register(textSerializer(100, 'a'));
      extension.bind(Order, 100);
    });
    expect(backwards).toBe(forwards);
  });

  test('changes when a class is renamed, rebound, or a serializer added', () => {
    const base =
      (name: string, serializerId: number) =>
      (extension: SerializationExtension): void => {
        extension.register(textSerializer(100, 'a'));
        extension.registerClass(name, Order);
        extension.bind(Order, serializerId);
      };
    const reference = digestOf(base('order', 100));
    expect(digestOf(base('order-v2', 100))).not.toBe(reference);
    expect(digestOf(base('order', 2))).not.toBe(reference);
    expect(
      digestOf((extension) => {
        base('order', 100)(extension);
        extension.register(textSerializer(101, 'b'));
      }),
    ).not.toBe(reference);
  });

  test('encodingSerializerIds lists the bound serializers only, not the default', () => {
    const extension = new SerializationExtension();
    expect(extension.encodingSerializerIds()).toEqual([]);
    extension.register(textSerializer(100, 'a'));
    extension.bind(Order, 100);
    extension.bind(Invoice, 100);
    expect(extension.encodingSerializerIds()).toEqual([100]);
  });
});

/* --------------------------- two nodes, one check --------------------------- */

const SYSTEM = 'serialization-agreement';
const HOST = 'h';

type Node = {
  readonly system: ActorSystem;
  readonly cluster: Cluster;
  readonly logger: RecordingLogger;
  readonly events: MemberConfigurationMismatch[];
  readonly port: number;
};

const running: Node[] = [];
const delivered: unknown[] = [];

afterEach(async () => {
  for (const node of running.splice(0)) {
    try {
      await node.cluster.leave();
    } catch {
      /* teardown is best-effort */
    }
    try {
      await node.system.terminate();
    } catch {
      /* teardown is best-effort */
    }
  }
  delivered.length = 0;
});

class Sink extends Actor<unknown> {
  override onReceive(message: unknown): void {
    delivered.push(message);
  }
}

async function startNode(port: number, seeds: string[], enforce = false): Promise<Node> {
  const logger = new RecordingLogger();
  const systemOptions = ActorSystemOptions.create().withLogger(logger).withLogLevel(LogLevel.Debug);
  const system = ActorSystem.create(SYSTEM, systemOptions);
  const events: MemberConfigurationMismatch[] = [];
  system.eventStream.subscribeFunction(MemberConfigurationMismatch, (event) => {
    events.push(event);
  });
  const clusterOptions = ClusterOptions.create()
    .withHost(HOST)
    .withPort(port)
    .withTransport(new InMemoryTransport(new NodeAddress(SYSTEM, HOST, port)))
    .withSeeds(seeds)
    .withGossipIntervalMs(30)
    .withSeedRetryIntervalMs(30)
    .withConfigurationCompatibilityEnforce(enforce);
  const cluster = await Cluster.join(system, clusterOptions);
  const node: Node = { system, cluster, logger, events, port };
  running.push(node);
  return node;
}

/** Bind `Order` to a serializer of its own — registered after the cluster started, as applications do. */
function bindOrder(node: Node): void {
  const registry = node.system.extension(SerializationExtensionId);
  registry.register(textSerializer(ORDER_SERIALIZER_ID, 'order-text'));
  registry.registerClass('order', Order);
  registry.bind(Order, ORDER_SERIALIZER_ID);
}

async function pair(enforce = false): Promise<{ sender: Node; receiver: Node }> {
  const sender = await startNode(25_510, [], enforce);
  const receiver = await startNode(25_511, [`${SYSTEM}@${HOST}:25510`], enforce);
  await awaitCondition(() => sender.cluster.upMembers().length === 2 && receiver.cluster.upMembers().length === 2, {
    timeoutMs: 4_000,
    intervalMs: 20,
    label: 'both nodes up',
  });
  return { sender, receiver };
}

const factsOf = (node: Node, fact: string): MemberConfigurationMismatch[] => node.events.filter((event) => event.fact === fact);

describe('the serialization facts are checked between nodes (#450)', () => {
  test('identical registries agree: no mismatch on either side', async () => {
    const { sender, receiver } = await pair();
    // Long enough for several gossip rounds at 30 ms to carry both records
    // both ways.  An absence: nothing must arrive, so there is no event to wait for.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(sender.events).toEqual([]);
    expect(receiver.events).toEqual([]);
  }, 10_000);

  test('a binding one node has and the other lacks is reported on each side, the missing id on the sender', async () => {
    const { sender, receiver } = await pair();
    bindOrder(sender);
    await awaitCondition(
      () =>
        factsOf(sender, SERIALIZATION_BINDINGS_DIGEST_FACT).length === 1
        && factsOf(receiver, SERIALIZATION_BINDINGS_DIGEST_FACT).length === 1
        && factsOf(sender, SERIALIZATION_DECODABLE_IDS_FACT).length === 1,
      { timeoutMs: 4_000, intervalMs: 20, label: 'both sides reported the divergence' },
    );
    // The receiver encodes nothing, so the sender decodes everything it sends:
    // containment holds that way round, and only the digest differs there.
    expect(factsOf(receiver, SERIALIZATION_DECODABLE_IDS_FACT)).toEqual([]);
    const missing = factsOf(sender, SERIALIZATION_DECODABLE_IDS_FACT)[0]!;
    expect(missing.localValue).toBe(String(ORDER_SERIALIZER_ID));
    expect(missing.remoteValue).toBe('1,2');
    expect(sender.logger.find('warn', `cannot decode serializer id(s) ${ORDER_SERIALIZER_ID}`)).toHaveLength(1);
  }, 10_000);

  test('a peer that registered the serializer without binding anything satisfies containment', async () => {
    const { sender, receiver } = await pair();
    receiver.system.extension(SerializationExtensionId).register(textSerializer(ORDER_SERIALIZER_ID, 'order-text'));
    // The sender judges against the receiver's latest record it holds, so it
    // binds only once the receiver's restated ids have reached it.
    await awaitCondition(
      () =>
        sender.cluster
          .getMembers()
          .some(
            (member) =>
              member.address.port === receiver.port
              && member.configurationFacts?.[SERIALIZATION_DECODABLE_IDS_FACT] === `1,2,${ORDER_SERIALIZER_ID}`,
          ),
      { timeoutMs: 4_000, intervalMs: 20, label: "the sender holds the receiver's new decodable ids" },
    );
    bindOrder(sender);
    await awaitCondition(() => factsOf(sender, SERIALIZATION_BINDINGS_DIGEST_FACT).length === 1, {
      timeoutMs: 4_000,
      intervalMs: 20,
      label: 'the digest divergence was reported',
    });
    // The digests differ (the receiver binds nothing), the ids do not: the
    // receiver can read everything the sender writes.  An absence after the
    // digest report: the decodable-ids comparison ran on the same records.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(factsOf(sender, SERIALIZATION_DECODABLE_IDS_FACT)).toEqual([]);
  }, 10_000);

  test('under enforce, a bound message for a peer that cannot decode it is refused at the sender', async () => {
    const { sender, receiver } = await pair(true);
    bindOrder(sender);
    await awaitCondition(() => factsOf(sender, SERIALIZATION_DECODABLE_IDS_FACT).length === 1, {
      timeoutMs: 4_000,
      intervalMs: 20,
      label: 'the sender learnt what the receiver decodes',
    });
    const sink = receiver.system.spawn(Sink, 'sink');
    const remote = new RemoteActorRef(new NodeAddress(SYSTEM, HOST, receiver.port), sink.path.toString(), sender.cluster);
    remote.tell(new Order('sku-1'));
    remote.tell(new Order('sku-2'));
    remote.tell({ kind: 'unbound' });
    await awaitCondition(() => delivered.length === 1, {
      timeoutMs: 4_000,
      intervalMs: 20,
      label: 'the unbound message arrived',
    });
    expect(delivered).toEqual([{ kind: 'unbound' }]);
    expect(sender.logger.find('error', `refusing to send a message bound to serializer id ${ORDER_SERIALIZER_ID}`)).toHaveLength(
      1,
    );
    // Refused before the wire: the receiver never saw an id it would have to drop.
    expect(receiver.logger.find('warn', 'which is not registered on this node')).toHaveLength(0);
  }, 10_000);
});
