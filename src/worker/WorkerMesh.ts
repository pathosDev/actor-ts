import type { ActorRef } from '../ActorRef.js';
import type { ActorSystem } from '../ActorSystem.js';
import { Cluster } from '../cluster/Cluster.js';
import { ClusterOptions } from '../cluster/ClusterOptions.js';
import { NodeAddress } from '../cluster/NodeAddress.js';
import { RemoteActorRef } from '../cluster/RemoteActorRef.js';
import { MessageChannelTransport, type PortLike } from '../cluster/transports/MessageChannelTransport.js';
import { CoordinatedShutdownId, Phases } from '../CoordinatedShutdown.js';
import { leafVariables, secretLayerPaths } from '../diagnostics/ConfigDump.js';
import { availableParallelism } from '../runtime/Parallelism.js';
import { OptionsError } from '../util/OptionsValidator.js';
import { MetricsRelay } from './MetricsRelay.js';
import { WorkerBroker } from './WorkerBroker.js';
import { WorkerCluster } from './WorkerCluster.js';
import { WorkerClusterOptions } from './WorkerClusterOptions.js';
import { DEFAULT_WORKER_READY_TIMEOUT_MS } from './WorkerClusterOptions.js';
import type { WorkerMeshInitData } from './worker-mesh-bootstrap.js';
import type { WorkerMeshReadyData } from './WorkerMeshBootstrap.js';
import {
  DEFAULT_MESH_BASE_PORT,
  DEFAULT_MESH_MAIN_HOSTNAME,
  DEFAULT_MESH_MAIN_PORT,
  DEFAULT_MESH_MAIN_ROLES,
  DEFAULT_MESH_METRICS_RELAY_INTERVAL_MS,
  DEFAULT_MESH_WORKER_COUNT,
  DEFAULT_MESH_WORKER_HOSTNAME,
  DEFAULT_MESH_WORKER_ROLES,
  WorkerMeshOptionsValidator,
  withWorkerMeshConfigDefaults,
} from './WorkerMeshOptions.js';
import type { WorkerMeshOptions, WorkerMeshOptionsType } from './WorkerMeshOptions.js';

const MESH_SHUTDOWN_TASK_NAME = 'worker-mesh-terminate';

/** One worker of the mesh: its slot, where it is, and which actor classes it can spawn by name. */
export type WorkerMeshWorker = {
  /** The slot index — `WorkerHandle.id`, and the `N` of the thread's `worker-N` name and metrics label. */
  readonly id: number;
  readonly address: NodeAddress;
  readonly actors: ReadonlyArray<string>;
};

/**
 * The main thread as a member of its own worker mesh (#1562).
 *
 * `WorkerCluster` spawns N threads that each host an `ActorSystem` + `Cluster`
 * and routes their traffic through the main-thread `WorkerBroker` — and
 * leaves the main thread a relay and nothing more: it never joins, so it
 * cannot address a worker actor, `ask` has nowhere to deliver a reply, and
 * the shard coordinator lands on the lowest-addressed *worker*.  This joins
 * it.  One `MessageChannel`: one end registered with the broker under the main
 * thread's own address, the other end a `MessageChannelTransport` the main
 * system's `Cluster` runs on — so from the workers' point of view the main
 * thread is just another node, and from the main thread's a worker actor is
 * reachable through an ordinary `ActorRef`.
 *
 * Every worker runs the framework's own bootstrap rather than a script the
 * application writes: it joins the main thread, builds its system from the
 * main system's **effective** config, imports the actor module(s) the
 * options name, runs their optional `setup`, and reports which actor classes
 * it exports.  `refFor` is the entire placement API this layer offers; what
 * places actors *automatically* from config is the parallelism extension
 * built on top (#1563).
 */
export class WorkerMesh {
  readonly cluster: Cluster;
  readonly selfAddress: NodeAddress;
  readonly broker: WorkerBroker;
  private readonly workerCluster: WorkerCluster;
  private readonly system: ActorSystem;
  /**
   * Pulls the workers' metrics registries into the main thread's `/metrics`
   * (#1570).  `null` when the interval is `0` — the exposition is then the
   * main thread's alone, byte for byte as before the relay existed.
   */
  private readonly metricsRelay: MetricsRelay | null;
  private closed = false;
  /**
   * An orderly shutdown an owner has started on this mesh and not finished —
   * see {@link _awaitOrderlyShutdown}.  `null` while nobody has.
   */
  private orderlyShutdown: Promise<void> | null = null;

  private constructor(
    system: ActorSystem,
    cluster: Cluster,
    broker: WorkerBroker,
    workerCluster: WorkerCluster,
    metricsRelayIntervalMs: number,
  ) {
    this.system = system;
    this.cluster = cluster;
    this.selfAddress = cluster.selfAddress;
    this.broker = broker;
    this.workerCluster = workerCluster;
    this.metricsRelay =
      metricsRelayIntervalMs > 0
        ? new MetricsRelay({ system, cluster, workers: () => this.workers, intervalMs: metricsRelayIntervalMs })
        : null;
  }

  /**
   * Join `system` to a fresh mesh and spawn its workers.  Resolves once every
   * worker has handshaken **and** every member — the main thread included —
   * is `up`, so a returned mesh is one whose refs deliver.
   */
  static async start(system: ActorSystem, options: WorkerMeshOptions): Promise<WorkerMesh> {
    const resolved = withWorkerMeshConfigDefaults(options as WorkerMeshOptionsType, system.config);
    new WorkerMeshOptionsValidator().validate(resolved);
    if (system.cluster.isSome()) {
      throw new OptionsError(
        `WorkerMeshOptions: system '${system.name}' has already joined a cluster — a system is a member `
          + 'of one cluster, so start the mesh before joining anything else, or run the mesh as that cluster',
        'WorkerMeshOptions',
        'system',
        system.name,
      );
    }

    const workers = await resolveMeshWorkerCount(resolved.workers ?? DEFAULT_MESH_WORKER_COUNT);
    const mainAddress = new NodeAddress(
      system.name,
      resolved.mainHostname ?? DEFAULT_MESH_MAIN_HOSTNAME,
      resolved.mainPort ?? DEFAULT_MESH_MAIN_PORT,
    );
    const readyTimeoutMs = resolved.readyTimeoutMs ?? DEFAULT_WORKER_READY_TIMEOUT_MS;

    // The main thread's own port goes on the broker *before* any worker
    // exists, which is why the broker is built here and handed in rather than
    // left to `WorkerCluster`: a worker's first gossip to its seed has to find
    // the seed registered.  Built with `system.log`, as the worker cluster
    // below is, so a dropped frame and a worker exit reach the same sinks as
    // everything else this system logs (#1276).
    const broker = new WorkerBroker(system.log);
    const channel = new MessageChannel();
    broker.register(mainAddress, channel.port1 as unknown as PortLike);
    // …and so is the main thread's own transport (#1515).  The broker reports
    // what it refuses to route; this reports what it refuses to deliver, which
    // is the other half of the same channel and was the last silent edge on
    // this path.  Without it a worker running a skewed version has its frames
    // dropped here with nothing in the main system's log to say so.
    const transport = new MessageChannelTransport(mainAddress, channel.port2 as unknown as PortLike, system.log);
    const clusterOptions = ClusterOptions.create()
      .withHost(mainAddress.host)
      .withPort(mainAddress.port)
      .withRoles([...(resolved.mainRoles ?? DEFAULT_MESH_MAIN_ROLES)])
      .withTransport(transport);
    const cluster = await Cluster.join(system, clusterOptions);

    const modules = (Array.isArray(resolved.module) ? resolved.module : [resolved.module]) as ReadonlyArray<URL | string>;
    const layers = system.config._sources();
    const initData: WorkerMeshInitData = {
      kind: 'worker-mesh-init',
      // The effective config, not the file: builder-set values on this side
      // never reach a file, and a worker that re-read `application.conf`
      // would run with different timings than the node that spawned it.
      config: system.config.toJSON(),
      // …and which of its values the secrets file set, which the plain tree
      // cannot say, so the worker's boot dump withholds them too (#1546).
      secretPaths: secretLayerPaths(system.config),
      // …and which variables supplied each value, so a worker's dump
      // withholds what a credential-named one supplied here — out of a file
      // or out of code overrides no worker reads again (#1788).
      variables: leafVariables(system.config),
      // …and where this side looked for each of its files, so a worker reads
      // those rather than whichever the environment names (#1546, #1785) —
      // `false` where it looked nowhere, so that a `withConfigFile(false)` is
      // not undone by a file the worker finds on its own.
      ...(layers === null
        ? {}
        : {
            configFile: layers.applicationPath ?? false,
            referenceConfigFile: layers.projectReferencePath ?? false,
            secretsFile: layers.secretsPath ?? false,
            environmentFile: layers.environmentFilePath ?? false,
          }),
      seeds: [mainAddress.toString()],
      roles: [...(resolved.workerRoles ?? DEFAULT_MESH_WORKER_ROLES)],
      modules: modules.map((module) => (module instanceof URL ? module.href : module)),
    };
    const workerClusterOptions = WorkerClusterOptions.create()
      .withBootstrap(resolved.bootstrap ?? defaultBootstrapUrl())
      .withWorkers(workers)
      .withSystemName(system.name)
      .withHostname(resolved.workerHostname ?? DEFAULT_MESH_WORKER_HOSTNAME)
      .withBasePort(resolved.basePort ?? DEFAULT_MESH_BASE_PORT)
      .withInitData(initData)
      .withReadyTimeoutMs(readyTimeoutMs)
      .withBroker(broker)
      .withLogger(system.log);
    if (resolved.restartPolicy !== undefined) workerClusterOptions.withRestartPolicy(resolved.restartPolicy);
    if (resolved.restartMinBackoffMs !== undefined) workerClusterOptions.withRestartMinBackoffMs(resolved.restartMinBackoffMs);
    if (resolved.restartMaxBackoffMs !== undefined) workerClusterOptions.withRestartMaxBackoffMs(resolved.restartMaxBackoffMs);
    if (resolved.restartRandomFactor !== undefined) workerClusterOptions.withRestartRandomFactor(resolved.restartRandomFactor);
    if (resolved.maxRestarts !== undefined) workerClusterOptions.withMaxRestarts(resolved.maxRestarts);
    if (resolved.restartWindowMs !== undefined) workerClusterOptions.withRestartWindowMs(resolved.restartWindowMs);
    if (resolved.onWorkerPermanentlyDown !== undefined)
      workerClusterOptions.withOnWorkerPermanentlyDown(resolved.onWorkerPermanentlyDown);
    if (resolved.backend !== undefined) workerClusterOptions.withBackend(resolved.backend);

    let workerCluster: WorkerCluster;
    try {
      // This system's config, not a load of the pool's own: that one would
      // see only the environment's file and profile, and refuse a profile
      // defined in a file this system was given in code (#1546).
      workerCluster = await WorkerCluster.spawn(workerClusterOptions, system.config);
      await cluster.awaitReady({ minimumMembers: workers + 1, timeoutMs: readyTimeoutMs });
    } catch (error) {
      // A half-built mesh is worse than none: the main system would stay a
      // one-node cluster on a channel nobody else is on.
      await cluster.leave();
      throw error;
    }

    const mesh = new WorkerMesh(
      system,
      cluster,
      broker,
      workerCluster,
      resolved.metricsRelayIntervalMs ?? DEFAULT_MESH_METRICS_RELAY_INTERVAL_MS,
    );
    // Once every member is up and before the mesh is handed out: the relay's
    // first request goes out now, so a caller that enabled metrics before
    // starting the mesh has every worker's registry live before its first
    // frame to a worker actor — frames are ordered on one channel.
    mesh.metricsRelay?.start();
    // The threads must not outlive the system that owns them.  Registered in
    // `cluster-leave`, beside the main thread's own leave task — and not ahead
    // of it: a phase starts all of its tasks together and waits for every one
    // (`CoordinatedShutdown.runPhase`), so the thread stop and the main
    // thread's leave run concurrently, whatever their names.  This is a hard
    // stop: no worker system gets its `terminate()`, so no offloaded actor its
    // `postStop`.  A mesh the parallelism extension owns has already been shut
    // down in order by then — its own task runs in `before-cluster-shutdown`,
    // a phase earlier — and this task finds the mesh closed and does nothing
    // (#1754).  If a budget abandoned that shutdown while it still runs, this
    // task waits for it first (`_awaitOrderlyShutdown`, #1826).
    system
      .extension(CoordinatedShutdownId)
      .addFrameworkTask(Phases.ClusterLeave, MESH_SHUTDOWN_TASK_NAME, () => mesh.terminateWorkers());
    return mesh;
  }

  /** The workers' addresses, in slot order. */
  get addresses(): NodeAddress[] {
    return this.workerCluster.addresses;
  }

  get size(): number {
    return this.workerCluster.size;
  }

  /** Every live worker with the actor classes it reported on `ready()`. */
  get workers(): ReadonlyArray<WorkerMeshWorker> {
    return this.workerCluster.workers.map((handle) => ({
      id: handle.id,
      address: handle.address,
      actors: actorsReportedBy(handle.readyData),
    }));
  }

  /**
   * An ordinary `ActorRef` to an actor on one of the workers — `tell`, `ask`,
   * `watch` all work through it.  `path` may be the bare `/user/name` form or
   * the full `actor-ts://…` one; the constructor accepts both and resolves the
   * bare form against the worker's system name, which is this mesh's (#1568).
   */
  refFor<TMessage>(address: NodeAddress, path: string): ActorRef<TMessage> {
    return new RemoteActorRef<TMessage>(address, path, this.cluster);
  }

  /**
   * Take the mesh down: the workers first, then the main thread leaves.  The
   * owning system is not terminated — that is the caller's.  A system that
   * shuts down through the coordinated-shutdown pipeline (a signal, `run()`,
   * or `terminate({ runCoordinatedShutdown: true })`) takes the mesh with it
   * in `cluster-leave`; a bare `terminate()` runs no phase, so a mesh started
   * by hand has to be taken down here.
   */
  async terminate(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.system.extension(CoordinatedShutdownId).removeTask(Phases.ClusterLeave, MESH_SHUTDOWN_TASK_NAME);
    // Before the workers go, so no tick asks a thread that is being stopped
    // and the exposition is the main thread's own again from here on.
    this.metricsRelay?.stop();
    await this.workerCluster.terminate();
    await this.cluster.leave();
  }

  /**
   * @internal An owner has started taking this mesh down in order — the
   * parallelism extension asks every worker system to `terminate()` and ends
   * with {@link terminate}.  `worker-mesh-terminate` waits for that run before
   * it stops any thread (#1826): a phase budget that abandoned the run's task
   * in `before-cluster-shutdown` leaves it waiting for the workers'
   * acknowledgments, and a hard stop then would cost them their `postStop`
   * after all.  The wait is bounded by `cluster-leave`'s own budget, which
   * abandons this task in turn; no timer of its own.
   */
  _awaitOrderlyShutdown(run: Promise<void>): void {
    this.orderlyShutdown = run;
  }

  private async terminateWorkers(): Promise<void> {
    if (this.orderlyShutdown !== null) {
      // Its failure is its owner's to report; the threads still have to go.
      try {
        await this.orderlyShutdown;
      } catch {
        /* reported by the owner */
      }
    }
    if (this.closed) return;
    this.closed = true;
    this.metricsRelay?.stop();
    await this.workerCluster.terminate();
  }
}

/**
 * The shipped bootstrap, next to this module in `dist/` — which is what a
 * bundler that inlines the package breaks, and why `withBootstrap` exists.
 */
function defaultBootstrapUrl(): URL {
  return new URL('./worker-mesh-bootstrap.js', import.meta.url);
}

/**
 * `'auto'` for a mesh: the `ACTOR_TS_WORKERS` override when set, otherwise
 * the machine's available parallelism **minus one** — the main thread is a
 * working member — floored at a single worker.
 */
async function resolveMeshWorkerCount(value: number | 'auto'): Promise<number> {
  if (typeof value === 'number' && value > 0) return value;
  if (typeof process !== 'undefined' && process.env?.ACTOR_TS_WORKERS) {
    const workerCount = parseInt(process.env.ACTOR_TS_WORKERS, 10);
    if (Number.isFinite(workerCount) && workerCount > 0) return workerCount;
  }
  return Math.max(1, (await availableParallelism()) - 1);
}

function actorsReportedBy(readyData: unknown): ReadonlyArray<string> {
  const data = readyData as Partial<WorkerMeshReadyData> | null | undefined;
  if (!data || data.kind !== 'worker-mesh-ready' || !Array.isArray(data.actors)) return [];
  return data.actors.filter((name): name is string => typeof name === 'string');
}
