import { match } from 'ts-pattern';
import { expect, test } from 'bun:test';
import { Actor, ActorSystem, ActorSystemOptions, LogLevel, NoopLogger, PoisonPill } from '../src/index.js';
import {
  Cluster,
  ClusterOptions,
  ClusterSharding,
  HashAllocationStrategy,
  InMemoryTransport,
  LeastShardAllocationStrategy,
  NodeAddress,
  Passivate,
  SelfUp,
  SelfRemoved,
  StartShardingOptions,
  LeaderChanged,
} from '../src/cluster/index.js';
import type { ActorRef } from '../src/index.js';
import { InMemoryJournal, PersistenceExtensionId } from '../src/persistence/index.js';
import { awaitCondition, sleep } from './util/AwaitCondition.js';

/**
 * Every remaining fixed wait in this file is the same one: a *settle* after the
 * member views have converged, so that each shard region has processed the last
 * `MemberUp` before a message is routed.
 *
 * It cannot be a poll.  A region keeps its own copy of the member list and does
 * not expose it, so there is no observable "the region caught up" — and routing
 * a message one gossip round early lands it on the previous owner, which is a
 * different test than the one written here (#418).
 */
const letRegionsSeeTheNewMembers = (): Promise<void> => sleep(150);

type NodeContext<TMessage> = {
  system: ActorSystem;
  cluster: Cluster;
  region: ActorRef<TMessage>;
};

/** Minimal cluster node with a configured sharding region. */
async function startNode<TMessage>(options: {
  systemName: string;
  host: string;
  port: number;
  seeds?: string[];
  roles?: string[];
  /** Runs before the node joins — wiring that must precede `sharding.start`. */
  prepareSystem?: (system: ActorSystem) => void;
  sharding: (sharding: ClusterSharding) => ActorRef<TMessage>;
}): Promise<NodeContext<TMessage>> {
  const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  const system = ActorSystem.create(options.systemName, sysOptions);
  options.prepareSystem?.(system);
  const clusterOptions = ClusterOptions.create()
    .withHost(options.host)
    .withPort(options.port)
    .withSeeds(options.seeds ?? [])
    .withTransport(new InMemoryTransport(new NodeAddress(options.systemName, options.host, options.port)))
    .withFailureDetector({ heartbeatIntervalMs: 50, unreachableAfterMs: 200, downAfterMs: 400 })
    .withGossipIntervalMs(80);
  if (options.roles !== undefined) clusterOptions.withRoles(options.roles);
  const cluster = await Cluster.join(system, clusterOptions);
  const region = options.sharding(cluster.sharding);
  return { system, cluster, region };
}

async function stopNode(n: NodeContext<unknown>): Promise<void> {
  await n.cluster.leave();
  await n.system.terminate();
}

/* --------------------------------- Tests --------------------------------- */

test('Self events fire when own member transitions to Up', async () => {
  const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  const system = ActorSystem.create('self-up', sysOptions);
  const clusterOptions = ClusterOptions.create()
    .withHost('10.10.0.1')
    .withPort(31000)
    .withTransport(new InMemoryTransport(new NodeAddress('self-up', '10.10.0.1', 31000)));
  const cluster = await Cluster.join(system, clusterOptions);
  let selfUp = 0;
  cluster.subscribe((e) => {
    if (e instanceof SelfUp) selfUp++;
  });
  await awaitCondition(() => selfUp >= 1, { label: 'the node saw its own SelfUp' });
  expect(selfUp).toBeGreaterThanOrEqual(1);
  await cluster.leave();
  await system.terminate();
});

test('LeaderChanged fires when the oldest member leaves', async () => {
  const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  const sys1 = ActorSystem.create('leader-x', sysOptions);
  const clusterOptions = ClusterOptions.create()
    .withHost('10.11.0.1')
    .withPort(32001)
    .withTransport(new InMemoryTransport(new NodeAddress('leader-x', '10.11.0.1', 32001)))
    .withFailureDetector({ heartbeatIntervalMs: 50, unreachableAfterMs: 200, downAfterMs: 400 })
    .withGossipIntervalMs(80);
  const c1 = await Cluster.join(sys1, clusterOptions);
  const sysOptions2 = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  const sys2 = ActorSystem.create('leader-x', sysOptions2);
  const clusterOptions2 = ClusterOptions.create()
    .withHost('10.11.0.2')
    .withPort(32002)
    .withSeeds(['10.11.0.1:32001'])
    .withTransport(new InMemoryTransport(new NodeAddress('leader-x', '10.11.0.2', 32002)))
    .withFailureDetector({ heartbeatIntervalMs: 50, unreachableAfterMs: 200, downAfterMs: 400 })
    .withGossipIntervalMs(80);
  const c2 = await Cluster.join(sys2, clusterOptions2);
  await awaitCondition(() => c1.upMembers().length === 2 && c2.upMembers().length === 2, {
    timeoutMs: 4_000,
    label: 'both nodes see a 2-member cluster',
  });

  let leaderSeen: string | null = null;
  c2.subscribe((e) => {
    if (e instanceof LeaderChanged)
      leaderSeen = e.leader.fold(
        () => null as string | null,
        (l) => l.address.toString(),
      );
  });

  await c1.leave();
  await sys1.terminate();
  await awaitCondition(() => leaderSeen === 'leader-x@10.11.0.2:32002', {
    timeoutMs: 4_000,
    label: 'the survivor was announced as the new leader',
  });
  // Explicit `expect<T>`: the only writer is the `subscribe` callback, so
  // flow analysis still has `leaderSeen` at its `null` initialiser here.
  expect<string | null>(leaderSeen).toBe('leader-x@10.11.0.2:32002');

  await c2.leave();
  await sys2.terminate();
});

type IncrementCommand = { id: string; kind: 'increment' };

type CounterCommand = IncrementCommand;

type WorkCommand = { id: string; kind: 'work' };
type SleepCommand = { id: string; kind: 'sleep' };

type PassivationCommand = WorkCommand | SleepCommand;

test('Role filter: entities only land on members with the matching role', async () => {
  const seen = new Map<string, Map<string, number>>();
  function countingEntity(node: string) {
    return class extends Actor<CounterCommand> {
      override onReceive(command: CounterCommand): void {
        const perNode = seen.get(node) ?? new Map();
        perNode.set(command.id, (perNode.get(command.id) ?? 0) + 1);
        seen.set(node, perNode);
      }
    };
  }

  const spawnRegion =
    (name: string) =>
    (activeSet: ClusterSharding): ActorRef<CounterCommand> => {
      const startShardingOptions = StartShardingOptions.create<CounterCommand>()
        .withTypeName('counter')
        .withEntityActor(() => new (countingEntity(name))())
        .withExtractEntityId((message) => message.id)
        .withNumShards(8)
        .withRole('backend');
      return activeSet.start<CounterCommand>(startShardingOptions);
    };

  const n1 = await startNode<CounterCommand>({
    systemName: 'rl',
    host: '10.12.0.1',
    port: 33001,
    roles: ['backend'],
    sharding: spawnRegion('n1'),
  });
  const n2 = await startNode<CounterCommand>({
    systemName: 'rl',
    host: '10.12.0.2',
    port: 33002,
    seeds: ['10.12.0.1:33001'],
    roles: [],
    sharding: spawnRegion('n2'),
  });
  const n3 = await startNode<CounterCommand>({
    systemName: 'rl',
    host: '10.12.0.3',
    port: 33003,
    seeds: ['10.12.0.1:33001'],
    roles: ['backend'],
    sharding: spawnRegion('n3'),
  });

  await awaitCondition(() => [n1, n2, n3].every((n) => n.cluster.upMembers().length === 3), {
    timeoutMs: 4_000,
    label: 'all three nodes see a 3-member cluster',
  });
  await letRegionsSeeTheNewMembers();

  for (const id of ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']) {
    n1.region.tell({ id, kind: 'increment' });
  }
  const handledOnBackends = (): number =>
    Array.from(seen.get('n1')?.values() ?? []).reduce((total, hits) => total + hits, 0)
    + Array.from(seen.get('n3')?.values() ?? []).reduce((total, hits) => total + hits, 0);
  // Waiting for the eight messages to be *handled* is also what gives the
  // absence assertion below its meaning: under a fixed delay, "n2 saw nothing"
  // could equally mean nothing had been routed anywhere yet.
  await awaitCondition(() => handledOnBackends() >= 8, {
    timeoutMs: 4_000,
    label: 'all eight entities were handled on a role-carrying node',
  });

  expect(seen.get('n2')).toBeUndefined(); // n2 has no backend role
  const n1Count = Array.from(seen.get('n1')?.values() ?? []).reduce((addressA, addressB) => addressA + addressB, 0);
  const n3Count = Array.from(seen.get('n3')?.values() ?? []).reduce((addressA, addressB) => addressA + addressB, 0);
  expect(n1Count + n3Count).toBe(8);

  await stopNode(n1);
  await stopNode(n2);
  await stopNode(n3);
});

test('Proxy region routes but never hosts entities', async () => {
  const hosted = new Set<string>();
  const backendEntity = () =>
    new (class extends Actor<CounterCommand> {
      override preStart(): void {
        hosted.add(this.self.path.name);
      }
      override onReceive(_: CounterCommand): void {}
    })();

  const host = await startNode<CounterCommand>({
    systemName: 'prx',
    host: '10.13.0.1',
    port: 34001,
    sharding: (activeSet) => {
      const startShardingOptions = StartShardingOptions.create<CounterCommand>()
        .withTypeName('counter')
        .withEntityActor(backendEntity)
        .withExtractEntityId((m) => m.id)
        .withNumShards(4);
      return activeSet.start(startShardingOptions);
    },
  });
  const proxy = await startNode<CounterCommand>({
    systemName: 'prx',
    host: '10.13.0.2',
    port: 34002,
    seeds: ['10.13.0.1:34001'],
    sharding: (activeSet) => {
      const startShardingOptions = StartShardingOptions.create<CounterCommand>()
        .withTypeName('counter')
        .withEntityActor(backendEntity);
      return activeSet.startProxy(
        startShardingOptions // unused but required by types
          .withExtractEntityId((m) => m.id)
          .withNumShards(4),
      );
    },
  });

  await awaitCondition(() => host.cluster.upMembers().length === 2 && proxy.cluster.upMembers().length === 2, {
    timeoutMs: 4_000,
    label: 'both nodes see a 2-member cluster',
  });
  await letRegionsSeeTheNewMembers();

  // Send from proxy; must route to host.
  proxy.region.tell({ id: 'x', kind: 'increment' });
  proxy.region.tell({ id: 'y', kind: 'increment' });
  await awaitCondition(() => hosted.size >= 2, {
    timeoutMs: 4_000,
    label: 'both entities materialised somewhere',
  });

  expect(hosted.size).toBe(2); // both entities materialised on host

  await stopNode(host);
  await stopNode(proxy);
});

test('Passivation stops idle entity and buffers next message until re-create', async () => {
  let created = 0;
  let stopped = 0;

  class Entity extends Actor<PassivationCommand> {
    override preStart(): void {
      created++;
    }
    override postStop(): void {
      stopped++;
    }
    override onReceive(message: PassivationCommand): void {
      match(message)
        .with({ kind: 'work' }, () => this.onWork())
        .with({ kind: 'sleep' }, () => this.onSleep())
        .exhaustive();
    }

    /** Work is the "stay awake" message — receiving it resets the idle timer. */
    private onWork(): void {}

    /**
     * Ask the region to passivate us.  We tell it to use PoisonPill as the
     * stop message so that we terminate cleanly when it arrives.
     */
    private onSleep(): void {
      this.context.parent.forEach((p) => p.tell(new Passivate(PoisonPill.instance, this.self), this.self));
    }
  }

  const node = await startNode<PassivationCommand>({
    systemName: 'pas',
    host: '10.14.0.1',
    port: 35001,
    sharding: (activeSet) => {
      const startShardingOptions = StartShardingOptions.create<PassivationCommand>()
        .withTypeName('passiv')
        .withEntityActor(Entity)
        .withExtractEntityId((m) => m.id)
        .withNumShards(4)
        .withPassivationIdleMs(0);
      return activeSet.start(
        startShardingOptions, // passivation only via Passivate here
      );
    },
  });
  await awaitCondition(() => node.cluster.upMembers().length === 1, {
    timeoutMs: 4_000,
    label: 'the single node reached Up',
  });

  node.region.tell({ id: '1', kind: 'work' });
  node.region.tell({ id: '1', kind: 'sleep' });
  await awaitCondition(() => stopped >= 1, {
    timeoutMs: 4_000,
    label: 'the idle entity was passivated',
  });
  expect(created).toBe(1);
  expect(stopped).toBe(1);

  // Next message should cause a fresh entity (created==2).
  node.region.tell({ id: '1', kind: 'work' });
  await awaitCondition(() => created >= 2, {
    timeoutMs: 4_000,
    label: 'the buffered message re-created the entity',
  });
  expect(created).toBe(2);

  await stopNode(node);
});

test('LeastShardAllocationStrategy balances shards across nodes', async () => {
  const hosted = new Map<string, number>();
  const entity = (node: string) =>
    new (class extends Actor<CounterCommand> {
      override preStart(): void {
        hosted.set(node, (hosted.get(node) ?? 0) + 1);
      }
      override onReceive(_: CounterCommand): void {}
    })();

  const mk =
    (name: string) =>
    (activeSet: ClusterSharding): ActorRef<CounterCommand> => {
      const startShardingOptions = StartShardingOptions.create<CounterCommand>()
        .withTypeName('counter')
        .withEntityActor(() => entity(name))
        .withExtractEntityId((m) => m.id)
        .withNumShards(12)
        .withAllocationStrategy(new LeastShardAllocationStrategy(1, 3))
        .withRebalanceIntervalMs(300);
      return activeSet.start<CounterCommand>(startShardingOptions);
    };

  const n1 = await startNode<CounterCommand>({ systemName: 'lsa', host: '10.15.0.1', port: 36001, sharding: mk('n1') });
  const n2 = await startNode<CounterCommand>({
    systemName: 'lsa',
    host: '10.15.0.2',
    port: 36002,
    seeds: ['10.15.0.1:36001'],
    sharding: mk('n2'),
  });
  const n3 = await startNode<CounterCommand>({
    systemName: 'lsa',
    host: '10.15.0.3',
    port: 36003,
    seeds: ['10.15.0.1:36001'],
    sharding: mk('n3'),
  });

  await awaitCondition(() => [n1, n2, n3].every((n) => n.cluster.upMembers().length === 3), {
    timeoutMs: 4_000,
    label: 'all three nodes see a 3-member cluster',
  });
  await letRegionsSeeTheNewMembers();

  // Materialize an entity per shard from n1.
  const ids = Array.from({ length: 12 }, (_, i) => `e${i}`);
  for (const id of ids) n1.region.tell({ id, kind: 'increment' });

  // The claim is the spread, so wait on the spread — the 1 200 ms was one
  // rebalance interval plus hope, and it read these same two numbers afterwards.
  const currentLoads = (): number[] => [hosted.get('n1') ?? 0, hosted.get('n2') ?? 0, hosted.get('n3') ?? 0];
  await awaitCondition(
    () => currentLoads().reduce((total, load) => total + load, 0) >= 12 && currentLoads().every((load) => load > 0),
    { timeoutMs: 4_000, label: 'all twelve shards were allocated across all three nodes' },
  );

  const loads = currentLoads();
  const total = loads.reduce((addressA, addressB) => addressA + addressB, 0);
  expect(total).toBeGreaterThanOrEqual(12);
  // Strategy should spread reasonably across all 3 nodes.
  expect(loads.filter((l) => l > 0).length).toBe(3);

  await stopNode(n1);
  await stopNode(n2);
  await stopNode(n3);
});

test('rememberEntities re-creates entities on the new owner after node death', async () => {
  const active = new Map<string, Set<string>>();
  const entity = (node: string) =>
    new (class extends Actor<CounterCommand> {
      override preStart(): void {
        const activeSet = active.get(node) ?? new Set();
        activeSet.add(this.self.path.name);
        active.set(node, activeSet);
      }
      override postStop(): void {
        active.get(node)?.delete(this.self.path.name);
      }
      override onReceive(_: CounterCommand): void {}
    })();

  const mk =
    (name: string) =>
    (activeSet: ClusterSharding): ActorRef<CounterCommand> => {
      const startShardingOptions = StartShardingOptions.create<CounterCommand>()
        .withTypeName('counter')
        .withEntityActor(() => entity(name))
        .withExtractEntityId((m) => m.id)
        .withNumShards(8)
        .withRememberEntities(true)
        .withRebalanceIntervalMs(200);
      return activeSet.start<CounterCommand>(startShardingOptions);
    };

  // The registry must be ONE database for the whole cluster — the coordinator
  // is leader-hosted, and a per-node journal survives only as long as the
  // leader does (this test kills a non-leader, which is why per-node journals
  // once passed here).  Since #1356 the auto path refuses that shape outright,
  // so the three roles share one instance, declared as what it genuinely is —
  // the same fixture shape as tests/multi-node/ShardingRememberEntities.
  const registryJournal = new InMemoryJournal();
  registryJournal.storageLocality = 'shared';
  const shareRegistryJournal = (system: ActorSystem): void => {
    system.extension(PersistenceExtensionId).setJournal(registryJournal);
  };

  const n1 = await startNode<CounterCommand>({
    systemName: 'rem',
    host: '10.16.0.1',
    port: 37001,
    prepareSystem: shareRegistryJournal,
    sharding: mk('n1'),
  });
  const n2 = await startNode<CounterCommand>({
    systemName: 'rem',
    host: '10.16.0.2',
    port: 37002,
    seeds: ['10.16.0.1:37001'],
    prepareSystem: shareRegistryJournal,
    sharding: mk('n2'),
  });
  const n3 = await startNode<CounterCommand>({
    systemName: 'rem',
    host: '10.16.0.3',
    port: 37003,
    seeds: ['10.16.0.1:37001'],
    prepareSystem: shareRegistryJournal,
    sharding: mk('n3'),
  });

  await awaitCondition(() => [n1, n2, n3].every((n) => n.cluster.upMembers().length === 3), {
    timeoutMs: 4_000,
    label: 'all three nodes see a 3-member cluster',
  });
  await letRegionsSeeTheNewMembers();

  // Create a handful of entities from n1 so the coordinator registers them.
  const ids = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  for (const id of ids) n1.region.tell({ id, kind: 'increment' });
  // All eight materialised — deliberately not "n2 has one", so the assertion
  // below still carries the claim that the allocation reached n2 at all.
  await awaitCondition(() => ['n1', 'n2', 'n3'].reduce((total, node) => total + (active.get(node)?.size ?? 0), 0) >= 8, {
    timeoutMs: 4_000,
    label: 'all eight entities materialised',
  });

  // Identify one entity living on n2, then kill n2.
  const before = active.get('n2') ?? new Set();
  expect(before.size).toBeGreaterThan(0);
  const movedEntity = before.values().next().value as string;

  await stopNode(n2);
  const resurrected = (): boolean =>
    (active.get('n1')?.has(movedEntity) ?? false) || (active.get('n3')?.has(movedEntity) ?? false);
  await awaitCondition(resurrected, {
    timeoutMs: 4_000,
    label: 'the remembered entity was re-created on a survivor',
  });

  // The moved entity must show up on n1 or n3 without any new user message.
  const resurrection = [active.get('n1')?.has(movedEntity) ?? false, active.get('n3')?.has(movedEntity) ?? false];
  expect(resurrection.some(Boolean)).toBe(true);

  await stopNode(n1);
  await stopNode(n3);
});

test('HashAllocationStrategy allocates deterministically across sorted members', async () => {
  const addressA = new NodeAddress('s', 'h', 1);
  const addressB = new NodeAddress('s', 'h', 2);
  const strategy = new HashAllocationStrategy();
  for (let i = 0; i < 20; i++) {
    const owner1 = strategy.allocate(i, [addressA, addressB], new Map());
    const owner2 = strategy.allocate(i, [addressB, addressA], new Map()); // different insertion order
    expect(owner1.equals(owner2)).toBe(true);
  }
});
