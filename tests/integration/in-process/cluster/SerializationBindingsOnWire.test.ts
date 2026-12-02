/**
 * A `SerializationExtension` class binding decides what a cross-node `tell`
 * puts on the wire (#450, cluster wire v4).
 *
 * Until now a binding reached `ext.encode` and nothing else: every envelope
 * body crossed as the tagged JSON tree, so a class bound to a custom serializer
 * arrived as a plain object with its prototype gone.  The sender now asks the
 * registry for a binding, writes the bytes the bound serializer produces and
 * names it by id; the receiver reads them back through the serializer it has
 * registered under that id.
 *
 * Two nodes over real TCP on loopback: the bytes have to survive the frame
 * codec's tag allow-list, which no in-memory transport exercises.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createServer } from 'node:net';
import { Actor } from '../../../../src/Actor.js';
import { ActorSystem } from '../../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../../src/ActorSystemOptions.js';
import { Cluster } from '../../../../src/cluster/Cluster.js';
import { ClusterOptions } from '../../../../src/cluster/ClusterOptions.js';
import { NodeAddress } from '../../../../src/cluster/NodeAddress.js';
import { RemoteActorRef } from '../../../../src/cluster/RemoteActorRef.js';
import { wireFrameProblem } from '../../../../src/cluster/WireValidation.js';
import { LogLevel } from '../../../../src/Logger.js';
import { SerializationExtensionId } from '../../../../src/serialization/SerializationExtension.js';
import type { Serializer } from '../../../../src/serialization/Serializer.js';
import { RecordingLogger } from '../../../util/RecordingLogger.js';
import { awaitCondition } from '../../../util/AwaitCondition.js';

class Order {
  constructor(
    readonly id: string,
    readonly quantity: number,
  ) {}
  describe(): string {
    return `${this.quantity} × ${this.id}`;
  }
}

/** Writes an `Order` as `id|quantity` — a format the tagged tree would never produce. */
class OrderSerializer implements Serializer<Order> {
  readonly id = 4_501;
  readonly name = 'order-text';
  includesManifest = true;
  written = 0;
  manifest(): string {
    return 'Order.v1';
  }
  toBinary(order: Order): Uint8Array {
    this.written++;
    return new TextEncoder().encode(`${order.id}|${order.quantity}`);
  }
  fromBinary(bytes: Uint8Array, manifest: string): Order {
    if (manifest !== 'Order.v1') throw new Error(`unknown manifest ${manifest}`);
    const [id, quantity] = new TextDecoder().decode(bytes).split('|');
    return new Order(id!, Number(quantity));
  }
}

const systemName = 'bindings-on-wire';
const delivered: unknown[] = [];

class Sink extends Actor<unknown> {
  override onReceive(message: unknown): void {
    delivered.push(message);
  }
}

type Node = { readonly system: ActorSystem; readonly cluster: Cluster; readonly log: RecordingLogger; readonly port: number };

const nodes: Node[] = [];
afterEach(async () => {
  for (const node of nodes.splice(0)) await node.cluster.leave();
  for (const node of nodes) await node.system.terminate();
  delivered.length = 0;
});

/** One free loopback port from the OS, released before the node binds it. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as { port: number };
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function startNode(seeds: string[], bind: boolean): Promise<Node> {
  const port = await freePort();
  const log = new RecordingLogger(LogLevel.Debug);
  const system = ActorSystem.create(systemName, ActorSystemOptions.create().withLogger(log));
  if (bind) {
    const registry = system.extension(SerializationExtensionId);
    const serializer = new OrderSerializer();
    registry.register(serializer);
    registry.bind(Order, serializer.id);
  }
  const clusterOptions = ClusterOptions.create().withHost('127.0.0.1').withPort(port).withSeeds(seeds).withGossipIntervalMs(50);
  const cluster = await Cluster.join(system, clusterOptions);
  const node = { system, cluster, log, port };
  nodes.push(node);
  return node;
}

/** Two converged nodes; the sender always binds `Order`, the receiver as asked. */
async function pair(receiverBinds: boolean): Promise<{ sender: Node; receiver: Node }> {
  const sender = await startNode([], true);
  const receiver = await startNode([`${systemName}@127.0.0.1:${sender.port}`], receiverBinds);
  await awaitCondition(() => sender.cluster.upMembers().length === 2 && receiver.cluster.upMembers().length === 2, {
    label: 'the two nodes converged over TCP',
    timeoutMs: 10_000,
  });
  return { sender, receiver };
}

function sinkOn(sender: Node, receiver: Node): RemoteActorRef<unknown> {
  const sink = receiver.system.spawn(Sink, 'sink');
  return new RemoteActorRef(new NodeAddress(systemName, '127.0.0.1', receiver.port), sink.path.toString(), sender.cluster);
}

describe('a SerializationExtension binding reaches the cluster wire (#450)', () => {
  test('a bound class crosses through its serializer and arrives as an instance', async () => {
    const { sender, receiver } = await pair(true);
    sinkOn(sender, receiver).tell(new Order('sku-7', 3));

    await awaitCondition(() => delivered.length === 1, { label: 'the order arrived', timeoutMs: 5_000 });
    const arrived = delivered[0];
    expect(arrived).toBeInstanceOf(Order);
    expect((arrived as Order).describe()).toBe('3 × sku-7');
    const written = sender.system.extension(SerializationExtensionId).findById(4_501) as OrderSerializer;
    expect(written.written).toBe(1);
  }, 30_000);

  test('a body no binding covers still crosses as the tagged tree', async () => {
    const { sender, receiver } = await pair(true);
    sinkOn(sender, receiver).tell({ kind: 'plain', counts: new Map([['a', 1]]) });

    await awaitCondition(() => delivered.length === 1, { label: 'the plain body arrived', timeoutMs: 5_000 });
    expect((delivered[0] as { counts: Map<string, number> }).counts).toEqual(new Map([['a', 1]]));
    const written = sender.system.extension(SerializationExtensionId).findById(4_501) as OrderSerializer;
    expect(written.written).toBe(0);
  }, 30_000);

  test('a receiver without the serializer drops the message, names the id, and keeps the link', async () => {
    const { sender, receiver } = await pair(false);
    const sink = sinkOn(sender, receiver);
    sink.tell(new Order('sku-7', 3));
    sink.tell({ kind: 'after' });

    await awaitCondition(() => delivered.length === 1, { label: 'the next message still arrived', timeoutMs: 5_000 });
    expect(delivered).toEqual([{ kind: 'after' }]);
    expect(receiver.log.find('warn', 'serializer id 4501, which is not registered on this node')).toHaveLength(1);
  }, 30_000);
});

describe('an envelope naming a serializer is shape-checked like every other frame (#450)', () => {
  const base = { kind: 'envelope', to: '/user/sink', from: null };
  const problemOf = (frame: Record<string, unknown> & { kind: string }): string | null => wireFrameProblem(frame);

  test('a well-formed one passes, with or without a manifest', () => {
    expect(problemOf({ ...base, body: new Uint8Array([1]), serializerId: 4_501, manifest: 'Order.v1' })).toBeNull();
    expect(problemOf({ ...base, body: new Uint8Array([1]), serializerId: 4_501 })).toBeNull();
  });

  test('the id has to be a non-negative integer', () => {
    for (const serializerId of [-1, 1.5, '4501', Number.NaN]) {
      expect(problemOf({ ...base, body: new Uint8Array([1]), serializerId })).toBe(
        '`serializerId` is not a non-negative integer',
      );
    }
  });

  test('the body beside an id has to be bytes, not a tree the serializer would misread', () => {
    expect(problemOf({ ...base, body: { id: 'sku-7' }, serializerId: 4_501 })).toBe(
      '`body` beside a `serializerId` is not bytes',
    );
  });

  test('a manifest is bounded, and means nothing without an id', () => {
    expect(problemOf({ ...base, body: new Uint8Array([1]), serializerId: 4_501, manifest: 'x'.repeat(513) })).toBe(
      '`manifest` is not a bounded string',
    );
    expect(problemOf({ ...base, body: 1, manifest: 'Order.v1' })).toBe('`manifest` is set without a `serializerId`');
  });
});
