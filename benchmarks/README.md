<p align="center">
  <img src="https://raw.githubusercontent.com/pathosDev/actor-ts/main/docs/public/logo.svg" alt="actor-ts" width="420"/>
</p>

<p align="center"><em>Micro-benchmarks for actor-ts on Bun, Node.js, and Deno — throughput, latency, memory, scaling.</em></p>

---

> ⚠️ **These numbers are comparative, not absolute.**  Single-machine,
> single-JIT measurements say nothing about a production cluster on real
> hardware with real networks.  Treat them as a lower bound on latency
> and an upper bound on throughput, and use them to detect regressions
> between commits, compare mailbox variants, compare transport / journal
> plug-ins, or compare the framework across runtimes — not as marketing
> material.
>
> The harness uses a runtime-neutral timer (`highResNow()` in
> [src/runtime/Detect.ts](../src/runtime/Detect.ts)) — `Bun.nanoseconds()`
> on Bun, `performance.now() × 1e6` elsewhere.  Most benchmark files work
> unchanged on every runtime; a few (`worker-count-scaling.ts` using Web
> Workers, `rest-comparison.ts` spinning up an HTTP listener) rely on
> features the corresponding runtime must support.

---

## What's in here?

Every benchmark is **self-contained** and runnable under `bun run`,
`node` (after `bun run build`), or `deno run --allow-net --allow-read`.
Suites under `lib/` provide a tiny measurement harness; the directory
layout groups benchmarks by subsystem.

```
benchmarks/
  lib/                # harness + stats helpers (not a benchmark)
  single-node/        # tell / ask / create / stash / pool / payload ...
  cluster/            # bootstrap, gossip, pub-sub, sharding, node-count
  worker/             # multi-core Bun Worker scaling (true parallelism)
  memory/             # ΔRSS / Δheap probes
  persistence/        # journal append, recovery, snapshot tradeoffs
  http/               # Fastify vs. Express vs. Hono (+ REST comparison)
  serialization/      # JSON vs. CBOR round-trip
  delivery/           # reliable-delivery throughput vs. a plain tell
  crdt/               # CRDT merge and gossip-receipt cost
  baselines/          # committed baselines the nightly compares against
  comparison/         # vs. OTHER actor frameworks — own manifest + own driver
  run-all.ts          # driver — spawns every file in a subprocess
  baseline.ts         # records baselines / tonight's measurement (#528)
```

`comparison/` is the one directory the driver does **not** discover.  It
carries its own `package.json` and lockfile, because the frameworks it
measures actor-ts against are third-party code that exists only to be
benchmarked — it must not enter the shipped dependency closure, `bun
audit`'s surface, or `bun run bench` on a clean clone.  It has its own
rules too (completion-verified counts, one workload across arms,
cross-language rows kept out of same-runtime tables); see
[comparison/README.md](comparison/README.md).

Files whose name starts with `_` (e.g. `worker/_cpu-worker.ts`) are
helpers used BY benchmarks and are skipped by the discovery driver.

---

## Quick start

The full suite with subprocess isolation is `bun`-only (the driver
shells out with `bun run …`).  Individual files run on any of the three
runtimes.

**Bun — full suite or individual files**

```bash
bun run bench                                      # every suite
```

```bash
bun run benchmarks/run-all.ts --group=single-node  # one group
```

```bash
bun run benchmarks/single-node/tell-throughput.ts  # single file
```

```bash
bun run benchmarks/run-all.ts --list               # preview what would run
```

```bash
bun run benchmarks/run-all.ts --exclude=worker     # skip group(s)
```

The driver **exits non-zero if any suite failed**, so it can gate CI. Every
suite still runs — one broken benchmark does not hide the rest.

**Smoke mode** — `ACTOR_TS_BENCH_SMOKE=1` collapses every case to a single
unwarmed iteration, turning the whole suite into a ~30-second "does it still
run" check:

```bash
bun run bench:smoke
```

The numbers it prints are meaningless (one unwarmed sample measures the JIT,
not the framework). The point is to verify each suite still executes against
the current `src/` API. This is what CI runs, together with a benchmarks-only
typecheck:

```bash
bun run typecheck:bench
```

Both exist because `bun run typecheck` uses the build tsconfig, which
deliberately **excludes** `benchmarks/` — so a `src/` change that orphans a
benchmark used to be invisible. The typecheck is the stricter of the two for
that failure class: a missing barrel export is a compile error even when the
imported binding is never called, whereas Bun silently elides an unused named
import at runtime.

**Node.js 20+** — build `dist/` first, then run a file directly:

```bash
bun run build
node benchmarks/single-node/tell-throughput.ts
```

**Deno 2+** — same pattern, with permission flags as needed:

```bash
bun run build
deno run --allow-net --allow-read benchmarks/single-node/tell-throughput.ts
```

---

## Output format

Every benchmark renders one bordered table per group.  Columns:

```
┌── single-node · tell-throughput ──────────────────────────────────────────┐
│ case              │      throughput │    perOp │      p50 │     memory   │
├───────────────────┼─────────────────┼──────────┼──────────┼──────────────┤
│ batch=10k         │   4,210,593 ... │   237 ns │    2.3ms │    +1.80 MB  │
│ batch=100k        │     763,482 ... │  1.31 µs │ 130.5 ms │   +28.84 MB  │
└───────────────────┴─────────────────┴──────────┴──────────┴──────────────┘
```

(p99 column elided above for brevity; real output has it too.)

- **throughput** — total wall time / total ops.  Unit label reflects what
  the benchmark measures (`msg/s`, `ask/s`, `event/s`, `req/s`,
  `actor/s`, …).  Values ≥ 100 show as whole numbers with thousands
  separators; smaller values keep two decimals.  Tinted **green** in a
  real terminal — the headline metric.
- **perOp**      — average cost of one logical op.
- **p50 / p99**  — per-iteration latency distribution.  In batch
  benchmarks one iteration = one batch of `opsPerIteration` ops, so
  these are batch latencies, not the latency of one message.  Recorded in
  the baselines beside the throughput, but never what the nightly gate
  decides on.
- **memory**     — process RSS change across the measurement window,
  with an explicit sign so `+1.80 MB` means "allocated", `-2.10 MB`
  means "shrank" (GC released more than was allocated).  Tinted yellow
  above 10 MB and red above 100 MB so leaky cases stand out.  Run with
  `bun --smol` for tighter baselines.

Memory-only benchmarks render a three-column `case / memory / heap`
variant of the same table.  The suite runner wraps each file in a
short `▸ group / file.ts` banner plus a final `✓ done` summary.
Colours honour `NO_COLOR=1` and are dropped automatically when stdout
is not a TTY (piping to a file works without ANSI noise).

---

## Groups

| Group         | What it measures |
| ------------- | ---------------- |
| `single-node` | tell / ask throughput, actor creation, supervisor restart cost, stash/unstash, priority-mailbox overhead, become/unbecome, router-pool scaling (1 / 2 / 4 / 8 / 16 routees), ask vs. payload size (64 B → 256 KB) |
| `cluster`     | single-node bootstrap, 3-node gossip convergence, pub-sub fan-out, sharded entity round-trip, **node-count scaling** (1 / 2 / 3 / 5 sharded nodes, one subprocess per size), **TCP message cost** (the same actor local vs. on a second node on a worker thread over a real `TcpTransport` on loopback — encode → frame → socket → decode; tell throughput and ask latency, every batch completion-verified) |
| `worker`      | **Bun Worker count scaling** (1 / 2 / 4 / 8 / auto workers running a CPU-bound task) — true multi-core parallelism, unlike a router pool inside one ActorSystem; **mesh message cost** (what an actor message pays to cross a node boundary: local vs. a second node in-thread vs. a real worker thread); **task-offload break-even** (from how much CPU work per call a worker pool beats running the function inline) |
| `memory`      | ΔRSS per idle actor, ΔRSS per queued message |
| `persistence` | journal append rate (InMemory / SQLite mem / SQLite file), recovery time at 100 and 10 000 events, **snapshot-frequency tradeoff** (write rate vs. recovery time for never / every 1000 / every 100 / every 10 events) |
| `http`        | Fastify, Express, and Hono route throughput (plain text + JSON) plus a side-by-side REST comparison |
| `serialization` | JSON vs. CBOR `toBinary` → `fromBinary` round-trip for a small event, a nested document and a binary payload with rich types, plus each encoding's size |
| `delivery`    | reliable-delivery throughput (completion-verified: every confirmation fired) at window 16 and 256, against a plain tell of the same batch |
| `crdt`        | merge and gossip-receipt cost (`toJSON` → JSON → `decodeCrdt` → `merge`) for GCounter (16 / 256 replicas) and ORSet (100 / 2 000 elements, with tombstones) |
| `comparison`  | actor-ts vs. **other actor frameworks** — spawn rate, tell throughput, ask latency, ping-pong (#27).  Not discovered by `run-all.ts`: own manifest, own driver, own README |

---

## Baselines and the nightly comparison

`benchmarks.yml` proves every suite compiles and runs; it measures nothing.
The regression gate is a second, nightly workflow, `benchmarks-nightly.yml`,
that compares the full suite with **committed baselines** (#528).

### What a baseline is

One JSON file per suite under `baselines/<runtime>/`, mirroring the suite's
path — `baselines/bun/single-node/tell-throughput.json` for
`single-node/tell-throughput.ts`.  Only `bun` has a directory today: the
driver runs every suite on Bun.  Each file is a document of schema version 1:

```jsonc
{
  "schemaVersion": 1,
  "environment": {
    "runtime": "bun", "runtimeVersion": "1.4.4",
    "machine": { "cpu": "…", "cores": 32, "memoryBytes": 0, "platform": "linux", "release": "…", "arch": "x64" },
    "actorTsVersion": "0.20.0", "commit": "abc123def456",   // "-dirty" when the tree was not clean
    "date": "2026-12-02T00:00:00.000Z", "rounds": 5,
    "calibrationOpsPerSec": 70.4                            // the per-machine yardstick, below
  },
  "cases": [
    {
      "suite": "single-node/tell-throughput.ts", "group": "single-node · tell-throughput",
      "name": "batch=1k", "unit": "msg",
      "iterations": 100, "warmupIterations": 10, "opsPerIteration": 1000,
      "rounds": 5,
      "opsPerSec": 740000, "perOpNs": 1351, "p50Ns": 1290000, "p99Ns": 2400000,  // medians over the rounds
      "opsPerSecRounds": [731000, 744000, 740000, 752000, 738000]
    }
  ]
}
```

Every figure is the **median over the rounds**, and the rounds are
interleaved: each round runs the whole suite once, so one suite never runs N
times in a block while the machine drifts.  `warmupIterations` is recorded
because a figure is only comparable at the same warmup — the comparison suite
measured a compiled runtime 130 % faster once three warmup iterations became
enough (#27).  A case whose `iterations`, `warmupIterations` or
`opsPerIteration` changed is never compared with its old baseline; the
report lists it as needing a refresh.

The machine-readable lines come from the harness itself: `run-all.ts
--results=<file>` makes every `runBenchmark` append one JSON line per case
(smoke mode never does).  Memory-only suites (`memory/`, which use
`memoryGroup`) record nothing and have no baseline.

### The calibration

A baseline is produced on a reference machine and the nightly runs on a
hosted runner — a different computer — so raw throughput cannot be compared.
Each document carries `calibrationOpsPerSec`, the throughput of a fixed
pure-JavaScript workload (sorting, a JSON round trip, map inserts and
lookups; `calibrationWorkload` in `baseline.ts`) measured at the start of
every round, and every figure is compared **relative to its own machine's
calibration**.  That takes the CPU's speed out of the ratio.  It does not
take out core count, memory bandwidth or I/O, which is one reason the
threshold is generous.

### Refreshing the baselines

On the reference machine, idle, with the release commit checked out and a
clean tree:

```bash
bun run bench:baseline                 # 5 rounds, rewrites baselines/bun/
bun run bench:baseline -- --rounds=7   # more rounds where the spread is wide
```

It refuses to write if any suite failed in any round — a baseline with a hole
would report that suite as unmeasured every night.  Commit the changed files
with the release; the version and commit inside them say which release they
describe.  `single-node/actor-creation.ts` is measured but not baselined
until #1204 is fixed: it times the spawn request being enqueued, not the
actor starting, and a baseline would freeze that number.

This is a step of the release checklist in `AGENTS.md`, beside the
comparison-suite re-measurement.

### The nightly comparison

`benchmarks-nightly.yml` runs `bun run benchmarks/baseline.ts measure
--rounds=3` on a hosted runner, then
`scripts/benchmark-regression-report.mjs` sets the medians against the
baselines.  A case **regresses** when its calibration-normalised throughput
fell by more than **25 %** in the **median of at least three rounds** —
more than half the rounds were that much slower, not one unlucky sample.
p50 and p99 are reported beside it and never decide: p99 on a shared runner
is the noisiest figure there is.

A regression never fails a run.  It opens one issue labelled
`nightly-benchmark` (or comments on the open one), and a night within the
threshold closes it.  With no baseline committed the report says so and
files nothing; a measurement that never arrived is a warning on the run.

## Day-to-day scaling questions

Several benchmarks are specifically aimed at the "how much does X help
me?" questions that come up when sizing an actor system:

| Question | Benchmark | Notes |
| -------- | --------- | ----- |
| **1 node vs. several nodes** | [`cluster/node-count-scaling.ts`](cluster/node-count-scaling.ts) | Same sharded ask workload against 1 / 2 / 3 / 5-node clusters (each size in its own subprocess) — shows the cost of cross-node shard forwarding. |
| **Single actor vs. Router pool** | [`single-node/router-pool.ts`](single-node/router-pool.ts) | Concurrency lift of a round-robin pool for I/O-bound workloads at 1 / 2 / 4 / 8 / 16 routees.  JS is single-threaded, so a pool gives in-flight concurrency, not CPU parallelism. |
| **1 worker vs. several workers (multi-core)** | [`worker/worker-count-scaling.ts`](worker/worker-count-scaling.ts) | Bun `Worker`s (one per OS thread) dispatching CPU-bound tasks round-robin.  Scales roughly linearly with cores.  The `auto` row mirrors `WorkerCluster.spawn({ workers: 'auto' })`. |
| **What a message pays to cross a thread** | [`worker/mesh-message-cost.ts`](worker/mesh-message-cost.ts) | The same actor local, on a second node in the same thread (the protocol cost: envelope, ref codec, broker relay, two clones) and on a real worker thread.  Tell throughput and ask latency, every batch completion-verified.  The ratio is what moving an actor to a thread has to pay back per message (#1566). |
| **What a message pays to cross a socket** | [`cluster/tcp-message-cost.ts`](cluster/tcp-message-cost.ts) | The same actor local and on a second cluster node over a real `TcpTransport` on loopback — the one benchmark that serialises: envelope, tagged-JSON frame, socket, `FrameDecoder`.  The far node runs on a worker thread, deliberately: with both nodes on one event loop the synchronous tell loop fills the loopback buffers faster than the receiver can drain them and the tail of a burst is lost silently (#931); every batch is completion-verified, so that surfaces as a throw rather than a number. |
| **When does offloading a function pay?** | [`worker/task-offload-breakeven.ts`](worker/task-offload-breakeven.ts) | The same CPU loop inline, on one worker (the boundary cost alone) and on a pool sized to the machine, across 1 µs … 10 ms of work per call.  Prints the crossover — the number the offload docs quote (#1558). |
| **Message payload size** | [`single-node/payload-size.ts`](single-node/payload-size.ts) | Ask round-trip cost for 64 B up to 256 KB payloads (local in-process — `Uint8Array` references do not serialise). |
| **Snapshot frequency** | [`persistence/snapshot-frequency.ts`](persistence/snapshot-frequency.ts) | Write throughput **and** recovery time at four snapshot policies — the tradeoff between write-path cost and replay cost on one page. |
| **HTTP backend choice** | [`http/rest-comparison.ts`](http/rest-comparison.ts) | Fastify / Express / Hono side-by-side on the same routing DSL. |

---

## Writing a new benchmark

Drop a file anywhere under a group directory (e.g. `single-node/my-bench.ts`)
and the discovery driver picks it up.  Minimum shape:

```ts
import { Actor, ActorSystem, LogLevel, NoopLogger } from '../../src/index.js';
import { runGroup } from '../lib/harness.js';

class Noop extends Actor<unknown> { override onReceive(): void {} }

async function main(): Promise<void> {
  const system = ActorSystem.create('bench-my', { logger: new NoopLogger(), logLevel: LogLevel.Off });

  await runGroup('single-node · my-bench', [
    {
      name: 'spawn + stop',
      unit: 'actor',
      iterations: 5_000,
      run: () => { const ref = system.spawnAnonymous(() => new Noop()); ref.stop(); },
    },
  ]);

  await system.terminate();
}

void main();
```

Helpers available from [`lib/harness.ts`](lib/harness.ts):

- `runGroup(title, specs[])` — the primary entry point.  Warms up, times
  every spec, renders the table.
- `memoryGroup(title)` — three-column `case / memory / heap` table for
  pure ΔRSS/Δheap probes (no timing).
- `runBenchmark(spec)` + `printResult(result)` — lower-level building
  blocks if you need to postprocess before printing.

Prefix a filename with `_` (e.g. `_cpu-worker.ts`) to have the driver
skip it — useful for bootstrap files consumed by actual benchmarks.
