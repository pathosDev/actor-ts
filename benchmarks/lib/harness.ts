import { appendFileSync } from 'node:fs';
import { highResNow } from '../../src/runtime/Detect.js';
import { ansi, ansiResetLine, formatMemoryDelta, formatNs, formatRate, statsOf, type BenchStats } from './stats.js';

/** User-provided benchmark — runs a single "operation" per call to `run`. */
export interface BenchmarkSpec {
  readonly name: string;
  /** Short label printed in the summary — grouping, tags, etc. */
  readonly group?: string;
  /** Unit label for the measured operation — "msg", "event", "req", "swap", etc.  Default "op". */
  readonly unit?: string;
  /** Optional setup run once before the benchmark proper. */
  setup?(): Promise<void> | void;
  /** Optional teardown run after every measured iteration (kept empty by default). */
  teardown?(): Promise<void> | void;
  /** The unit of work.  Called many times; one "op" = one invocation. */
  run(): Promise<void> | void;
  /** How many ops per measured iteration (batch size).  Default 1. */
  readonly opsPerIteration?: number;
  /** Warmup iterations (not measured).  Default: min(100, iterations / 10). */
  readonly warmupIterations?: number;
  /** Target measured iteration count.  Default 1000. */
  readonly iterations?: number;
}

/** Raw measurement + derived stats for a single benchmark. */
export type BenchmarkResult = {
  readonly name: string;
  readonly group: string;
  readonly unit: string;
  readonly iterations: number;
  /** Unmeasured iterations run first — recorded because a baseline is only comparable at the same warmup (#528). */
  readonly warmupIterations: number;
  readonly opsPerIteration: number;
  readonly totalNs: number;
  readonly totalOps: number;
  readonly opsPerSec: number;
  readonly perOpNs: number;
  readonly iterationStats: BenchStats;
  readonly rssDeltaBytes: number;
};

/**
 * Smoke mode — collapses every benchmark to a single unwarmed iteration.
 *
 * The numbers it prints are meaningless (one unwarmed sample measures the
 * JIT, not the framework); the point is to prove each suite still *runs*
 * against the current `src/` API, in CI time rather than benchmark time.
 * `bun run bench:smoke` is the entry point, and it exists because the whole
 * suite sat broken for months on a removed `ask` export (#506) — nothing
 * executed the benchmarks, so nothing noticed.
 *
 * Read once at module load: the flag is a whole-process mode, and re-reading
 * `process.env` per benchmark would let a suite silently change it mid-run.
 */
const smokeMode = process.env.ACTOR_TS_BENCH_SMOKE === '1';

/**
 * Where to append one JSON line per measured case, and the suite those cases
 * belong to — set by `run-all.ts --results=<file>`, which is what the
 * baseline generator and the nightly comparison drive (#528).  Unset, nothing
 * is written and a suite run by hand behaves as it always did.
 *
 * Smoke mode never records: one unwarmed iteration measures the JIT, and a
 * file of those must not be mistaken for a measurement — the rule the
 * comparison suite applies to its own `results/` for the same reason.
 */
const resultsFile = smokeMode ? undefined : process.env.ACTOR_TS_BENCH_RESULTS;
const suiteName = process.env.ACTOR_TS_BENCH_SUITE ?? 'unknown';

/** The machine-readable form of one result: the line `benchmarks/baseline.ts` aggregates. */
export type RecordedResult = {
  readonly suite: string;
  readonly group: string;
  readonly name: string;
  readonly unit: string;
  readonly iterations: number;
  readonly warmupIterations: number;
  readonly opsPerIteration: number;
  readonly opsPerSec: number;
  readonly perOpNs: number;
  readonly p50Ns: number;
  readonly p99Ns: number;
  readonly rssDeltaBytes: number;
};

function record(result: BenchmarkResult): void {
  if (resultsFile === undefined || resultsFile === '') return;
  const line: RecordedResult = {
    suite: suiteName,
    group: result.group,
    name: result.name,
    unit: result.unit,
    iterations: result.iterations,
    warmupIterations: result.warmupIterations,
    opsPerIteration: result.opsPerIteration,
    opsPerSec: result.opsPerSec,
    perOpNs: result.perOpNs,
    p50Ns: result.iterationStats.p50,
    p99Ns: result.iterationStats.p99,
    rssDeltaBytes: result.rssDeltaBytes,
  };
  appendFileSync(resultsFile, `${JSON.stringify(line)}\n`);
}

/**
 * Force a full collection, so a memory delta measures what survived rather
 * than what had not been swept yet.
 *
 * Every site used to reach only for `globalThis.gc`, which Bun exposes solely
 * under `--expose-gc` — a flag nothing in this repo passes.  So the probe
 * silently found nothing and every `deltaHeap` / `rssDeltaBytes` was an un-GC'd
 * process delta, i.e. allocation noise rather than retention (#411).
 *
 * `Bun.gc(true)` needs no flag and is synchronous, and the suite runs on Bun
 * (`bench` is `bun run benchmarks/run-all.ts`).  The `globalThis.gc` branch
 * stays as the fallback for a Node run started with `--expose-gc`; when
 * neither exists the numbers are what they always were, and the caller has no
 * way to tell — which is the one thing worth knowing when reading a memory
 * row, so it is stated here rather than discovered.
 */
function collectGarbage(): void {
  const bunGc = (globalThis as { Bun?: { gc?: (force: boolean) => void } }).Bun?.gc;
  if (typeof bunGc === 'function') { bunGc(true); return; }
  (globalThis as { gc?: () => void }).gc?.();
}

/**
 * Run a single benchmark.  Returns timing stats and a rough memory delta
 * (process.memoryUsage().rss before vs. after).  Runs one warmup phase,
 * then measures each iteration with `Bun.nanoseconds()` for ns resolution.
 */
export async function runBenchmark(spec: BenchmarkSpec): Promise<BenchmarkResult> {
  const iterations = smokeMode ? 1 : (spec.iterations ?? 1_000);
  const opsPerIteration = spec.opsPerIteration ?? 1;
  const warmup = smokeMode
    ? 0
    : (spec.warmupIterations ?? Math.max(1, Math.min(100, Math.floor(iterations / 10))));

  await spec.setup?.();

  // Warmup — prime JIT, caches, allocations.
  for (let i = 0; i < warmup; i++) {
    await spec.run();
    await spec.teardown?.();
  }

  collectGarbage();
  const rssBefore = process.memoryUsage().rss;

  const samples = new Float64Array(iterations);
  const totalStart = highResNow();
  for (let i = 0; i < iterations; i++) {
    const t0 = highResNow();
    await spec.run();
    samples[i] = highResNow() - t0;
    await spec.teardown?.();
  }
  const totalNs = highResNow() - totalStart;

  collectGarbage();
  const rssAfter = process.memoryUsage().rss;

  const totalOps = iterations * opsPerIteration;
  const perOpNs = totalNs / totalOps;
  const opsPerSec = 1e9 / perOpNs;
  const iterationStats = statsOf(Array.from(samples));

  const result: BenchmarkResult = {
    name: spec.name,
    group: spec.group ?? 'benchmark',
    unit: spec.unit ?? 'op',
    iterations,
    warmupIterations: warmup,
    opsPerIteration,
    totalNs,
    totalOps,
    opsPerSec,
    perOpNs,
    iterationStats,
    rssDeltaBytes: rssAfter - rssBefore,
  };
  record(result);
  return result;
}

/* =============================== Table helpers ============================= */

type TableColumn = {
  readonly header: string;
  readonly width: number;
  readonly align?: 'left' | 'right';
};

/**
 * Minimal unicode-box table renderer.  Prints top border + column headers +
 * separator on `start()`, one row per `row()`, bottom border on `end()`.
 * Colours are applied via `ansi.*` so they disappear cleanly when NO_COLOR
 * is set or stdout is not a TTY.
 */
class Table {
  constructor(
    private readonly title: string,
    private readonly columns: ReadonlyArray<TableColumn>,
  ) {}

  private get totalLineWidth(): number {
    // Each column contributes: 1 space + width + 1 space = width + 2.
    // Plus one `│` between columns, plus two outer `│`.
    return this.columns.reduce((n, c) => n + c.width + 2, 0) + this.columns.length + 1;
  }

  start(): void {
    const prefix = '── ';
    const suffix = ' ';
    const dashFill = Math.max(
      2,
      this.totalLineWidth - 2 - prefix.length - this.title.length - suffix.length,
    );
    // Top border: ┌── Title ────────────────────┐
    //   [gray ┌── ] [bold Title] [gray  ─────┐]
    // Only the title *text* is bold — the leading "── " and trailing
    // dashes belong to the frame and stay gray.
    console.log(
      ansiResetLine
      + ansi.gray('┌' + prefix)
      + ansi.bold(this.title)
      + ansi.gray(suffix + '─'.repeat(dashFill) + '┐'),
    );

    // Column header row.
    const headerCells = this.columns.map((c) => this.renderCell(c.header, c, true));
    console.log(ansiResetLine + ansi.gray('│') + headerCells.join(ansi.gray('│')) + ansi.gray('│'));

    // Separator ├─┼─┼─┤ aligned with the columns below.
    const segs = this.columns.map((c) => '─'.repeat(c.width + 2));
    console.log(ansiResetLine + ansi.gray('├' + segs.join('┼') + '┤'));
  }

  row(values: ReadonlyArray<string>, tint?: (cell: string, colIndex: number) => string): void {
    const cells = this.columns.map((c, i) => {
      const raw = values[i] ?? '';
      const padded = this.renderCell(raw, c, false);
      return tint ? tint(padded, i) : padded;
    });
    console.log(ansiResetLine + ansi.gray('│') + cells.join(ansi.gray('│')) + ansi.gray('│'));
  }

  end(): void {
    const segs = this.columns.map((c) => '─'.repeat(c.width + 2));
    console.log(ansiResetLine + ansi.gray('└' + segs.join('┴') + '┘'));
  }

  private renderCell(content: string, col: TableColumn, isHeader: boolean): string {
    const padded = padVisible(content, col.width, col.align ?? 'left');
    const cell = ` ${padded} `;
    return isHeader ? ansi.bold(cell) : cell;
  }
}

function padVisible(s: string, width: number, align: 'left' | 'right'): string {
  if (s.length > width) return s.slice(0, Math.max(1, width - 1)) + '…';
  return align === 'right' ? s.padStart(width) : s.padEnd(width);
}

/**
 * Tint a memory-delta cell based on the magnitude of growth: yellow for
 * "noticeable" (10 MB+) and red for "big" (100 MB+) so readers can spot
 * leaky or allocation-heavy cases at a glance.  Negative/zero growth
 * stays neutral.
 */
function tintMemory(cell: string): string {
  const s = cell.trim();
  if (!s.startsWith('+')) return cell;
  const gb = s.endsWith('GB');
  const mb = s.endsWith('MB');
  if (!gb && !mb) return cell;
  const value = parseFloat(s.slice(1)) * (gb ? 1024 : 1);
  if (value >= 100) return ansi.red(cell);
  if (value >= 10)  return ansi.yellow(cell);
  return cell;
}

/* ------------------------------ runGroup --------------------------------- */

const BENCH_COLUMNS: ReadonlyArray<TableColumn> = [
  { header: 'case',       width: 38,                 },
  { header: 'throughput', width: 18, align: 'right'  },
  { header: 'perOp',      width: 11, align: 'right'  },
  { header: 'p50',        width: 10, align: 'right'  },
  { header: 'p99',        width: 10, align: 'right'  },
  { header: 'memory',     width: 12, align: 'right'  },
];

/**
 * Run a named group of benchmarks sequentially, rendering them as one
 * bordered table with a header row and per-benchmark result rows.  The
 * throughput column is tinted green (the "headline" metric); memory
 * deltas are tinted yellow/red when they exceed 10 MB / 100 MB.
 */
export async function runGroup(label: string, specs: ReadonlyArray<BenchmarkSpec>): Promise<BenchmarkResult[]> {
  // eslint-disable-next-line no-console
  console.log();
  const table = new Table(label, BENCH_COLUMNS);
  table.start();

  const out: BenchmarkResult[] = [];
  for (const spec of specs) {
    const r = await runBenchmark({ ...spec, group: spec.group ?? label });
    table.row(
      [
        r.name,
        formatRate(r.opsPerSec, r.unit),
        formatNs(r.perOpNs),
        formatNs(r.iterationStats.p50),
        formatNs(r.iterationStats.p99),
        formatMemoryDelta(r.rssDeltaBytes),
      ],
      (cell, i) => {
        if (i === 1) return ansi.green(cell);
        if (i === 5) return tintMemory(cell);
        return cell;
      },
    );
    out.push(r);
  }

  table.end();
  return out;
}

/**
 * Back-compat: render a single benchmark result in the same table format
 * (used by any callers that drive `runBenchmark` directly).  New code
 * should prefer `runGroup`.
 */
export function printResult(r: BenchmarkResult): void {
  const table = new Table(r.group, BENCH_COLUMNS);
  table.start();
  table.row(
    [
      r.name,
      formatRate(r.opsPerSec, r.unit),
      formatNs(r.perOpNs),
      formatNs(r.iterationStats.p50),
      formatNs(r.iterationStats.p99),
      formatMemoryDelta(r.rssDeltaBytes),
    ],
    (cell, i) => i === 1 ? ansi.green(cell) : i === 5 ? tintMemory(cell) : cell,
  );
  table.end();
}

/* ------------------------------ memoryGroup ------------------------------ */

const MEMORY_COLUMNS: ReadonlyArray<TableColumn> = [
  { header: 'case',   width: 42                },
  { header: 'memory', width: 14, align: 'right' },
  { header: 'heap',   width: 14, align: 'right' },
];

export type MemoryMeasurement = {
  readonly label: string;
  readonly deltaRss: number;
  readonly deltaHeap: number;
};

export interface MemoryGroup {
  measure(label: string, allocate: () => Promise<void> | void): Promise<MemoryMeasurement>;
  end(): void;
}

/**
 * Pretty-print helper for memory-only benchmarks: a three-column table
 * with a `case | memory | heap` layout.  Each `measure(...)` call
 * renders one row.  Call `end()` to close the table.
 */
export function memoryGroup(title: string): MemoryGroup {
  // eslint-disable-next-line no-console
  console.log();
  const table = new Table(title, MEMORY_COLUMNS);
  table.start();

  return {
    async measure(label: string, allocate: () => Promise<void> | void): Promise<MemoryMeasurement> {
      collectGarbage();
      const before = process.memoryUsage();
      await allocate();
      collectGarbage();
      const after = process.memoryUsage();
      const deltaRss = after.rss - before.rss;
      const deltaHeap = after.heapUsed - before.heapUsed;
      table.row(
        [label, formatMemoryDelta(deltaRss), formatMemoryDelta(deltaHeap)],
        (cell, i) => (i === 1 || i === 2) ? tintMemory(cell) : cell,
      );
      return { label, deltaRss, deltaHeap };
    },
    end(): void { table.end(); },
  };
}

/**
 * One-off memory measurement — kept for compatibility with benchmarks
 * that do not drive a memoryGroup themselves.  Prefer `memoryGroup` in
 * new code.
 */
export async function measureMemory(label: string, allocate: () => Promise<void> | void): Promise<MemoryMeasurement> {
  const group = memoryGroup(label);
  const result = await group.measure(label, allocate);
  group.end();
  return result;
}
