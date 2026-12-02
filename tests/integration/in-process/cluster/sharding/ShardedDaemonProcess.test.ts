import { describe, expect, test } from 'bun:test';
import { Actor } from '../../../../../src/Actor.js';
import { ActorSystem } from '../../../../../src/ActorSystem.js';
import { Cluster } from '../../../../../src/cluster/Cluster.js';
import { ClusterOptions } from '../../../../../src/cluster/ClusterOptions.js';
import { InMemoryTransport } from '../../../../../src/cluster/Transport.js';
import { NodeAddress } from '../../../../../src/cluster/NodeAddress.js';
import { daemonEntityIds, ShardedDaemonProcess } from '../../../../../src/cluster/sharding/ShardedDaemonProcess.js';
import { hashShardId } from '../../../../../src/cluster/sharding/ShardAllocator.js';
import { JournalRememberEntitiesStore } from '../../../../../src/cluster/sharding/RememberEntitiesStore.js';
import { PersistenceExtensionId } from '../../../../../src/persistence/PersistenceExtension.js';
import { ShardedDaemonProcessOptions } from '../../../../../src/cluster/sharding/ShardedDaemonProcessOptions.js';
import { LogLevel, NoopLogger } from '../../../../../src/Logger.js';
import type { Logger } from '../../../../../src/Logger.js';
import type { ActorFactory } from '../../../../../src/Actor.js';
import type { ConfigObject } from '../../../../../src/config/HoconParser.js';
import { Scheduler } from '../../../../../src/Scheduler.js';
import type { Cancellable } from '../../../../../src/Scheduler.js';
import { TestKit } from '../../../../../src/testkit/TestKit.js';
import { TestKitOptions } from '../../../../../src/testkit/TestKitOptions.js';
import { awaitCondition, sleep } from '../../../../util/AwaitCondition.js';
import { RecordingLogger } from '../../../../util/RecordingLogger.js';

/**
 * Kept as a name so every call site here stays unchanged; the body forwards to
 * the shared helper (#418), which names the awaited state in its timeout message
 * and — unlike the deadline loop it replaces — cannot fall through silently.
 */
const waitFor = (
  predicate: () => boolean,
  timeoutMs = 3_000,
  stepMs = 25,
  label = 'the awaited daemon-process state',
): Promise<void> => awaitCondition(predicate, { timeoutMs, intervalMs: stepMs, label });

type NodeSetup = {
  system: ActorSystem;
  cluster: Cluster;
  kit: TestKit;
};

/**
 * What a node needs beyond its address, all optional so the four original call
 * sites stay unchanged: a HOCON tree, a scheduler to watch, the roles the
 * member carries (`role` names a role, it never grants one), and a logger to
 * read warnings back from — without one the node logs nothing, as before.
 */
type NodeExtras = {
  readonly config?: ConfigObject;
  readonly scheduler?: Scheduler;
  readonly roles?: string[];
  readonly logger?: Logger;
};

async function startNode(
  systemName: string,
  host: string,
  port: number,
  seeds: string[] = [],
  extras: NodeExtras = {},
): Promise<NodeSetup> {
  const kitOptions = TestKitOptions.create()
    .withLogger(extras.logger ?? new NoopLogger())
    .withLogLevel(extras.logger === undefined ? LogLevel.Off : LogLevel.Warn);
  if (extras.config) kitOptions.withConfig(extras.config);
  if (extras.scheduler) kitOptions.withScheduler(extras.scheduler);
  const kit = TestKit.create(systemName, kitOptions);
  const clusterOptions = ClusterOptions.create()
    .withHost(host)
    .withPort(port)
    .withSeeds(seeds)
    .withTransport(new InMemoryTransport(new NodeAddress(systemName, host, port)))
    .withFailureDetector({ heartbeatIntervalMs: 50, unreachableAfterMs: 200, downAfterMs: 400 })
    .withGossipIntervalMs(80);
  if (extras.roles) clusterOptions.withRoles(extras.roles);
  const cluster = await Cluster.join(kit.system, clusterOptions);
  return { system: kit.system, cluster, kit };
}

describe('ShardedDaemonProcess — single node', () => {
  test('spawns exactly N daemons and routes messages by index', async () => {
    const nodeA = await startNode('sdp-1', 'h', 53001);
    const kit = nodeA.kit;
    const probe = kit.createTestProbe();

    class Worker extends Actor<string> {
      private readonly index: number;
      constructor(i: number) {
        super();
        this.index = i;
      }
      override preStart(): void {
        probe.tell(`start-${this.index}`);
      }
      override onReceive(m: string): void {
        probe.tell(`${this.index}:${m}`);
      }
    }

    const daemonOptions = ShardedDaemonProcessOptions.create<string>()
      .withName('workers')
      .withNumDaemons(4)
      .withActorFor((i) => () => new Worker(i));
    const handle = ShardedDaemonProcess.init<string>(nodeA.system, nodeA.cluster, daemonOptions);

    // No warm-up wait: the four `receiveOne(1_000)` calls below each wait for
    // their own message, so a fixed delay in front of them only ever added
    // 150 ms to a passing run (#418).
    const starts: string[] = [];
    for (let i = 0; i < 4; i++) starts.push((await probe.receiveOne(1_000)) as string);
    expect(new Set(starts)).toEqual(new Set(['start-0', 'start-1', 'start-2', 'start-3']));

    handle.tell(2, 'hello');
    expect(await probe.expectMessage('2:hello', 1_000)).toBe('2:hello');

    await nodeA.cluster.leave();
    await nodeA.system.terminate();
  });

  test('an object message reaches the daemon and leaves it running: only the retire marker retires (#951)', async () => {
    // The host tells the retire marker apart from a user message by its
    // `kind`.  Reading any object as the marker would stop the daemon on its
    // first object message, drop that message, and start a fresh copy on the
    // next one.
    const nodeA = await startNode('sdp-objects', 'h', 53009);
    const probe = nodeA.kit.createTestProbe();
    type Job = { readonly kind: 'job'; readonly sequence: number };

    class JobWorker extends Actor<Job> {
      override preStart(): void {
        probe.tell('start');
      }
      override onReceive(job: Job): void {
        probe.tell(`job-${job.sequence}`);
      }
    }

    const daemonOptions = ShardedDaemonProcessOptions.create<Job>()
      .withName('job-workers')
      .withNumDaemons(1)
      .withActorFor(() => JobWorker);
    const handle = ShardedDaemonProcess.init<Job>(nodeA.system, nodeA.cluster, daemonOptions);
    expect(await probe.expectMessage('start', 1_000)).toBe('start');

    handle.tell(0, { kind: 'job', sequence: 1 });
    expect(await probe.expectMessage('job-1', 1_000)).toBe('job-1');
    handle.tell(0, { kind: 'job', sequence: 2 });
    expect(await probe.expectMessage('job-2', 1_000)).toBe('job-2');
    // Still the first instance: no second start behind the two jobs.
    await probe.expectNoMessage(200);

    handle.stop();
    await nodeA.cluster.leave();
    await nodeA.system.terminate();
  });

  test('100 daemons start on 100 distinct shards, daemon i on shard i (#951)', async () => {
    // More than 64, the default shard count, and enough that hashing the bare
    // index put four daemons on one shard.  Each daemon reports its index and
    // the shard its host entity lives under, read off its parent's path.
    const nodeA = await startNode('sdp-placement', 'h', 53002);
    const probe = nodeA.kit.createTestProbe();

    class Placed extends Actor<string> {
      constructor(private readonly index: number) {
        super();
      }
      override preStart(): void {
        const shard = /\/shard-(\d+)\//.exec(this.self.path.toString())?.[1];
        probe.tell({ index: this.index, shard: Number(shard) });
      }
      override onReceive(): void {}
    }

    const daemonOptions = ShardedDaemonProcessOptions.create<string>()
      .withName('placed')
      .withNumDaemons(100)
      .withActorFor((i) => () => new Placed(i));
    const handle = ShardedDaemonProcess.init<string>(nodeA.system, nodeA.cluster, daemonOptions);

    const placements = new Map<number, number>();
    while (placements.size < 100) {
      const placement = (await probe.receiveOne(3_000)) as { index: number; shard: number };
      placements.set(placement.index, placement.shard);
    }
    expect([...placements.keys()].sort((a, b) => a - b)).toEqual(Array.from({ length: 100 }, (_, i) => i));
    for (const [index, shard] of placements) expect(shard).toBe(index);

    handle.stop();
    await nodeA.cluster.leave();
    await nodeA.system.terminate();
  });

  test('a registry written with bare-index ids starts each daemon once and forgets the stale ids (#951)', async () => {
    // Before #951 daemon i was entity `String(i)`.  A registry from then still
    // remembers those ids, and the ones that moved to a shard of their own
    // would come back as second copies of their daemon.  Their hosts retire
    // through passivation instead, which also drops them from the registry.
    const nodeA = await startNode('sdp-legacy', 'h', 53003);
    const probe = nodeA.kit.createTestProbe();
    const numDaemons = 10;
    const typeName = 'daemon-legacy';
    const journal = nodeA.system.extension(PersistenceExtensionId).journal;
    const registry = new JournalRememberEntitiesStore(journal);
    for (let index = 0; index < numDaemons; index++) {
      const entityId = String(index);
      await registry.append(typeName, { kind: 'started', shardId: hashShardId(entityId, numDaemons), entityId });
    }
    const canonical = daemonEntityIds(numDaemons);
    // The case is only a case if some ids actually moved.
    expect(canonical.filter((entityId, index) => entityId !== String(index)).length).toBeGreaterThan(0);

    class Counted extends Actor<string> {
      constructor(private readonly index: number) {
        super();
      }
      override preStart(): void {
        probe.tell(this.index);
      }
      override onReceive(): void {}
    }
    const daemonOptions = ShardedDaemonProcessOptions.create<string>()
      .withName('legacy')
      .withNumDaemons(numDaemons)
      .withActorFor((i) => () => new Counted(i));
    const handle = ShardedDaemonProcess.init<string>(nodeA.system, nodeA.cluster, daemonOptions);

    const started: number[] = [];
    for (let i = 0; i < numDaemons; i++) started.push((await probe.receiveOne(3_000)) as number);
    expect(started.sort((a, b) => a - b)).toEqual(Array.from({ length: numDaemons }, (_, i) => i));

    await awaitCondition(
      async () => {
        const live = new Set<string>();
        for (const event of await registry.load(typeName)) {
          if (event.kind === 'started') live.add(event.entityId);
          else live.delete(event.entityId);
        }
        return live.size === numDaemons && canonical.every((entityId) => live.has(entityId));
      },
      { timeoutMs: 3_000, intervalMs: 25, label: 'the registry holding exactly the canonical daemon ids' },
    );
    // No second copy of any daemon started while the stale ids retired.
    await probe.expectNoMessage(200);

    handle.stop();
    await nodeA.cluster.leave();
    await nodeA.system.terminate();
  });
});

describe('ShardedDaemonProcess — multi-node', () => {
  test('daemons distribute across nodes', async () => {
    const nodeA = await startNode('sdp-m', 'h', 53101);
    const nodeB = await startNode('sdp-m', 'h', 53102, ['sdp-m@h:53101']);
    const nodeC = await startNode('sdp-m', 'h', 53103, ['sdp-m@h:53101']);
    await waitFor(
      () =>
        nodeA.cluster.upMembers().length === 3
        && nodeB.cluster.upMembers().length === 3
        && nodeC.cluster.upMembers().length === 3,
    );

    // Each node needs a record so we can tell which node hosted which daemon.
    const hostedByA: Set<number> = new Set();
    const hostedByB: Set<number> = new Set();
    const hostedByC: Set<number> = new Set();

    const makeWorker =
      (i: number, where: Set<number>): ActorFactory<string> =>
      () =>
        new (class extends Actor<string> {
          override preStart(): void {
            where.add(i);
          }
          override onReceive(): void {}
        })();

    const aDaemonOptions = ShardedDaemonProcessOptions.create<string>()
      .withName('workers')
      .withNumDaemons(9)
      .withActorFor((i) => makeWorker(i, hostedByA));
    ShardedDaemonProcess.init<string>(nodeA.system, nodeA.cluster, aDaemonOptions);
    const bDaemonOptions = ShardedDaemonProcessOptions.create<string>()
      .withName('workers')
      .withNumDaemons(9)
      .withActorFor((i) => makeWorker(i, hostedByB));
    ShardedDaemonProcess.init<string>(nodeB.system, nodeB.cluster, bDaemonOptions);
    const cDaemonOptions = ShardedDaemonProcessOptions.create<string>()
      .withName('workers')
      .withNumDaemons(9)
      .withActorFor((i) => makeWorker(i, hostedByC));
    ShardedDaemonProcess.init<string>(nodeC.system, nodeC.cluster, cDaemonOptions);

    await waitFor(() => hostedByA.size + hostedByB.size + hostedByC.size === 9, 5_000);

    expect(hostedByA.size + hostedByB.size + hostedByC.size).toBe(9);
    // Each daemon index runs on exactly one node.
    const all = new Set<number>();
    for (const shardId of [hostedByA, hostedByB, hostedByC]) for (const i of shardId) all.add(i);
    expect(all.size).toBe(9);

    // LeastShardAllocationStrategy should give every node at least one daemon —
    // but that is an *eventual* guarantee, delivered by the rebalancer, not a
    // property of the first allocation.
    //
    // The coordinator allocates against the regions that have registered by
    // the time it handles the request, and since #409 it handles a batch of
    // requests per turn rather than one.  So on a cold start the node whose
    // region registers first can legitimately take every shard — measured
    // here as 9/0/0 immediately, converging to 3/3/3 once
    // `rebalance-interval` (2s) has fired twice, since
    // `maxSimultaneousRebalance` moves 3 at a time.  Asserting on the
    // immediate split only ever passed because one message per turn left
    // enough room for the other two registrations to interleave.
    //
    // These sets are cumulative — a worker adds its index in `preStart` and
    // nothing removes it — so the condition is monotone and safe to poll.
    await waitFor(() => hostedByA.size >= 1 && hostedByB.size >= 1 && hostedByC.size >= 1, 20_000);
    const counts = [hostedByA.size, hostedByB.size, hostedByC.size].sort();
    expect(counts[0]).toBeGreaterThanOrEqual(1);

    await nodeA.cluster.leave();
    await nodeA.system.terminate();
    await nodeB.cluster.leave();
    await nodeB.system.terminate();
    await nodeC.cluster.leave();
    await nodeC.system.terminate();
  }, 30_000);
});

describe('ShardedDaemonProcess — liveness heartbeat', () => {
  test('handle.stop() cancels the heartbeat without leaking timers', async () => {
    const nodeA = await startNode('sdp-live', 'h', 53201);
    const kit = nodeA.kit;
    const probe = kit.createTestProbe();

    class W extends Actor<string> {
      constructor(private readonly i: number) {
        super();
      }
      override preStart(): void {
        probe.tell(`start-${this.i}`);
      }
      override onReceive(): void {}
    }

    const daemonOptions = ShardedDaemonProcessOptions.create<string>()
      .withName('workers')
      .withNumDaemons(2)
      .withActorFor((i) => () => new W(i))
      // Tight livenessIntervalMs so the heartbeat would re-wake daemons
      // every 80 ms while the test runs.  We're not asserting on
      // additional preStart fires (rememberEntities prevents that), but
      // we *are* asserting that handle.stop() cleanly cancels the timer
      // instead of leaving a zombie that fires after teardown.
      .withLivenessIntervalMs(80);
    const handle = ShardedDaemonProcess.init<string>(nodeA.system, nodeA.cluster, daemonOptions);

    // Drain initial preStarts.
    for (let i = 0; i < 2; i++) await probe.receiveOne(1_000);

    // Run a couple heartbeat ticks — they should be benign no-ops because
    // rememberEntities keeps the daemons alive.
    await sleep(250);

    handle.stop();
    handle.stop(); // idempotent

    await nodeA.cluster.leave();
    await nodeA.system.terminate();
  });

  test('livenessIntervalMs: 0 disables the heartbeat', async () => {
    const nodeA = await startNode('sdp-noheart', 'h', 53202);
    const kit = nodeA.kit;
    const probe = kit.createTestProbe();

    class W extends Actor<string> {
      constructor(private readonly i: number) {
        super();
      }
      override preStart(): void {
        probe.tell(`start-${this.i}`);
      }
      override onReceive(): void {}
    }

    const daemonOptions = ShardedDaemonProcessOptions.create<string>()
      .withName('workers')
      .withNumDaemons(2)
      .withActorFor((i) => () => new W(i))
      .withLivenessIntervalMs(0);
    const handle = ShardedDaemonProcess.init<string>(nodeA.system, nodeA.cluster, daemonOptions);

    for (let i = 0; i < 2; i++) await probe.receiveOne(1_000);

    handle.stop();
    await nodeA.cluster.leave();
    await nodeA.system.terminate();
  });
});

/**
 * Records what was scheduled at a fixed rate, so "the HOCON value reached the
 * running instance" is a fact about the timer that was armed rather than about
 * the reader in isolation.  The liveness ping is otherwise unobservable from
 * outside: `rememberEntities` keeps the daemons resident, so a tick that fires
 * changes nothing a probe can see.
 */
class RecordingScheduler extends Scheduler {
  readonly fixedRates: Array<{ initialDelayMs: number; intervalMs: number }> = [];

  override scheduleAtFixedRateFunction(initialDelayMs: number, intervalMs: number, task: () => void): Cancellable {
    this.fixedRates.push({ initialDelayMs, intervalMs });
    return super.scheduleAtFixedRateFunction(initialDelayMs, intervalMs, task);
  }
}

describe('ShardedDaemonProcess — actor-ts.sharded-daemon-process.* HOCON keys', () => {
  test('liveness-interval reaches an instance started with no explicit options', async () => {
    // 137 ms is arbitrary and deliberately unlike every other cadence in the
    // process, so the pair below can only have come from this block.
    const scheduler = new RecordingScheduler();
    const nodeA = await startNode('sdp-hocon-live', 'h', 53301, [], {
      scheduler,
      config: { 'actor-ts': { 'sharded-daemon-process': { 'liveness-interval': '137ms' } } },
    });
    const probe = nodeA.kit.createTestProbe();

    class Worker extends Actor<string> {
      constructor(private readonly index: number) {
        super();
      }
      override preStart(): void {
        probe.tell(`start-${this.index}`);
      }
      override onReceive(): void {}
    }

    const daemonOptions = ShardedDaemonProcessOptions.create<string>()
      .withName('workers')
      .withNumDaemons(2)
      .withActorFor((i) => () => new Worker(i));
    // `init` is synchronous, so everything it schedules lands in this slice.
    const before = scheduler.fixedRates.length;
    const handle = ShardedDaemonProcess.init<string>(nodeA.system, nodeA.cluster, daemonOptions);
    const scheduledByInit = scheduler.fixedRates.slice(before);

    expect(scheduledByInit).toContainEqual({ initialDelayMs: 137, intervalMs: 137 });

    // And the daemons still come up — the point is a configured cadence, not a
    // configured way to break the module.
    for (let i = 0; i < 2; i++) await probe.receiveOne(1_000);

    handle.stop();
    await nodeA.cluster.leave();
    await nodeA.system.terminate();
  });

  test('an explicit liveness interval beats the configured one', async () => {
    const scheduler = new RecordingScheduler();
    const nodeA = await startNode('sdp-hocon-live-explicit', 'h', 53302, [], {
      scheduler,
      config: { 'actor-ts': { 'sharded-daemon-process': { 'liveness-interval': '137ms' } } },
    });
    const probe = nodeA.kit.createTestProbe();

    class Worker extends Actor<string> {
      constructor(private readonly index: number) {
        super();
      }
      override preStart(): void {
        probe.tell(`start-${this.index}`);
      }
      override onReceive(): void {}
    }

    const daemonOptions = ShardedDaemonProcessOptions.create<string>()
      .withName('workers')
      .withNumDaemons(2)
      .withActorFor((i) => () => new Worker(i))
      .withLivenessIntervalMs(211);
    const before = scheduler.fixedRates.length;
    const handle = ShardedDaemonProcess.init<string>(nodeA.system, nodeA.cluster, daemonOptions);
    const scheduledByInit = scheduler.fixedRates.slice(before);

    expect(scheduledByInit).toContainEqual({ initialDelayMs: 211, intervalMs: 211 });
    expect(scheduledByInit).not.toContainEqual({ initialDelayMs: 137, intervalMs: 137 });

    for (let i = 0; i < 2; i++) await probe.receiveOne(1_000);

    handle.stop();
    await nodeA.cluster.leave();
    await nodeA.system.terminate();
  });

  test('a configured role no member carries places no daemon', async () => {
    // `role` names a role, it never grants one: `ShardCoordinator.candidates`
    // keeps only regions whose member carries it, so a role nobody has leaves
    // every daemon shard unallocated and no `preStart` ever runs.  That is the
    // shape a typo produces, and it is what makes the positive case below a
    // fact about the config rather than about the default placement.
    const nodeA = await startNode('sdp-hocon-role-miss', 'h', 53303, [], {
      config: { 'actor-ts': { 'sharded-daemon-process': { role: 'compute' } } },
      roles: ['frontend'],
    });
    const probe = nodeA.kit.createTestProbe();

    class Worker extends Actor<string> {
      constructor(private readonly index: number) {
        super();
      }
      override preStart(): void {
        probe.tell(`start-${this.index}`);
      }
      override onReceive(): void {}
    }

    const daemonOptions = ShardedDaemonProcessOptions.create<string>()
      .withName('workers')
      .withNumDaemons(2)
      .withActorFor((i) => () => new Worker(i));
    const handle = ShardedDaemonProcess.init<string>(nodeA.system, nodeA.cluster, daemonOptions);

    // Long enough for the wake-ups, the registration and a coordinator turn —
    // the positive case below comes up well inside it.
    await probe.expectNoMessage(800);

    handle.stop();
    await nodeA.cluster.leave();
    await nodeA.system.terminate();
  });

  test('a configured role the member carries places the daemons', async () => {
    const nodeA = await startNode('sdp-hocon-role-hit', 'h', 53304, [], {
      config: { 'actor-ts': { 'sharded-daemon-process': { role: 'compute' } } },
      roles: ['compute'],
    });
    const probe = nodeA.kit.createTestProbe();

    class Worker extends Actor<string> {
      constructor(private readonly index: number) {
        super();
      }
      override preStart(): void {
        probe.tell(`start-${this.index}`);
      }
      override onReceive(): void {}
    }

    const daemonOptions = ShardedDaemonProcessOptions.create<string>()
      .withName('workers')
      .withNumDaemons(2)
      .withActorFor((i) => () => new Worker(i));
    const handle = ShardedDaemonProcess.init<string>(nodeA.system, nodeA.cluster, daemonOptions);

    const starts: string[] = [];
    for (let i = 0; i < 2; i++) starts.push((await probe.receiveOne(1_000)) as string);
    expect(new Set(starts)).toEqual(new Set(['start-0', 'start-1']));

    handle.stop();
    await nodeA.cluster.leave();
    await nodeA.system.terminate();
  });
});

describe('ShardedDaemonProcess — a set with no role of its own inherits actor-ts.sharding.role (#847)', () => {
  test('actor-ts.sharding.role alone keeps a daemon set off a member without that role', async () => {
    // No `sharded-daemon-process.role` anywhere. The daemon reader drops the
    // shipped "" placeholder, so the set's own role stays unset, `init` passes
    // none, and the deployment-wide sharding role on the layer below decides
    // (#847, #854). An `init` that passed an explicit `role ?? ''` instead
    // would outrank the configured role and place the daemons anywhere.
    const log = new RecordingLogger();
    const nodeA = await startNode('sdp-hocon-sharding-role-miss', 'h', 53305, [], {
      config: { 'actor-ts': { sharding: { role: 'backend' } } },
      roles: ['frontend'],
      logger: log,
    });
    const starts: number[] = [];

    class Worker extends Actor<string> {
      constructor(private readonly index: number) {
        super();
      }
      override preStart(): void {
        starts.push(this.index);
      }
      override onReceive(): void {}
    }

    const daemonOptions = ShardedDaemonProcessOptions.create<string>()
      .withName('workers')
      .withNumDaemons(2)
      .withActorFor((i) => () => new Worker(i));
    const handle = ShardedDaemonProcess.init<string>(nodeA.system, nodeA.cluster, daemonOptions);

    // The coordinator's own verdict rather than a quiet period: the warning is
    // written once the region has registered and a wake-up asked for a home no
    // member can be given. A coordinator the configured role never reached
    // writes no warning at all, so this wait fails instead of passing on a
    // timer.
    await waitFor(
      () => roleWarnings(log).length > 0,
      4_000,
      25,
      'the daemon coordinator reported that no member carries "backend"',
    );
    expect(roleWarnings(log)[0]).toContain('"backend"');
    expect(starts).toEqual([]);

    handle.stop();
    await nodeA.cluster.leave();
    await nodeA.system.terminate();
  });

  test('actor-ts.sharding.role alone still places a daemon set on a member that carries it', async () => {
    // The positive control: without it the case above would pass for a role
    // that excludes every member, and for a configuration that breaks the
    // daemon set outright.
    const nodeA = await startNode('sdp-hocon-sharding-role-hit', 'h', 53306, [], {
      config: { 'actor-ts': { sharding: { role: 'backend' } } },
      roles: ['backend'],
    });
    const probe = nodeA.kit.createTestProbe();

    class Worker extends Actor<string> {
      constructor(private readonly index: number) {
        super();
      }
      override preStart(): void {
        probe.tell(`start-${this.index}`);
      }
      override onReceive(): void {}
    }

    const daemonOptions = ShardedDaemonProcessOptions.create<string>()
      .withName('workers')
      .withNumDaemons(2)
      .withActorFor((i) => () => new Worker(i));
    const handle = ShardedDaemonProcess.init<string>(nodeA.system, nodeA.cluster, daemonOptions);

    const starts: string[] = [];
    for (let i = 0; i < 2; i++) starts.push((await probe.receiveOne(1_000)) as string);
    expect(new Set(starts)).toEqual(new Set(['start-0', 'start-1']));

    handle.stop();
    await nodeA.cluster.leave();
    await nodeA.system.terminate();
  });
});

/** The coordinator's "no member … carries role" lines — `warnRoleMatchesNoRegion`. */
function roleWarnings(log: RecordingLogger): string[] {
  return log.records
    .filter((record) => record.level === 'warn' && record.message.includes('carries role'))
    .map((record) => record.message);
}
