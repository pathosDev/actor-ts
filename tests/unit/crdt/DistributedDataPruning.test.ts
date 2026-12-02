import { afterEach, describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { Cluster } from '../../../src/cluster/Cluster.js';
import { ClusterOptions } from '../../../src/cluster/ClusterOptions.js';
import { NodeAddress } from '../../../src/cluster/NodeAddress.js';
import type { WireMessage } from '../../../src/cluster/Protocol.js';
import { InMemoryTransport } from '../../../src/cluster/Transport.js';
import type { DistributedDataHandle } from '../../../src/crdt/DistributedData.js';
import { DistributedDataId, DistributedDataOptions, GCounter, MVRegister } from '../../../src/crdt/index.js';
import type { PruningMarkers } from '../../../src/crdt/ReplicaPruning.js';
import { InMemoryDurableStateStore } from '../../../src/persistence/durable-state-stores/InMemoryDurableStateStore.js';
import { ManualScheduler } from '../../../src/testkit/ManualScheduler.js';
import { awaitCondition } from '../../util/AwaitCondition.js';
import { RecordingLogger } from '../../util/RecordingLogger.js';

/**
 * #955 on one replicator, driven frame by frame: a departed replica's slot is
 * folded into the leader's after the dissemination delay, a stale copy of the
 * slot is dropped while the marker lives, the marker expires after its
 * time-to-live, and nobody can mark a live member.
 *
 * One node is enough for the fold — it is the leader, and every member has
 * seen a marker it started — and a bare transport under its own address plays
 * the stale peer, speaking the wire directly.  The multi-member half of the
 * protocol (`seen` gathering across nodes) is `tests/multi-node/`.
 */

const PRUNING_INTERVAL_MS = 1_000;
const DISSEMINATION_MS = 3_000;
const MARKER_TIME_TO_LIVE_MS = 60_000;
/** A replica id of the shape `selfReplicaId()` writes, for a process no member is. */
const DEPARTED = 'gone@h:9#run-that-left';

const systems: ActorSystem[] = [];
const clusters: Cluster[] = [];
const transports: InMemoryTransport[] = [];

afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.shutdown().catch(() => {})));
  await Promise.all(clusters.splice(0).map((cluster) => cluster.leave().catch(() => {})));
  await Promise.all(systems.splice(0).map((system) => system.terminate().catch(() => {})));
});

type Node = {
  readonly cluster: Cluster;
  readonly data: DistributedDataHandle;
  readonly scheduler: ManualScheduler;
  readonly log: RecordingLogger;
};

async function startNode(
  name: string,
  port: number,
  extra: { readonly durable?: InMemoryDurableStateStore } = {},
): Promise<Node> {
  const scheduler = new ManualScheduler();
  const log = new RecordingLogger();
  const system = ActorSystem.create(name, ActorSystemOptions.create().withLogger(log).withScheduler(scheduler));
  systems.push(system);
  const clusterOptions = ClusterOptions.create()
    .withHost('h')
    .withPort(port)
    .withTransport(new InMemoryTransport(new NodeAddress(name, 'h', port)));
  const cluster = await Cluster.join(system, clusterOptions);
  clusters.push(cluster);
  const options = DistributedDataOptions.create()
    .withPruningInterval(PRUNING_INTERVAL_MS)
    .withMaxPruningDissemination(DISSEMINATION_MS)
    .withPruningMarkerTimeToLive(MARKER_TIME_TO_LIVE_MS);
  if (extra.durable !== undefined) options.withDurableStore(extra.durable);
  const data = system.extension(DistributedDataId).start(cluster, options);
  // A self-joined node leads once it is up, which the leader's own tick does.
  for (let step = 0; step < 50 && !cluster.isLeader(); step++) {
    scheduler.advance(100);
    await macrotask();
  }
  expect(cluster.isLeader()).toBe(true);
  return { cluster, data, scheduler, log };
}

function macrotask(): Promise<void> {
  // One event-loop turn on purpose, not a wait for a state: virtual time only
  // moves when this file advances it, so what a tick enqueued has to be given a
  // turn to run before the next advance — the assertions then read the state.
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Advance virtual time in pruning-interval steps, letting the replicator run between them. */
async function advance(node: Node, ms: number): Promise<void> {
  for (let elapsed = 0; elapsed < ms; elapsed += PRUNING_INTERVAL_MS) {
    node.scheduler.advance(Math.min(PRUNING_INTERVAL_MS, ms - elapsed));
    await macrotask();
  }
}

type WirePeer = { readonly transport: InMemoryTransport; readonly address: NodeAddress };

async function wirePeer(name: string, port: number): Promise<WirePeer> {
  const address = new NodeAddress(name, 'h', port, NodeAddress.mintIncarnation());
  const transport = new InMemoryTransport(address);
  transport.setHandler(() => {});
  await transport.start();
  transports.push(transport);
  return { transport, address };
}

function gossip(peer: WirePeer, to: NodeAddress, entries: Record<string, unknown>, pruning?: Record<string, unknown>): void {
  peer.transport.send(to, {
    kind: 'ddata-gossip',
    from: peer.address.toJSON(),
    entries,
    ...(pruning === undefined ? {} : { pruning }),
  } as unknown as WireMessage);
}

/** Gossip a fresh key behind everything sent so far and wait until the replicator has handled it. */
async function handledSoFar(peer: WirePeer, node: Node, flag: string): Promise<void> {
  gossip(peer, node.cluster.selfAddress, { [flag]: GCounter.empty().increment('flag', 1).toJSON() });
  await awaitCondition(() => node.data.get(flag) !== undefined, { label: `the frames before "${flag}" were handled` });
}

function markersOf(node: Node, key: string): PruningMarkers {
  const view = (node.data as unknown as { readonly view: { readonly pruning: Map<string, PruningMarkers> } }).view;
  return view.pruning.get(key) ?? new Map();
}

function slotsOf(node: Node, key: string): string[] {
  return [...(node.data.get<GCounter>(key)?.replicaIds() ?? [])].sort();
}

/** A node holding 2 of its own and 5 a departed replica left behind under `hits`. */
async function nodeWithDepartedSlot(name: string, port: number): Promise<{ node: Node; peer: WirePeer }> {
  const node = await startNode(name, port);
  const self = node.data.selfReplicaId();
  await node.data.updateAsync<GCounter>('hits', GCounter.empty, (counter) => counter.increment(self, 2));
  const peer = await wirePeer(`${name}-peer`, port + 1);
  gossip(peer, node.cluster.selfAddress, { hits: GCounter.empty().increment(DEPARTED, 5).toJSON() });
  await handledSoFar(peer, node, 'flag-0');
  expect(node.data.get<GCounter>('hits')?.value()).toBe(7);
  return { node, peer };
}

describe('DistributedData pruning on one replicator (#955)', () => {
  test('folds a departed replica into the leader once it has gone unclaimed long enough', async () => {
    const { node } = await nodeWithDepartedSlot('ddata-prune-fold', 47_101);
    const self = node.data.selfReplicaId();

    await advance(node, DISSEMINATION_MS - PRUNING_INTERVAL_MS);
    expect(slotsOf(node, 'hits')).toEqual([DEPARTED, self].sort());

    await advance(node, 2 * PRUNING_INTERVAL_MS);
    expect(slotsOf(node, 'hits')).toEqual([self]);
    expect(node.data.get<GCounter>('hits')?.value()).toBe(7);
    expect(markersOf(node, 'hits').get(DEPARTED)?.kind).toBe('performed');
  });

  test('a stale peer re-gossiping the folded slot does not bring it back while the marker lives', async () => {
    const { node, peer } = await nodeWithDepartedSlot('ddata-prune-stale', 47_103);
    await advance(node, DISSEMINATION_MS + 2 * PRUNING_INTERVAL_MS);
    expect(slotsOf(node, 'hits')).toEqual([node.data.selfReplicaId()]);

    gossip(peer, node.cluster.selfAddress, { hits: GCounter.empty().increment(DEPARTED, 5).toJSON() });
    await handledSoFar(peer, node, 'flag-1');

    expect(slotsOf(node, 'hits')).toEqual([node.data.selfReplicaId()]);
    expect(node.data.get<GCounter>('hits')?.value()).toBe(7);
  });

  test('the marker expires after its time-to-live, and a copy older than that counts again', async () => {
    const { node, peer } = await nodeWithDepartedSlot('ddata-prune-expiry', 47_105);
    await advance(node, DISSEMINATION_MS + 2 * PRUNING_INTERVAL_MS);
    expect(markersOf(node, 'hits').size).toBe(1);

    await advance(node, MARKER_TIME_TO_LIVE_MS);
    expect(markersOf(node, 'hits').size).toBe(0);

    // The documented limit: once the marker is gone nothing tells this copy
    // apart from a live one, and the 5 already folded into the leader counts
    // a second time.
    gossip(peer, node.cluster.selfAddress, { hits: GCounter.empty().increment(DEPARTED, 5).toJSON() });
    await handledSoFar(peer, node, 'flag-2');
    expect(node.data.get<GCounter>('hits')?.value()).toBe(12);
  });

  test('a marker arriving with a value cleans the slot it names out of the held value too', async () => {
    const node = await startNode('ddata-prune-received', 47_107);
    const self = node.data.selfReplicaId();
    const peer = await wirePeer('ddata-prune-received-peer', 47_108);
    gossip(peer, node.cluster.selfAddress, { hits: GCounter.empty().increment(DEPARTED, 5).toJSON() });
    await handledSoFar(peer, node, 'flag-0');
    // The owner — here the peer — folded the 5 into its own slot already.
    const peerReplica = `${peer.address.toString()}#${peer.address.incarnation}`;
    gossip(
      peer,
      node.cluster.selfAddress,
      { hits: GCounter.empty().increment(peerReplica, 5).toJSON() },
      { hits: { [DEPARTED]: { kind: 'performed', at: node.scheduler.now() } } },
    );
    await handledSoFar(peer, node, 'flag-1');

    expect(slotsOf(node, 'hits')).toEqual([peerReplica]);
    expect(node.data.get<GCounter>('hits')?.value()).toBe(5);
    expect(slotsOf(node, 'hits')).not.toContain(self);
  });

  test('a marker naming a live member is refused, so no peer can fold a running process away', async () => {
    const node = await startNode('ddata-prune-live', 47_109);
    const self = node.data.selfReplicaId();
    await node.data.updateAsync<GCounter>('hits', GCounter.empty, (counter) => counter.increment(self, 4));
    const peer = await wirePeer('ddata-prune-live-peer', 47_110);
    gossip(
      peer,
      node.cluster.selfAddress,
      { hits: GCounter.empty().toJSON() },
      { hits: { [self]: { kind: 'performed', at: node.scheduler.now() } } },
    );
    await handledSoFar(peer, node, 'flag-0');

    expect(node.data.get<GCounter>('hits')?.value()).toBe(4);
    expect(markersOf(node, 'hits').size).toBe(0);
  });

  test.each([
    ['a far-future fold time', { [DEPARTED]: { kind: 'performed', at: Number.MAX_SAFE_INTEGER } }],
    ['an unknown phase', { [DEPARTED]: { kind: 'resurrected' } }],
    ['a negative epoch', { [DEPARTED]: { kind: 'initialized', owner: 'x', epoch: -1, seen: [] } }],
    ['a seen list that is not one', { [DEPARTED]: { kind: 'initialized', owner: 'x', epoch: 0, seen: 'all' } }],
    ['an over-long replica id', { ['r'.repeat(600)]: { kind: 'performed', at: 0 } }],
    ['a markers field that is not an object', 'everything'],
  ])('a value whose markers do not decode is dropped — %s', async (_name, markers) => {
    const node = await startNode('ddata-prune-malformed', 47_111);
    const peer = await wirePeer('ddata-prune-malformed-peer', 47_112);
    gossip(peer, node.cluster.selfAddress, { hits: GCounter.empty().increment(DEPARTED, 5).toJSON() }, { hits: markers });
    await handledSoFar(peer, node, 'flag-0');

    expect(node.data.get('hits')).toBeUndefined();
    expect(
      node.log.records.some((record) => record.level === 'warn' && record.message.includes('pruning markers do not decode')),
    ).toBe(true);
  });

  test('an id that does not name a process is never pruned, however long it goes unclaimed', async () => {
    const node = await startNode('ddata-prune-shapes', 47_113);
    const peer = await wirePeer('ddata-prune-shapes-peer', 47_114);
    const counter = GCounter.empty().increment('alice', 1).increment('app@h:2552', 1);
    gossip(peer, node.cluster.selfAddress, { hits: counter.toJSON() });
    await handledSoFar(peer, node, 'flag-0');

    await advance(node, 2 * DISSEMINATION_MS);
    expect(slotsOf(node, 'hits')).toEqual(['alice', 'app@h:2552']);
    expect(markersOf(node, 'hits').size).toBe(0);
  });

  test('an MVRegister keeps its values when a departed writer is folded away', async () => {
    const node = await startNode('ddata-prune-register', 47_115);
    const self = node.data.selfReplicaId();
    const peer = await wirePeer('ddata-prune-register-peer', 47_116);
    await node.data.updateAsync<MVRegister<string>>(
      'colour',
      () => MVRegister.empty<string>(),
      (register) => register.assign(self, 'blue'),
    );
    gossip(peer, node.cluster.selfAddress, { colour: MVRegister.empty<string>().assign(DEPARTED, 'red').toJSON() });
    await handledSoFar(peer, node, 'flag-0');
    expect([...node.data.get<MVRegister<string>>('colour')!.values()].sort()).toEqual(['blue', 'red']);

    await advance(node, DISSEMINATION_MS + 2 * PRUNING_INTERVAL_MS);
    const register = node.data.get<MVRegister<string>>('colour')!;
    expect([...register.values()].sort()).toEqual(['blue', 'red']);
    expect(register.replicaIds().has(DEPARTED)).toBe(false);
  });
});

describe('DistributedData pruning across a restart with a durable record (#955)', () => {
  test("the previous run's slot reloads as another replica, adds up, and is folded into the new run", async () => {
    const durable = new InMemoryDurableStateStore();
    const first = await startNode('ddata-prune-durable', 47_121, { durable });
    const firstReplica = first.data.selfReplicaId();
    await first.data.updateAsync<GCounter>('hits', GCounter.empty, (counter) => counter.increment(firstReplica, 5));
    const persistenceId = `ddata|${first.cluster.selfAddress.toString()}`;
    await awaitCondition(async () => (await durable.load(persistenceId)).isSome(), {
      label: 'the first run reached the durable record',
    });
    await first.cluster.leave();
    await first.cluster.system.terminate();

    const second = await startNode('ddata-prune-durable', 47_121, { durable });
    const secondReplica = second.data.selfReplicaId();
    expect(secondReplica).not.toBe(firstReplica);
    await awaitCondition(() => second.data.get('hits') !== undefined, { label: 'the record reloaded' });
    await second.data.updateAsync<GCounter>('hits', GCounter.empty, (counter) => counter.increment(secondReplica, 2));
    expect(second.data.get<GCounter>('hits')?.value()).toBe(7);

    // No `MemberRemoved` is ever published for the first run in this
    // cluster; the pass finds its id in the value.
    await advance(second, DISSEMINATION_MS + 2 * PRUNING_INTERVAL_MS);
    expect(slotsOf(second, 'hits')).toEqual([secondReplica]);
    expect(second.data.get<GCounter>('hits')?.value()).toBe(7);
  });
});
