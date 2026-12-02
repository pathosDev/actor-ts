import { match } from 'ts-pattern';
import { describe, expect, test } from 'bun:test';
import { Actor } from '../../../../../src/Actor.js';
import { ActorSystem } from '../../../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../../../src/ActorSystemOptions.js';
import { Cluster } from '../../../../../src/cluster/Cluster.js';
import { ClusterOptions } from '../../../../../src/cluster/ClusterOptions.js';
import { InMemoryTransport } from '../../../../../src/cluster/Transport.js';
import { NodeAddress } from '../../../../../src/cluster/NodeAddress.js';
import { ClusterSharding } from '../../../../../src/cluster/sharding/ClusterSharding.js';
import { StartShardingOptions } from '../../../../../src/cluster/sharding/StartShardingOptions.js';
import { LogLevel, NoopLogger } from '../../../../../src/Logger.js';
import type { ActorRef } from '../../../../../src/ActorRef.js';
import { awaitCondition, sleep } from '../../../../util/AwaitCondition.js';

type PingCommand = { id: string; kind: 'ping'; payload?: string };
type EchoCommand = { id: string; kind: 'echo'; payload?: string };

type Command = PingCommand | EchoCommand;

class Entity extends Actor<Command> {
  override onReceive(m: Command): void {
    match(m)
      .with({ kind: 'ping' }, () => this.onPing())
      .with({ kind: 'echo' }, (c) => this.onEcho(c))
      .exhaustive();
  }

  private onPing(): void {
    this.sender.forEach((s) => s.tell('pong'));
  }

  private onEcho(command: EchoCommand): void {
    this.sender.forEach((s) => s.tell(command.payload ?? ''));
  }
}

/**
 * Kept as a name so every call site here stays unchanged; the body forwards to
 * the shared helper (#418), which names the awaited state in its timeout message
 * and — unlike the deadline loop it replaces — cannot fall through silently.
 */
const waitFor = (
  predicate: () => boolean,
  timeoutMs = 5_000,
  stepMs = 20,
  label = 'the awaited sharding/membership state',
): Promise<void> => awaitCondition(predicate, { timeoutMs, intervalMs: stepMs, label });

type Node = {
  sys: ActorSystem;
  cluster: Cluster;
  region: ActorRef<Command>;
};

async function startNode(sysName: string, p: number, seeds: string[] = []): Promise<Node> {
  const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  const sys = ActorSystem.create(sysName, sysOptions);
  const clusterOptions = ClusterOptions.create()
    .withHost('h')
    .withPort(p)
    .withSeeds(seeds)
    .withTransport(new InMemoryTransport(new NodeAddress(sysName, 'h', p)))
    .withGossipIntervalMs(30);
  const cluster = await Cluster.join(sys, clusterOptions);
  const shardingOptions = StartShardingOptions.create<Command>()
    .withTypeName('entity')
    .withEntityActor(Entity)
    .withExtractEntityId((m) => m.id)
    .withNumShards(16);
  const region = cluster.sharding.start<Command>(shardingOptions);
  return { sys, cluster, region };
}

async function stopAll(nodes: Node[]): Promise<void> {
  for (const node of nodes) {
    await node.cluster.leave();
    await node.sys.terminate();
  }
}

describe('ClusterSharding — initialization after convergence', () => {
  test('ask succeeds once every node has converged and its region has registered', async () => {
    const sysName = 'init-a';
    const base = 45_100;
    const seed = await startNode(sysName, base);
    const n1 = await startNode(sysName, base + 1, [`${sysName}@h:${base}`]);
    const nodes = [seed, n1];

    await waitFor(() => nodes.every((node) => node.cluster.upMembers().length === 2));
    // Membership convergence is not registration: a region registers with the
    // coordinator on the leader, over a retry timer of its own, so a converged
    // cluster can still hold an unregistered region.  This waits on the
    // registration itself, which the fixed sleep here only approximated (#1317).
    //
    // The sleep was never protecting the message: one sent before registration
    // is buffered by the region and delivered once a shard home arrives.  What
    // it was protecting is the ask below, whose own deadline runs while the
    // message waits in that buffer.
    await waitFor(() => nodes.every((node) => node.cluster.sharding.isRegistered('entity')));

    const reply = await seed.region.ask<string>({ id: 'warm-0', kind: 'ping' }, 3_000);
    expect(reply).toBe('pong');

    await stopAll(nodes);
  }, 15_000);

  test('ask reaches entities on both nodes (remote + local shard homes)', async () => {
    const sysName = 'init-b';
    const base = 45_200;
    const seed = await startNode(sysName, base);
    const n1 = await startNode(sysName, base + 1, [`${sysName}@h:${base}`]);
    const nodes = [seed, n1];

    await waitFor(() => nodes.every((node) => node.cluster.upMembers().length === 2));
    // Membership convergence is not registration: a region registers with the
    // coordinator on the leader, over a retry timer of its own, so a converged
    // cluster can still hold an unregistered region.  This waits on the
    // registration itself, which the fixed sleep here only approximated (#1317).
    //
    // The sleep was never protecting the message: one sent before registration
    // is buffered by the region and delivered once a shard home arrives.  What
    // it was protecting is the ask below, whose own deadline runs while the
    // message waits in that buffer.
    await waitFor(() => nodes.every((node) => node.cluster.sharding.isRegistered('entity')));

    // 16 shards, HashAllocationStrategy splits ~50/50.  All asks must succeed
    // regardless of whether the shard is local or remote relative to the asker.
    const replies = await Promise.all(
      Array.from({ length: 16 }, (_, i) => seed.region.ask<string>({ id: `e-${i}`, kind: 'echo', payload: `reply-${i}` }, 3_000)),
    );
    expect(replies).toEqual(Array.from({ length: 16 }, (_, i) => `reply-${i}`));

    await stopAll(nodes);
  }, 15_000);

  test('ask works from either node to entities on either node', async () => {
    const sysName = 'init-c';
    const base = 45_300;
    const seed = await startNode(sysName, base);
    const n1 = await startNode(sysName, base + 1, [`${sysName}@h:${base}`]);
    const nodes = [seed, n1];

    await waitFor(() => nodes.every((node) => node.cluster.upMembers().length === 2));
    // Membership convergence is not registration: a region registers with the
    // coordinator on the leader, over a retry timer of its own, so a converged
    // cluster can still hold an unregistered region.  This waits on the
    // registration itself, which the fixed sleep here only approximated (#1317).
    //
    // The sleep was never protecting the message: one sent before registration
    // is buffered by the region and delivered once a shard home arrives.  What
    // it was protecting is the ask below, whose own deadline runs while the
    // message waits in that buffer.
    await waitFor(() => nodes.every((node) => node.cluster.sharding.isRegistered('entity')));

    for (let i = 0; i < 8; i++) {
      const fromA = await seed.region.ask<string>({ id: `x-${i}`, kind: 'ping' }, 3_000);
      const fromB = await n1.region.ask<string>({ id: `y-${i}`, kind: 'ping' }, 3_000);
      expect(fromA).toBe('pong');
      expect(fromB).toBe('pong');
    }

    await stopAll(nodes);
  }, 15_000);

  test('ask succeeds after sleeping past the rebalance tick', async () => {
    const sysName = 'init-d';
    const base = 45_400;
    const seed = await startNode(sysName, base);
    const n1 = await startNode(sysName, base + 1, [`${sysName}@h:${base}`]);
    const nodes = [seed, n1];

    await waitFor(() => seed.cluster.upMembers().length === 2);
    // Let the coordinator's rebalance timer fire at least once.
    await sleep(2_200);

    const reply = await seed.region.ask<string>({ id: 'warm-0', kind: 'ping' }, 3_000);
    expect(reply).toBe('pong');

    await stopAll(nodes);
  }, 15_000);
});

/* -------------------------- cluster.sharding facade --------------------- */

describe('cluster.sharding', () => {
  test('returns a ClusterSharding instance', async () => {
    const sysName = 'cs-facade-a';
    const node = await startNode(sysName, 45_500);
    try {
      expect(node.cluster.sharding).toBeInstanceOf(ClusterSharding);
    } finally {
      await stopAll([node]);
    }
  });

  test('is memoised — repeated reads return the same instance', async () => {
    const sysName = 'cs-facade-b';
    const node = await startNode(sysName, 45_510);
    try {
      const nodeA = node.cluster.sharding;
      const nodeB = node.cluster.sharding;
      expect(nodeA).toBe(nodeB);
    } finally {
      await stopAll([node]);
    }
  });

  test('resolves to the same instance as the explicit ClusterSharding.get(...)', async () => {
    const sysName = 'cs-facade-c';
    const node = await startNode(sysName, 45_520);
    try {
      const viaProperty = node.cluster.sharding;
      const viaStatic = ClusterSharding.get(node.sys, node.cluster);
      expect(viaProperty).toBe(viaStatic);
    } finally {
      await stopAll([node]);
    }
  });

  test('start() works through the property — round-trips a ping', async () => {
    const sysName = 'cs-facade-d';
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create(sysName, sysOptions);
    const clusterOptions = ClusterOptions.create()
      .withHost('h')
      .withPort(45_530)
      .withTransport(new InMemoryTransport(new NodeAddress(sysName, 'h', 45_530)))
      .withGossipIntervalMs(30);
    const cluster = await Cluster.join(sys, clusterOptions);
    try {
      const shardingOptions = StartShardingOptions.create<Command>()
        .withExtractEntityId((m: Command) => m.id)
        .withNumShards(4);
      const region = cluster.sharding.start('entity', Entity, shardingOptions);
      await waitFor(() => cluster.upMembers().length === 1);
      const reply = await region.ask<string>({ id: 'e-1', kind: 'ping' }, 2_000);
      expect(reply).toBe('pong');
    } finally {
      await cluster.leave();
      await sys.terminate();
    }
  }, 15_000);
});

/* -------------------------- LRU passivation (#82) ----------------------- */

/**
 * Each `TaggedEntity` instance carries a unique tag (random string) and
 * echoes it on every `ping`.  Tests assert which entities were
 * recreated by comparing tags across pings to the same entityId — a
 * different tag means LRU evicted the earlier instance and a fresh
 * one materialised on the next message.
 */
class TaggedEntity extends Actor<{ id: string; kind: 'ping' }> {
  private readonly tag = Math.random().toString(36).slice(2, 10);
  override onReceive(_m: { id: string; kind: 'ping' }): void {
    this.sender.forEach((s) => s.tell(this.tag));
  }
}

interface LruNode extends Node {
  region: ActorRef<{ id: string; kind: 'ping' }>;
}

const LRU_TYPE_NAME = 'lru-entity';

/**
 * Entities resident on this node.  Eviction is asynchronous — the region
 * passivates and then waits for the cell's `Terminated` — so the count
 * dropping back to the cap is the observable that the fixed "let the
 * Terminated messages drain" sleeps were standing in for (#418).
 */
async function residentEntities(node: LruNode): Promise<number> {
  const shards = await node.cluster.sharding.shards(LRU_TYPE_NAME);
  return shards.reduce((sum, shard) => sum + shard.entityCount, 0);
}

async function startLruNode(sysName: string, p: number, maxEntities: number): Promise<LruNode> {
  const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  const sys = ActorSystem.create(sysName, sysOptions);
  const clusterOptions = ClusterOptions.create()
    .withHost('h')
    .withPort(p)
    .withSeeds([])
    .withTransport(new InMemoryTransport(new NodeAddress(sysName, 'h', p)))
    .withGossipIntervalMs(30);
  const cluster = await Cluster.join(sys, clusterOptions);
  const shardingOptions = StartShardingOptions.create<{ id: string; kind: 'ping' }>()
    .withTypeName(LRU_TYPE_NAME)
    .withEntityActor(TaggedEntity)
    .withExtractEntityId((m) => m.id)
    .withNumShards(16)
    .withMaxEntities(maxEntities);
  const region = cluster.sharding.start<{ id: string; kind: 'ping' }>(shardingOptions);
  return { sys, cluster, region: region as ActorRef<{ id: string; kind: 'ping' }> } as LruNode;
}

describe('ClusterSharding — LRU passivation (#82)', () => {
  test('exceeding maxEntities evicts the oldest entity, freeing room for the new one', async () => {
    // Single-node cluster keeps shard placement deterministic — every
    // entity lands on this region.  cap=3, send to 5 distinct ids in
    // order; the first two activated must be evicted by the time the
    // last two land.
    const node = await startLruNode('lru-evict', 46_001, 3);
    try {
      await sleep(60); // settle convergence
      const ids = ['a', 'b', 'c', 'd', 'e'];
      const firstTags = new Map<string, string>();
      for (const id of ids) {
        const tag = await node.region.ask<string>({ id, kind: 'ping' }, 3_000);
        firstTags.set(id, tag);
        // Tiny gap so each entity's `lastActivity` is distinguishable.
        await sleep(5);
      }
      expect(firstTags.size).toBe(5);

      // Let any outstanding Terminated messages drain.
      await awaitCondition(async () => (await residentEntities(node)) <= 3, {
        timeoutMs: 4_000,
        intervalMs: 20,
        label: 'the LRU evicted back down to the cap of 3',
      });

      // 'a' and 'b' were the oldest — eviction should have replaced
      // them with fresh instances on subsequent activity.  We re-ping
      // them and assert the tag is *different* (fresh instance).
      const aAgain = await node.region.ask<string>({ id: 'a', kind: 'ping' }, 3_000);
      expect(aAgain).not.toBe(firstTags.get('a'));

      // 'd' and 'e' are recent and must NOT have been evicted —
      // their tag stays stable.  (We DON'T check 'c' because the
      // exact eviction count depends on serialised mailbox timing.)
      const eAgain = await node.region.ask<string>({ id: 'e', kind: 'ping' }, 3_000);
      expect(eAgain).toBe(firstTags.get('e')!);
    } finally {
      await stopAll([node]);
    }
  });

  test('default (no maxEntities) keeps every entity resident', async () => {
    // Sanity check: the LRU path is opt-in.  With maxEntities=0, an
    // identical 5-id workload must produce 5 stable tags — no
    // eviction, no recreation.
    const node = await startLruNode('lru-uncapped', 46_101, 0);
    try {
      // Settle the single-node convergence, exactly as the sibling LRU case
      // above does: the asks that follow carry their own 3 s budget.
      await sleep(60);
      const ids = ['p', 'q', 'r', 's', 't'];
      const firstTags = new Map<string, string>();
      for (const id of ids) {
        const tag = await node.region.ask<string>({ id, kind: 'ping' }, 3_000);
        firstTags.set(id, tag);
      }
      // The claim is that nothing was evicted, so the observable is the full
      // set still being resident — not a wall-clock margin.
      await awaitCondition(async () => (await residentEntities(node)) === 5, {
        timeoutMs: 4_000,
        intervalMs: 20,
        label: 'all five entities stayed resident',
      });
      for (const id of ids) {
        const same = await node.region.ask<string>({ id, kind: 'ping' }, 3_000);
        expect(same).toBe(firstTags.get(id)!);
      }
    } finally {
      await stopAll([node]);
    }
  });

  test('passivated entity is recreated transparently on next message', async () => {
    // Shape from issue body: send to a passivated entity → it's
    // re-spawned via `entityActor`.  The user-visible behaviour
    // (round-trip ask succeeds) must hold even after eviction.
    const node = await startLruNode('lru-recreate', 46_201, 2);
    try {
      // Settle the single-node convergence; the asks below carry their own
      // 3 s budget.
      await sleep(60);
      const t1 = await node.region.ask<string>({ id: 'evictee', kind: 'ping' }, 3_000);
      // Drive enough fresh ids to push 'evictee' out of the cap.
      for (const id of ['f1', 'f2', 'f3']) {
        // Tiny gap so each entity's `lastActivity` is distinguishable — the
        // elapsed time IS what the LRU order is computed from.
        await sleep(5);
        await node.region.ask<string>({ id, kind: 'ping' }, 3_000);
      }
      await awaitCondition(async () => (await residentEntities(node)) <= 2, {
        timeoutMs: 4_000,
        intervalMs: 20,
        label: 'the LRU evicted back down to the cap of 2',
      });
      const t2 = await node.region.ask<string>({ id: 'evictee', kind: 'ping' }, 3_000);
      // Different tag confirms re-creation; second ask succeeding at
      // all confirms re-spawn went through cleanly.
      expect(t2).not.toBe(t1);
    } finally {
      await stopAll([node]);
    }
  });
});
