/**
 * Smoke case: a pending respawn keeps an otherwise idle host alive until the
 * replacement is spawned (#1283).
 *
 * `40-worker-respawn-from-error.mjs` waits with a referenced 5 ms poll, which
 * holds the event loop through the backoff and so cannot tell a referenced
 * respawn timer from an unreferenced one.  This case holds nothing of its own
 * between the crash and the respawn: it waits on a promise that the backend's
 * second `spawn` call resolves, and the only handle that can keep the loop
 * alive through the backoff is the framework's respawn timer.
 *
 * Measured with the timer unreferenced again (the behaviour before #1283), on
 * the built `dist/`: Node 26 exits with code 13, "Detected unsettled
 * top-level await", before any respawn, and takes the runner down with it.
 * Bun 1.4 and Deno pass either way — Deno's never-settled check waits for an
 * unreferenced timer to fire, and on Bun something else held the loop
 * through the backoff.  Node is therefore the arm that binds this; the other
 * two run it as a check that the referenced timer does no harm.
 *
 * Once the backend has spawned the replacement, its thread holds the loop, so
 * the case can poll from there on — the same bounded poll as `40-`.  The
 * replacement is killed by `terminate()` in a `finally` on every path.
 */
export const name = 'worker respawn on an idle host';
export const description = 'a pending respawn holds the event loop through its backoff';

/** Generous for hosted runners; the whole path was 200–300 ms locally. */
const REPLACEMENT_BUDGET_MS = 10_000;

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Poll `predicate` until true or the budget runs out; returns whether it held. */
async function awaitUntil(predicate, budgetMs) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(5);
  }
  return predicate();
}

export async function run({ actorTs, loadEntry }) {
  const { NoopLogger } = actorTs;
  const { WorkerCluster, WorkerClusterOptions } = await loadEntry('worker');
  const { getWorkerBackend } = await loadEntry('runtime/worker');
  const runtimeBackend = await getWorkerBackend();

  // The runtime's own backend, with one addition: the second spawn — the
  // respawn — resolves a promise.  Waiting on it holds no handle.
  let spawns = 0;
  let onRespawned;
  const respawned = new Promise((resolve) => {
    onRespawned = resolve;
  });
  const countingBackend = {
    containsWorkerErrors: runtimeBackend.containsWorkerErrors,
    spawn(url, options) {
      const worker = runtimeBackend.spawn(url, options);
      spawns += 1;
      if (spawns === 2) onRespawned();
      return worker;
    },
  };

  const workerOptions = WorkerClusterOptions.create()
    .withBootstrap(new URL('../fixtures/worker-dies-on-command.mjs', import.meta.url))
    .withWorkers(1)
    .withReadyTimeoutMs(REPLACEMENT_BUDGET_MS)
    .withBackend(countingBackend)
    .withLogger(new NoopLogger());

  const cluster = await WorkerCluster.spawn(workerOptions);
  try {
    const first = cluster.workers[0];
    if (cluster.size !== 1 || first === undefined) {
      throw new Error(`expected one live worker after spawn, got ${cluster.size}`);
    }

    first.worker.postMessage({ kind: 'die' });

    // Nothing referenced on this side until the respawn has happened.
    await respawned;

    const replaced = await awaitUntil(() => {
      const current = cluster.workers[0];
      return current !== undefined && current.worker !== first.worker;
    }, REPLACEMENT_BUDGET_MS);
    if (!replaced) {
      throw new Error(`the replacement was spawned but never took the slot (size=${cluster.size})`);
    }
  } finally {
    await cluster.terminate();
  }
}
