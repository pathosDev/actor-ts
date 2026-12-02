/**
 * In-memory stand-ins for the runtime-level `WorkerLike` /
 * `WorkerBackend` surface plus a `PortLike` shim.  The real
 * implementations spin up actual OS threads (`worker_threads` on Node,
 * Web Worker API on Bun/Deno) — these fakes let us unit-test the
 * orchestration layer (WorkerBroker / WorkerCluster / WorkerNode)
 * without paying the spawn cost or relying on bootstrap module URLs.
 *
 * The wiring matches the real EventEmitter-style API: handlers
 * registered via `addEventListener('message', listener)` receive
 * `{ data }` objects, and `terminate()` synthesises a `close` event
 * the same way a real worker exit does.
 */
import type {
  WorkerBackend,
  WorkerCloseEvent,
  WorkerErrorEvent,
  WorkerEventMap,
  WorkerLike,
  WorkerMessageEvent,
  WorkerSpawnOptions,
} from '../../../../src/runtime/worker/WorkerBackend.js';
import type { ActorSystem } from '../../../../src/ActorSystem.js';
import type { Cluster } from '../../../../src/cluster/Cluster.js';
import { NodeAddress } from '../../../../src/cluster/NodeAddress.js';
import { MessageChannelTransport, type PortLike } from '../../../../src/cluster/transports/MessageChannelTransport.js';
import type { WorkerInitMessage } from '../../../../src/worker/WorkerCluster.js';
import type { WorkerScope } from '../../../../src/runtime/worker/WorkerScope.js';
import { serveOffload, type OffloadModuleImporter } from '../../../../src/worker/OffloadWorkerBootstrap.js';
import { runWorkerMeshNode, type ModuleImporter, type WorkerMeshInitData } from '../../../../src/worker/WorkerMeshBootstrap.js';
import type { WorkerNodeContext } from '../../../../src/worker/WorkerNode.js';

/* ------------------------------- FakeWorker ----------------------------- */

export class FakeWorker implements WorkerLike {
  /** Messages this worker posted via `postMessage()`, in order. */
  readonly posted: unknown[] = [];
  /** Pending message-listeners (registered via addEventListener). */
  private readonly messageListeners = new Set<(e: WorkerMessageEvent) => void>();
  /** Pending close-listeners. */
  private readonly closeListeners = new Set<(e: WorkerCloseEvent) => void>();
  /**
   * Pending error-listeners.  Before `WorkerEventMap` had an `error` member,
   * `addEventListener` here ended in an `else if` with no `else`, so an
   * `'error'` subscription was silently dropped and no test could have observed
   * one (#700).
   */
  private readonly errorListeners = new Set<(e: WorkerErrorEvent) => void>();
  /**
   * Whether the thread is actually gone — set when `terminate()`'s promise
   * resolves, not when it is called.
   *
   * That distinction is the point: a synchronous flag cannot tell an awaited
   * `terminate()` from a fire-and-forget one, which is exactly what #735 is
   * about.  A caller that drops the promise sees `false` here.
   */
  terminated = false;
  /** Label for diagnostics. */
  readonly name: string;

  constructor(name: string) {
    this.name = name;
  }

  postMessage(value: unknown, transfer?: unknown[]): void {
    this.posted.push(FakeWorker.crossing(value, transfer));
  }

  /**
   * What the worker receives.  Without a transfer list the value itself, by
   * reference — cloning every frame would refuse the values other suites pass
   * through on purpose.  With one, the runtimes' own rule, run by the same
   * algorithm `postMessage` runs: the entries move, so the caller's buffer is
   * detached, and an entry that is not transferable or was moved already is
   * refused with a `DataCloneError` before anything reaches the worker.  The
   * fake accepted any list until #1571, which is exactly how a `Uint8Array`
   * in a transfer list could not be caught in-process.
   */
  static crossing(value: unknown, transfer: unknown[] | undefined): unknown {
    return transfer === undefined ? value : structuredClone(value, { transfer: transfer as Transferable[] });
  }

  addEventListener<K extends keyof WorkerEventMap>(event: K, handler: (ev: WorkerEventMap[K]) => void): void {
    if (event === 'message') {
      this.messageListeners.add(handler as (e: WorkerMessageEvent) => void);
    } else if (event === 'close') {
      this.closeListeners.add(handler as (e: WorkerCloseEvent) => void);
    } else if (event === 'error') {
      this.errorListeners.add(handler as (e: WorkerErrorEvent) => void);
    }
  }

  removeEventListener<K extends keyof WorkerEventMap>(event: K, handler: (ev: WorkerEventMap[K]) => void): void {
    if (event === 'message') {
      this.messageListeners.delete(handler as (e: WorkerMessageEvent) => void);
    } else if (event === 'close') {
      this.closeListeners.delete(handler as (e: WorkerCloseEvent) => void);
    } else if (event === 'error') {
      this.errorListeners.delete(handler as (e: WorkerErrorEvent) => void);
    }
  }

  /**
   * Resolve on a macrotask, and only then report the thread as gone — the real
   * adapters wait for a runtime signal (Node's `exit`, Bun's `close`) or a
   * bounded timeout, so a fake that settled synchronously would let a
   * fire-and-forget teardown pass.
   */
  terminate(): Promise<void> {
    // The macrotask hop IS the assertion this fixture exists to make: a caller
    // that drops the promise is observably distinguishable from one that awaits
    // it only if the flag is set across a turn boundary.  Zero delay, so it
    // costs a turn and not a wait.
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        this.terminated = true;
        // Synthesise a clean exit so any handler attached via
        // WorkerCluster.attachFailureHandlers sees `code === 0`.
        for (const h of this.closeListeners) h({ code: 0 });
        resolve();
      }, 0);
    });
  }

  /* -------------------- Test helpers (not on WorkerLike) -------------- */

  /** Simulate a message arriving at this worker from the broker side. */
  deliverMessage(data: unknown): void {
    for (const h of this.messageListeners) h({ data });
  }

  /** Simulate an abnormal exit — like a crash with non-zero code. */
  simulateCrash(code = 1): void {
    for (const h of this.closeListeners) h({ code });
  }

  /**
   * Simulate an uncaught throw inside the worker.  Fires only the `error`
   * listeners; {@link simulateUncaughtThrow} covers the runtimes that follow it
   * with a `close`.
   */
  simulateError(message = 'worker boom'): void {
    for (const h of this.errorListeners) h({ message, error: new Error(message) });
  }

  /**
   * The full Node/Bun sequence for one uncaught throw: `error` and *then* an
   * abnormal `close`.  Exactly one respawn must come out of it.
   */
  simulateUncaughtThrow(message = 'worker boom', code = 1): void {
    this.simulateError(message);
    this.simulateCrash(code);
  }

  /** Drain `posted` and return it. */
  drainPosted(): unknown[] {
    const out = [...this.posted];
    this.posted.length = 0;
    return out;
  }
}

/* ----------------------------- FakeBackend ----------------------------- */

export type FakeBackendHooks = {
  /** Optional: called when a worker is spawned, before the handshake. */
  onSpawn?: (worker: FakeWorker, url: URL, options: WorkerSpawnOptions | undefined) => void;
  /**
   * What the fake declares about its error containment.  `true` unless a
   * test says otherwise — a simulated failure here reaches nothing but the
   * `error` listeners, so the fake contains trivially; `false` builds the
   * backend the consumers' diagnostic is about (#1288).
   */
  containsWorkerErrors?: boolean;
};

export class FakeWorkerBackend implements WorkerBackend {
  readonly spawned: FakeWorker[] = [];
  readonly containsWorkerErrors: boolean;

  constructor(private readonly hooks: FakeBackendHooks = {}) {
    this.containsWorkerErrors = hooks.containsWorkerErrors ?? true;
  }

  spawn(url: URL, options?: WorkerSpawnOptions): WorkerLike {
    const worker = new FakeWorker(options?.name ?? `fake-${this.spawned.length}`);
    this.spawned.push(worker);
    this.hooks.onSpawn?.(worker, url, options);
    return worker;
  }

  /** The MOST RECENTLY spawned worker, for tests that only want the latest. */
  latest(): FakeWorker {
    if (this.spawned.length === 0) throw new Error('FakeWorkerBackend: no workers spawned yet');
    return this.spawned[this.spawned.length - 1]!;
  }
}

/* ------------------------- Auto-handshake helper ------------------------ */

/**
 * Wire a FakeWorker so it automatically completes the WorkerCluster
 * handshake protocol.  The protocol is:
 *
 *   1. parent installs a `'message'` listener on the worker
 *   2. worker posts `worker-hello`
 *   3. parent receives hello → posts `worker-init`
 *   4. worker receives init → posts `worker-ready`
 *   5. parent receives ready → resolves the handshake
 *
 * We patch the FakeWorker so that (a) when the parent installs its
 * message listener, we synchronously deliver a `worker-hello`, and
 * (b) when the parent posts a `worker-init`, we deliver a
 * `worker-ready` back.  This lets tests `await
 * WorkerCluster.spawn(...)` without driving the handshake by hand.
 *
 * Returns a teardown function that restores the originals.
 */
export function autoHandshake(worker: FakeWorker): () => void {
  const origPost = worker.postMessage.bind(worker);
  const origAdd = worker.addEventListener.bind(worker);

  // Patch postMessage — when the PARENT posts worker-init, reply
  // with worker-ready (which the parent's listener awaits).
  worker.postMessage = (v: unknown): void => {
    origPost(v);
    const kind = (v as { kind?: string } | null)?.kind;
    if (kind === 'worker-init') {
      const init = v as { self: unknown };
      worker.deliverMessage({ kind: 'worker-ready', self: init.self });
    }
  };

  // Patch addEventListener — when the parent attaches its 'message'
  // listener (the one driving the handshake), deliver worker-hello
  // to it.  Then it posts worker-init, our patched postMessage
  // catches it, and the cycle completes.
  let helloFired = false;
  worker.addEventListener = (event, handler): void => {
    origAdd(event, handler);
    if (event === 'message' && !helloFired) {
      helloFired = true;
      // Defer one microtask so the caller has finished registering
      // before we deliver — mirrors real async event-loop ordering.
      queueMicrotask(() => worker.deliverMessage({ kind: 'worker-hello' }));
    }
  };

  return () => {
    worker.postMessage = origPost;
    worker.addEventListener = origAdd;
  };
}

/* ------------------------------- FakePort ------------------------------ */

/**
 * `PortLike` shim — useful for testing WorkerBroker without going
 * through the WorkerCluster facade.  Tracks postMessage calls and
 * exposes an `inject()` that fires the registered `onmessage` handler.
 */
export class FakePort implements PortLike {
  readonly posted: unknown[] = [];
  onmessage: ((e: { data: unknown }) => void) | null = null;
  closed = false;
  started = false;

  postMessage(value: unknown): void {
    if (this.closed) return;
    this.posted.push(value);
  }

  close(): void {
    this.closed = true;
    this.onmessage = null;
  }
  start(): void {
    this.started = true;
  }

  inject(data: unknown): void {
    this.onmessage?.({ data });
  }
}

/* ------------------------- In-process mesh node --------------------------- */

/**
 * Turn a {@link FakeWorker} into a **real mesh node on this thread** (#1562):
 * the same `runWorkerMeshNode` the shipped bootstrap runs, driven off the
 * worker's own message channel instead of a `MessagePort`, with no OS thread
 * anywhere.
 *
 * The bridge is the whole trick.  The parent's broker facade talks to a worker
 * through `worker.postMessage` (main → worker) and the `'message'` listeners
 * (worker → main); a `MessageChannelTransport` talks to its port through
 * `port.postMessage` (node → outside) and `port.onmessage` (outside → node).
 * So: a `worker-transport` frame the parent posts is handed to the port's
 * `onmessage`, and a frame the transport posts is delivered to the parent's
 * listeners.  Everything above the bridge — cluster, gossip, refs, the actor
 * registry, `setup` — is the production code.
 *
 * The parent's handshake is answered the way {@link autoHandshake} answers it,
 * except that `worker-ready` is sent by the bootstrap itself once its node is
 * up, carrying the registry, and `terminate()` also takes the hosted system
 * down so the test process exits.
 *
 * `hardStop` makes `terminate()` what it is on a real thread instead: the
 * channel goes and the hosted system is left exactly as it was — no leave, no
 * `terminate()`, so no `postStop` (#1754).  The test then owns the hosted
 * system and terminates it itself, after its assertions.
 */
export function hostMeshNode(
  worker: FakeWorker,
  importModule: ModuleImporter,
  options: { readonly hardStop?: boolean } = {},
): { readonly node: Promise<{ readonly system: ActorSystem; readonly cluster: Cluster }> } {
  const origPost = worker.postMessage.bind(worker);
  const origAdd = worker.addEventListener.bind(worker);
  const origTerminate = worker.terminate.bind(worker);

  let inbound: ((e: { data: unknown }) => void) | null = null;
  let resolveNode!: (value: { system: ActorSystem; cluster: Cluster }) => void;
  let rejectNode!: (error: unknown) => void;
  const node = new Promise<{ system: ActorSystem; cluster: Cluster }>((resolve, reject) => {
    resolveNode = resolve;
    rejectNode = reject;
  });
  // The bootstrap's failure surfaces on the parent's side as a handshake that
  // never completes, exactly as it would in a real worker whose bootstrap
  // threw; the promise is observed here so a test can read the reason.
  node.catch(() => {});

  worker.postMessage = (value: unknown): void => {
    origPost(value);
    const frame = value as { kind?: string } | null;
    if (frame?.kind === 'worker-transport') {
      inbound?.({ data: (value as { envelope: unknown }).envelope });
      return;
    }
    if (frame?.kind !== 'worker-init') return;
    const init = value as WorkerInitMessage;
    const port: PortLike = {
      postMessage(envelope: unknown): void {
        worker.deliverMessage({ kind: 'worker-transport', envelope });
      },
      get onmessage() {
        return inbound;
      },
      set onmessage(handler) {
        inbound = handler;
      },
      close(): void {
        inbound = null;
      },
    };
    const self = NodeAddress.fromJSON(init.self);
    const context: WorkerNodeContext<WorkerMeshInitData> = {
      self,
      systemName: init.systemName,
      transport: new MessageChannelTransport(self, port),
      initData: init.data as WorkerMeshInitData,
      ready(data?: unknown): void {
        worker.deliverMessage(
          data === undefined ? { kind: 'worker-ready', self: init.self } : { kind: 'worker-ready', self: init.self, data },
        );
      },
    };
    runWorkerMeshNode(context, importModule).then(resolveNode, rejectNode);
  };

  let helloFired = false;
  worker.addEventListener = (event, handler): void => {
    origAdd(event, handler);
    if (event === 'message' && !helloFired) {
      helloFired = true;
      queueMicrotask(() => worker.deliverMessage({ kind: 'worker-hello' }));
    }
  };

  worker.terminate = async (): Promise<void> => {
    await origTerminate();
    if (options.hardStop === true) {
      inbound = null;
      return;
    }
    const hosted = await node.catch(() => null);
    if (hosted !== null) {
      await hosted.cluster.leave();
      await hosted.system.terminate();
    }
  };

  return { node };
}

/* ----------------------- In-process offload worker ----------------------- */

/**
 * Turn a `FakeWorker` into an offload worker that runs the production
 * `serveOffload` on this thread (#1558).  The fake's two directions become a
 * `WorkerScope`: what the pool `postMessage`s is dispatched to the service's
 * handler, what the service `post`s is delivered to the pool's listeners.
 * `importModule` is the seam a test hands its task modules through.
 *
 * Returns a handle that can stall the worker — every frame after `stall()`
 * is swallowed, which is what a task that never returns looks like from the
 * pool's side — so deadlines and aborts can be exercised without a thread to
 * hang.
 */
export function hostOffloadWorker(
  worker: FakeWorker,
  importModule: OffloadModuleImporter,
): { stall(): void; readonly handled: number } {
  const origPost = worker.postMessage.bind(worker);
  const handlers = new Set<(data: unknown) => void>();
  let stalled = false;
  let handled = 0;
  const scope: WorkerScope = {
    post: (value) => {
      worker.deliverMessage(value);
    },
    onMessage: (handler) => {
      handlers.add(handler);
    },
    offMessage: (handler) => {
      handlers.delete(handler);
    },
  };
  worker.postMessage = (value: unknown, transfer?: unknown[]): void => {
    // Crossed before it is recorded: a refused transfer list throws here, out
    // of the pool's `postMessage` call, and nothing is delivered — as on a thread.
    const frame = FakeWorker.crossing(value, transfer);
    origPost(frame);
    if (stalled) return;
    handled++;
    for (const handler of [...handlers]) handler(frame);
  };
  // The service posts `offload-ready` synchronously, which reaches the pool's
  // listener only once it is attached; `spawn` attaches it right after
  // `spawn()` returns, so the ready frame is deferred a microtask.
  queueMicrotask(() => {
    serveOffload(scope, importModule);
  });
  return {
    stall: () => {
      stalled = true;
    },
    get handled() {
      return handled;
    },
  };
}
