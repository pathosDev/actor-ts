import { describe, expect, spyOn, test } from 'bun:test';
import { ActorOptions } from '../../../src/ActorOptions.js';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions, type ActorSystemOptionsType } from '../../../src/ActorSystemOptions.js';
import { NodeAddress } from '../../../src/cluster/NodeAddress.js';
import { InMemoryTransport } from '../../../src/cluster/Transport.js';
import { CoordinatedShutdownId } from '../../../src/CoordinatedShutdown.js';
import { CoordinatedStartupId } from '../../../src/CoordinatedStartup.js';
import { LocalActorRef } from '../../../src/internal/LocalActorRef.js';
import { LogLevel, NoopLogger } from '../../../src/Logger.js';
import { ParallelismExtensionId } from '../../../src/parallelism/ParallelismExtension.js';
import { ParallelismOptions, type ParallelismOptionsBuilder } from '../../../src/parallelism/ParallelismOptions.js';
import { PendingRemoteActorRef } from '../../../src/parallelism/PendingRemoteActorRef.js';
import { InMemoryJournal } from '../../../src/persistence/journals/InMemoryJournal.js';
import { PersistenceExtensionId } from '../../../src/persistence/PersistenceExtension.js';
import { stoppingStrategy } from '../../../src/Supervision.js';
import { DeadLetter } from '../../../src/SystemMessages.js';
import { TestProbe } from '../../../src/testkit/TestProbe.js';
import { OptionsError } from '../../../src/util/OptionsValidator.js';
import { runWorkerMeshNode, type ModuleImporter, type WorkerMeshInitData } from '../../../src/worker/WorkerMeshBootstrap.js';
import { WorkerMesh } from '../../../src/worker/WorkerMesh.js';
import type { WorkerNodeContext } from '../../../src/worker/WorkerNode.js';
import { awaitCondition } from '../../util/AwaitCondition.js';
import { FakeWorkerBackend, hostMeshNode } from '../worker/__fixtures__/InMemoryWorkerThread.js';
import { Counter, Lifecycle, Where, setups, stopped } from './__fixtures__/actors.js';
import { Stranger } from './__fixtures__/unexported.js';

/**
 * Transparent placement (#1563) on the in-process rig: every "worker" is a
 * `FakeWorker` hosting a real cluster node through `hostMeshNode`, so the
 * production bootstrap, the spawn protocol, the pending refs and the remote
 * refs all run — on this thread, with no OS thread anywhere.  The thread
 * itself is `tests/multi-node/Parallelism.test.ts`'s business.
 *
 * The actor module is a real file, because the main thread learns each
 * class's export name through a real `import()`; the fake workers import the
 * same file, so the module instance is shared and its arrays are readable.
 */

const ACTORS = new URL('./__fixtures__/actors.ts', import.meta.url);
const SWALLOWING = new URL('./__fixtures__/swallowing.ts', import.meta.url);
const MISSING = new URL('./__fixtures__/does-not-exist.ts', import.meta.url);

type Rig = {
  readonly system: ActorSystem;
  readonly backend: FakeWorkerBackend;
  /** The systems the fake workers host, as they come up. */
  readonly hosted: Array<Promise<{ readonly system: ActorSystem }>>;
};

type RigOptions = {
  readonly configure?: (options: ParallelismOptionsBuilder) => ParallelismOptionsBuilder;
  readonly importer?: ModuleImporter;
  readonly config?: Record<string, unknown>;
  readonly name?: string;
  /** Leave `workers` to the config file instead of the builder. */
  readonly workersFromConfig?: boolean;
  /** Persistence wired on the main thread only — the workers inherit its config, never its code. */
  readonly persistence?: NonNullable<ActorSystemOptionsType['persistence']>;
  /** A worker's `terminate()` stops it the way a thread stops — see `hostMeshNode`'s `hardStop`. */
  readonly hardStop?: boolean;
};

const realImport: ModuleImporter = (href) => import(href) as Promise<Record<string, unknown>>;

function rig(options: RigOptions = {}): Rig {
  const importer = options.importer ?? realImport;
  const hosted: Array<Promise<{ readonly system: ActorSystem }>> = [];
  const hostOptions = { hardStop: options.hardStop ?? false };
  const backend = new FakeWorkerBackend({
    onSpawn: (worker) => {
      hosted.push(hostMeshNode(worker, importer, hostOptions).node);
    },
  });
  const base = ParallelismOptions.create().withModule(ACTORS).withBackend(backend);
  const parallelism = (options.configure ?? ((o) => o))(options.workersFromConfig ? base : base.withWorkers(2));
  const systemOptions = ActorSystemOptions.create()
    .withLogger(new NoopLogger())
    .withLogLevel(LogLevel.Off)
    .withConfig({ 'actor-ts': { cluster: { 'gossip-interval': '25ms' }, ...(options.config ?? {}) } })
    .withParallelism(parallelism);
  if (options.persistence !== undefined) systemOptions.withPersistence(options.persistence);
  const system = ActorSystem.create(options.name ?? 'para', systemOptions);
  return { system, backend, hosted };
}

const whereIs = (ref: { ask<T>(m: { kind: 'where' }): Promise<T> }): Promise<string> => ref.ask<string>({ kind: 'where' });

describe('ParallelismExtension — actors on workers from config alone (#1563)', () => {
  test('spawn() returns a pending ref with the local path, and the actor answers from a worker', async () => {
    const r = rig();
    try {
      const ref = r.system.spawn(Where, 'where');
      expect(ref).toBeInstanceOf(PendingRemoteActorRef);
      expect(ref.path.toString()).toBe('actor-ts://para/user/where');
      expect(ref.toString()).toBe('actor-ts://para/user/where');
      expect((ref as PendingRemoteActorRef).isResolved).toBe(false);

      const address = await whereIs(ref);
      expect(address.startsWith('para@worker:')).toBe(true);
      expect((ref as PendingRemoteActorRef).isResolved).toBe(true);
      expect(ref.toString()).toContain(address);
      expect(ref.toString()).toContain('/user/where');
      // Not in this thread's tree: the actor lives on the worker.
      expect(r.system._inspectTree().some((cell) => cell.path === ref.path.toString())).toBe(false);
      const extension = r.system.extension(ParallelismExtensionId);
      expect(extension.enabled).toBe(true);
      expect([...extension.exportedActors].sort()).toEqual(['Counter', 'Echo', 'Lifecycle', 'Registered', 'Where']);
      expect(setups.filter((s) => s.startsWith('para@')).length).toBeGreaterThanOrEqual(2);
    } finally {
      await r.system.terminate();
    }
  }, 20_000);

  test('workers from HOCON alone: the mesh comes up, and the workers — built from that same config — start no mesh of their own', async () => {
    const r = rig({ workersFromConfig: true, config: { parallelism: { workers: 2 } } });
    try {
      expect((await whereIs(r.system.spawn(Where, 'where'))).startsWith('para@worker:')).toBe(true);
      expect(r.hosted).toHaveLength(2);
      for (const node of r.hosted) {
        const worker = await node;
        expect(worker.system.config.getInt('actor-ts.parallelism.workers')).toBe(2);
        expect(worker.system.extension(ParallelismExtensionId).enabled).toBe(false);
      }
    } finally {
      await r.system.terminate();
    }
  }, 20_000);

  test('a persistence selection made in HOCON alone reaches every worker, and no worker opens a store at startup', async () => {
    // The main thread wires the plug-in in code and selects it in the file.
    // A worker inherits the file and none of the code, so a warm-up there
    // would find the selection and no factory for it, and fail its startup.
    const meshJournalId = 'test.journal.mesh';
    const r = rig({
      config: { persistence: { journal: { plugin: meshJournalId } } },
      persistence: {
        plugins: [(persistence) => persistence.registerJournal(meshJournalId, () => new InMemoryJournal())],
      },
    });
    try {
      await r.system.whenReady();
      await r.system.extension(ParallelismExtensionId).whenReady();
      expect(r.hosted).toHaveLength(2);
      for (const node of r.hosted) {
        const worker = await node;
        expect(worker.system.config.getString('actor-ts.persistence.journal.plugin')).toBe(meshJournalId);
        await worker.system.whenReady();
        expect(worker.system.extension(CoordinatedStartupId).hasTasks).toBe(false);
      }
    } finally {
      await r.system.terminate();
    }
  }, 20_000);

  test("auto-start = on in the main thread's configuration reaches every worker, and the bootstrap's explicit off still wins there", async () => {
    // The file says "open the stores at boot" and every worker inherits the
    // file.  Read as the worker's own setting, that line would open a store
    // whose factory only the main thread's code registers, and fail the
    // worker's startup; the opt-out is code, and code outranks the file.
    const meshJournalId = 'test.journal.mesh';
    const r = rig({
      config: { persistence: { 'auto-start': 'on', journal: { plugin: meshJournalId } } },
      persistence: {
        plugins: [(persistence) => persistence.registerJournal(meshJournalId, () => new InMemoryJournal())],
      },
    });
    try {
      await r.system.whenReady();
      expect(r.system.extension(PersistenceExtensionId).behavior.autoStart).toBe(true);
      await r.system.extension(ParallelismExtensionId).whenReady();
      expect(r.hosted).toHaveLength(2);
      for (const node of r.hosted) {
        const worker = await node;
        expect(worker.system.config.getBoolean('actor-ts.persistence.auto-start')).toBe(true);
        await worker.system.whenReady();
        expect(worker.system.extension(PersistenceExtensionId).behavior.autoStart).toBe(false);
        expect(worker.system.extension(CoordinatedStartupId).hasTasks).toBe(false);
      }
    } finally {
      await r.system.terminate();
    }
  }, 20_000);

  test('messages sent before the mesh is up are delivered in order, after the spawn', async () => {
    const r = rig();
    try {
      const counter = r.system.spawn(Counter, 'counter');
      const values = Array.from({ length: 50 }, (_, i) => i + 1);
      for (const value of values) counter.tell({ kind: 'add', value });
      const totals = await counter.ask<{ total: number; order: number[] }>({ kind: 'total' });
      expect(totals.total).toBe(1275);
      expect(totals.order).toEqual(values);
    } finally {
      await r.system.terminate();
    }
  }, 20_000);

  test('spawnAnonymous is placed too, under a name the main thread generated', async () => {
    const r = rig();
    try {
      const ref = r.system.spawnAnonymous(Where);
      expect(ref).toBeInstanceOf(PendingRemoteActorRef);
      expect(ref.path.name.startsWith('$')).toBe(true);
      expect(ref.path.parent!.toString()).toBe('actor-ts://para/user');
      expect((await whereIs(ref)).startsWith('para@worker:')).toBe(true);
    } finally {
      await r.system.terminate();
    }
  }, 20_000);

  test('a narrower offload leaves unmatched names at home, as local refs in the local tree', async () => {
    const r = rig({ configure: (o) => o.withOffload(['/user/remote-*']) });
    try {
      const home = r.system.spawn(Where, 'home');
      const away = r.system.spawn(Where, 'remote-1');
      const anonymous = r.system.spawnAnonymous(Where);
      expect(home).toBeInstanceOf(LocalActorRef);
      expect(anonymous).toBeInstanceOf(LocalActorRef);
      expect(away).toBeInstanceOf(PendingRemoteActorRef);
      await r.system.extension(ParallelismExtensionId).whenReady();
      expect(await whereIs(home)).toBe('para@main:1');
      expect((await whereIs(away)).startsWith('para@worker:')).toBe(true);
      expect(r.system._inspectTree().some((cell) => cell.path === home.path.toString())).toBe(true);
    } finally {
      await r.system.terminate();
    }
  }, 20_000);

  test('the factory form is refused with the two ways out named', async () => {
    const r = rig();
    try {
      expect(() => r.system.spawn(() => new Where(), 'w')).toThrow(/factory.*cannot cross a thread/);
      expect(() => r.system.spawn(() => new Where(), 'w')).toThrow(/actor-ts\.parallelism\.offload/);
      // A bad name fails here, on the caller's stack, not on the worker.
      expect(() => r.system.spawn(Where, '$reserved')).toThrow(/reserved for framework-generated/);
    } finally {
      await r.system.terminate();
    }
  }, 20_000);

  test('a class the module does not export: refused on the stack once the modules are loaded, dead-lettered before', async () => {
    const r = rig({ configure: (o) => o.withOffload(['/user/remote-*']) });
    try {
      const probe = new TestProbe(r.system);
      r.system.eventStream.subscribe(probe, DeadLetter);
      const early = r.system.spawn(Stranger, 'remote-early');
      early.tell(undefined as never);
      const letter = (await probe.receiveOne(10_000)) as DeadLetter;
      expect(letter.recipient.path.toString()).toBe(early.path.toString());

      await r.system.extension(ParallelismExtensionId).whenReady();
      let caught: unknown;
      try {
        r.system.spawn(Stranger, 'remote-late');
      } catch (error) {
        caught = error;
      }
      const message = (caught as Error).message;
      expect(message).toContain('Stranger');
      expect(message).toContain('actors.ts');
      expect(message).toContain('actor-ts.parallelism.offload');
    } finally {
      await r.system.terminate();
    }
  }, 20_000);

  test('ActorOptions cross the thread as data, and are refused when they carry code', async () => {
    const r = rig();
    try {
      const withData = r.system.spawn(Counter, 'bounded', ActorOptions.create().withMailboxCapacity(64));
      withData.tell({ kind: 'add', value: 1 });
      expect((await withData.ask<{ total: number }>({ kind: 'total' })).total).toBe(1);
      const withCode = ActorOptions.create<never>().withSupervisorStrategy(stoppingStrategy);
      expect(() => r.system.spawn(Lifecycle, 'supervised', withCode)).toThrow(/cannot cross a thread/);
      expect(() => r.system.spawn(Lifecycle, 'supervised', withCode)).toThrow(/supervisorStrategy/);
    } finally {
      await r.system.terminate();
    }
  }, 20_000);

  test('round-robin alternates over the workers; consistent-hash spreads by name and repeats for a name', async () => {
    const r = rig({ configure: (o) => o.withPlacement('round-robin') });
    try {
      const homes: string[] = [];
      for (let i = 0; i < 4; i++) homes.push(await whereIs(r.system.spawn(Where, `rr-${i}`)));
      expect(homes[0]).not.toBe(homes[1]);
      expect(homes[0]).toBe(homes[2]);
      expect(homes[1]).toBe(homes[3]);
    } finally {
      await r.system.terminate();
    }
    const hashed = rig({ name: 'hashed' });
    const twin = rig({ name: 'hashed' });
    try {
      const names = Array.from({ length: 10 }, (_, i) => `actor-${i}`);
      const first = await Promise.all(names.map((name) => whereIs(hashed.system.spawn(Where, name))));
      const second = await Promise.all(names.map((name) => whereIs(twin.system.spawn(Where, name))));
      expect(first).toEqual(second);
      expect(new Set(first).size).toBe(2);
    } finally {
      await hashed.system.terminate();
      await twin.system.terminate();
    }
  }, 30_000);

  test('the spawn deadline fails the ref, and what it held goes to dead letters', async () => {
    const r = rig({
      configure: (o) => o.withModule(SWALLOWING).withOffload(['/user/remote-*']).withSpawnTimeoutMs(200),
    });
    try {
      const probe = new TestProbe(r.system);
      r.system.eventStream.subscribe(probe, DeadLetter);
      const ref = r.system.spawn(Where, 'remote-silent');
      ref.tell({ kind: 'where', replyTo: probe });
      const letter = (await probe.receiveOne(10_000)) as DeadLetter;
      expect(letter.recipient.path.toString()).toBe(ref.path.toString());
      expect((ref as PendingRemoteActorRef).isResolved).toBe(false);
    } finally {
      await r.system.terminate();
    }
  }, 20_000);

  test('the buffer is bounded across every pending spawn: past the cap, messages are dead letters', async () => {
    const r = rig({ configure: (o) => o.withOffload(['/user/remote-*']).withBufferSize(2) });
    try {
      const probe = new TestProbe(r.system);
      r.system.eventStream.subscribe(probe, DeadLetter);
      const counter = r.system.spawn(Counter, 'remote-counter');
      for (const value of [1, 2, 3]) counter.tell({ kind: 'add', value });
      const letter = (await probe.receiveOne(10_000)) as DeadLetter;
      expect(letter.message).toEqual({ kind: 'add', value: 3 });
      // The ask would be the fourth message into a full buffer; once the
      // worker has acknowledged, the two that fit have been delivered.
      await awaitCondition(() => (counter as PendingRemoteActorRef).isResolved, {
        timeoutMs: 12_000,
        label: 'spawn acknowledged',
      });
      expect((await counter.ask<{ total: number }>({ kind: 'total' })).total).toBe(3);
    } finally {
      await r.system.terminate();
    }
  }, 20_000);

  test('leader = "worker" puts the coordinator on a worker, under the compute hostname', async () => {
    const r = rig({ configure: (o) => o.withLeader('worker').withWorkers(1) });
    try {
      const extension = r.system.extension(ParallelismExtensionId);
      await extension.whenReady();
      const mesh = extension.workerMesh!;
      expect(mesh.cluster.isLeader()).toBe(false);
      expect(
        mesh.cluster
          .leader()
          .map((m) => m.address.toString())
          .getOrElse('none'),
      ).toBe('para@compute:2');
      expect((await whereIs(r.system.spawn(Where, 'w'))).startsWith('para@compute:')).toBe(true);
    } finally {
      await r.system.terminate();
    }
  }, 20_000);

  test('hostnames an operator set are kept, and refused when they contradict the leader', () => {
    const contradiction = rig.bind(null, {
      configure: (o) => o.withLeader('worker'),
      config: { 'worker-mesh': { 'worker-hostname': 'zeta' } },
    });
    expect(contradiction).toThrow(OptionsError);
    expect(contradiction).toThrow(/sorts before 'zeta'/);
    const agreement = rig({
      configure: (o) => o.withLeader('worker').withWorkers(1),
      config: { 'worker-mesh': { 'worker-hostname': 'alpha' } },
    });
    return agreement.system
      .extension(ParallelismExtensionId)
      .whenReady()
      .then(() => {
        const leader = agreement.system.extension(ParallelismExtensionId).workerMesh!.cluster.leader();
        expect(leader.map((m) => m.address.toString()).getOrElse('none')).toBe('para@alpha:2');
      })
      .finally(() => agreement.system.terminate());
  }, 20_000);

  test('terminate() takes the workers’ systems down first, so an offloaded actor gets its postStop', async () => {
    const r = rig();
    const before = stopped.length;
    try {
      const ref = r.system.spawn(Lifecycle, 'lifecycle');
      await r.system.extension(ParallelismExtensionId).whenReady();
      await awaitCondition(() => (ref as PendingRemoteActorRef).isResolved, { timeoutMs: 12_000, label: 'spawn acknowledged' });
    } finally {
      await r.system.terminate();
    }
    expect(stopped.slice(before)).toContain('actor-ts://para/user/lifecycle');
    expect(r.backend.spawned.every((worker) => worker.terminated)).toBe(true);
  }, 20_000);

  /**
   * #1754 — the pipeline used to stop the threads in `cluster-leave`, through
   * `worker-mesh-terminate`, long before the termination prelude that gives
   * each worker system its orderly `terminate()`.  The rig's default worker
   * runs its hosted system's `terminate()` on a hard stop too, so it could not
   * tell; `hardStop` makes a stop lose `postStop`, as a real thread's does.
   */
  const pipelineCases: Array<[string, (system: ActorSystem) => Promise<unknown>]> = [
    ['CoordinatedShutdown.run()', (system) => system.extension(CoordinatedShutdownId).run()],
    ['terminate({ runCoordinatedShutdown: true })', (system) => system.terminate({ runCoordinatedShutdown: true })],
    // The control: the bare teardown never reached `cluster-leave`, so it was
    // right before the fix — and it proves the hard-stopping rig is not what
    // loses `postStop` in the two cases above.
    ['a bare terminate()', (system) => system.terminate()],
  ];
  for (const [route, shutDown] of pipelineCases) {
    test(`${route} on a hard-stopping backend still gives an offloaded actor its postStop (#1754)`, async () => {
      const r = rig({ hardStop: true, name: 'para-hard' });
      const before = stopped.length;
      try {
        const ref = r.system.spawn(Lifecycle, 'lifecycle');
        await r.system.extension(ParallelismExtensionId).whenReady();
        await awaitCondition(() => (ref as PendingRemoteActorRef).isResolved, { timeoutMs: 12_000, label: 'spawn acknowledged' });

        await shutDown(r.system);

        expect(stopped.slice(before)).toContain('actor-ts://para-hard/user/lifecycle');
        expect(r.backend.spawned.every((worker) => worker.terminated)).toBe(true);
      } finally {
        await r.system.terminate();
        for (const hosted of r.hosted) {
          const node = await hosted.catch(() => null);
          if (node !== null) await node.system.terminate();
        }
      }
    }, 20_000);
  }

  /**
   * The orderly shutdown is run once and shared between its two doors.  That
   * only shows once a phase budget abandons the pipeline task: the prelude in
   * the last phase then calls it a second time while the first run is still
   * waiting on its acknowledgments.  Joining that run, the teardown waits for
   * its end — the hand-off to `mesh.terminate()` — and `run()` resolves after
   * it, on a system not yet terminated when it happens.  A second, fresh run
   * finds the mesh already taken and returns at once, so the teardown races
   * ahead and the first run's hand-off lands after `run()` has resolved.
   *
   * The acknowledgments are withheld so the first run is still in flight by
   * then whatever the machine's speed; its own budget is the drain timeout
   * plus a second, so the drain is shortened to keep the case quick.
   */
  test('a pipeline task its phase budget abandons is joined by the prelude, not started a second time (#1754)', async () => {
    const r = rig({
      hardStop: true,
      name: 'para-abandoned',
      config: {
        system: { 'shutdown-drain-timeout': '100ms' },
        'coordinated-shutdown': { phases: { 'before-cluster-shutdown': { timeout: '20ms' } } },
      },
    });
    const handOffs: boolean[] = [];
    const realTerminate = WorkerMesh.prototype.terminate;
    const terminateSpy = spyOn(WorkerMesh.prototype, 'terminate').mockImplementation(function (this: WorkerMesh) {
      handOffs.push(r.system.isTerminated);
      return realTerminate.call(this);
    });
    try {
      const ref = r.system.spawn(Lifecycle, 'lifecycle');
      const extension = r.system.extension(ParallelismExtensionId);
      await extension.whenReady();
      await awaitCondition(() => (ref as PendingRemoteActorRef).isResolved, { timeoutMs: 12_000, label: 'spawn acknowledged' });
      // No worker's acknowledgment lands, so the first run waits out its budget.
      (extension as unknown as { onWorkerTerminated: () => void }).onWorkerTerminated = () => {};

      await r.system.extension(CoordinatedShutdownId).run();

      expect(handOffs).toEqual([false]);
    } finally {
      terminateSpy.mockRestore();
      await r.system.terminate();
      for (const hosted of r.hosted) {
        const node = await hosted.catch(() => null);
        if (node !== null) await node.system.terminate();
      }
    }
  }, 20_000);

  /**
   * #1826 — once a phase budget abandons the orderly shutdown, the pipeline
   * moves on to `cluster-leave`, whose `worker-mesh-terminate` used to find
   * the mesh still open and stop the threads while the abandoned run was still
   * waiting for their acknowledgments.  It now waits for that run first, up to
   * its own phase budget, so no thread is stopped before the run hands off.
   *
   * The acknowledgments are withheld, so the run waits out its own bound (the
   * drain timeout plus a second) — well past the abandoning 20 ms and well
   * inside `cluster-leave`'s default budget.
   */
  test('worker-mesh-terminate waits for an abandoned orderly shutdown before it stops the threads (#1826)', async () => {
    const r = rig({
      hardStop: true,
      name: 'para-mesh-waits',
      config: {
        system: { 'shutdown-drain-timeout': '100ms' },
        'coordinated-shutdown': { phases: { 'before-cluster-shutdown': { timeout: '20ms' } } },
      },
    });
    const threadsStoppedAtHandOff: boolean[] = [];
    const realTerminate = WorkerMesh.prototype.terminate;
    const terminateSpy = spyOn(WorkerMesh.prototype, 'terminate').mockImplementation(function (this: WorkerMesh) {
      threadsStoppedAtHandOff.push(r.backend.spawned.some((worker) => worker.terminated));
      return realTerminate.call(this);
    });
    try {
      const ref = r.system.spawn(Lifecycle, 'lifecycle');
      const extension = r.system.extension(ParallelismExtensionId);
      await extension.whenReady();
      await awaitCondition(() => (ref as PendingRemoteActorRef).isResolved, { timeoutMs: 12_000, label: 'spawn acknowledged' });
      (extension as unknown as { onWorkerTerminated: () => void }).onWorkerTerminated = () => {};

      await r.system.extension(CoordinatedShutdownId).run();

      expect(threadsStoppedAtHandOff).toEqual([false]);
      expect(r.backend.spawned.every((worker) => worker.terminated)).toBe(true);
    } finally {
      terminateSpy.mockRestore();
      await r.system.terminate();
      for (const hosted of r.hosted) {
        const node = await hosted.catch(() => null);
        if (node !== null) await node.system.terminate();
      }
    }
  }, 20_000);

  /**
   * The other half of #1826: a hand-off that fails is its owner's to report,
   * and the threads still have to go.  The run's last step — the mesh's own
   * `terminate()` — is made to reject without stopping anything, so the only
   * thing left to stop the threads is `worker-mesh-terminate`, which must not
   * let the failure it waited on escape before it does.
   */
  test('worker-mesh-terminate still stops every thread when the run it waited on rejects (#1826)', async () => {
    const r = rig({
      hardStop: true,
      name: 'para-mesh-rejects',
      config: {
        system: { 'shutdown-drain-timeout': '100ms' },
        'coordinated-shutdown': { phases: { 'before-cluster-shutdown': { timeout: '20ms' } } },
      },
    });
    const terminateSpy = spyOn(WorkerMesh.prototype, 'terminate').mockImplementation(() =>
      Promise.reject(new Error('hand-off failed')),
    );
    try {
      const ref = r.system.spawn(Lifecycle, 'lifecycle');
      const extension = r.system.extension(ParallelismExtensionId);
      await extension.whenReady();
      await awaitCondition(() => (ref as PendingRemoteActorRef).isResolved, { timeoutMs: 12_000, label: 'spawn acknowledged' });
      (extension as unknown as { onWorkerTerminated: () => void }).onWorkerTerminated = () => {};

      await r.system.extension(CoordinatedShutdownId).run();

      expect(terminateSpy).toHaveBeenCalledTimes(1);
      expect(r.backend.spawned.every((worker) => worker.terminated)).toBe(true);
    } finally {
      terminateSpy.mockRestore();
      // The prelude joins the same rejected run; its failure is the point here.
      await r.system.terminate().catch(() => {});
      for (const hosted of r.hosted) {
        const node = await hosted.catch(() => null);
        if (node !== null) await node.system.terminate();
      }
    }
  }, 20_000);

  test('terminate() before the mesh is up still tears the workers down and fails what was waiting', async () => {
    const r = rig();
    const ref = r.system.spawn(Where, 'never');
    await r.system.terminate();
    expect(r.backend.spawned.every((worker) => worker.terminated)).toBe(true);
    expect((ref as PendingRemoteActorRef).isResolved).toBe(false);
  }, 20_000);

  test('a mesh that fails to start fails every offloaded spawn from then on, naming the cause', async () => {
    const r = rig({ configure: (o) => o.withModule(MISSING) });
    try {
      const extension = r.system.extension(ParallelismExtensionId);
      await expect(extension.whenReady()).rejects.toThrow();
      expect(() => r.system.spawn(Where, 'w')).toThrow(/failed to start/);
    } finally {
      await r.system.terminate();
    }
  }, 20_000);
});

describe('the mesh bootstrap keeps its system out of the persistence warm-up (#1473)', () => {
  test('a worker built from a config that selects a plug-in nothing registers there is ready, with no warm-up task', async () => {
    // What the mesh case above shows through the main thread's readiness, at
    // the one system it is about: without the bootstrap's explicit opt-out,
    // this system's startup fails with "Unknown journal plugin".
    const address = new NodeAddress('warm-up-worker', '127.0.0.1', 2552);
    const init: WorkerMeshInitData = {
      kind: 'worker-mesh-init',
      config: { 'actor-ts': { persistence: { journal: { plugin: 'test.journal.mesh' } } } },
      secretPaths: [],
      seeds: [],
      roles: [],
      modules: [],
    };
    const context = {
      self: address,
      systemName: 'warm-up-worker',
      transport: new InMemoryTransport(address),
      initData: init,
      ready: () => {},
    } as unknown as WorkerNodeContext<WorkerMeshInitData>;
    const { system } = await runWorkerMeshNode(context, async () => ({}));
    try {
      await system.whenReady();
      expect(system.extension(CoordinatedStartupId).hasTasks).toBe(false);
      expect(system.extension(PersistenceExtensionId).behavior.autoStart).toBe(false);
    } finally {
      await system.terminate();
    }
  }, 20_000);

  test('auto-start = on in the configuration the worker inherits does not undo the opt-out', async () => {
    // HOCON alone, as a worker receives it: the main thread's file, the
    // boot-time open switched on in it.  The bootstrap's opt-out is code, so
    // it outranks that line.
    const address = new NodeAddress('warm-up-worker-on', '127.0.0.1', 2552);
    const init: WorkerMeshInitData = {
      kind: 'worker-mesh-init',
      config: { 'actor-ts': { persistence: { 'auto-start': 'on', journal: { plugin: 'test.journal.mesh' } } } },
      secretPaths: [],
      seeds: [],
      roles: [],
      modules: [],
    };
    const context = {
      self: address,
      systemName: 'warm-up-worker-on',
      transport: new InMemoryTransport(address),
      initData: init,
      ready: () => {},
    } as unknown as WorkerNodeContext<WorkerMeshInitData>;
    const { system } = await runWorkerMeshNode(context, async () => ({}));
    try {
      await system.whenReady();
      expect(system.config.getBoolean('actor-ts.persistence.auto-start')).toBe(true);
      expect(system.extension(PersistenceExtensionId).behavior.autoStart).toBe(false);
      expect(system.extension(CoordinatedStartupId).hasTasks).toBe(false);
    } finally {
      await system.terminate();
    }
  }, 20_000);
});
