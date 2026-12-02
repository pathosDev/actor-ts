/**
 * Produce a benchmark baseline, or tonight's measurement to compare with one
 * (#528).
 *
 *   bun run bench:baseline                 # record: rewrite benchmarks/baselines/bun/
 *   bun run bench:baseline -- --rounds=7 --group=single-node
 *   bun run benchmarks/baseline.ts measure --rounds=3 --out=bench-results/current.json
 *
 * Both modes run the whole driver `--rounds` times — every suite once per
 * round, so the rounds interleave rather than one suite running N times in a
 * block — with a calibration measured at the start of each round.  The rounds
 * are aggregated to per-case medians by `aggregateRounds` in
 * `scripts/benchmark-regression-report.mjs`, the same function for both, so a
 * baseline and a measurement are always built alike.
 *
 * - `record` (the default) writes one file per suite under
 *   `benchmarks/baselines/<runtime>/`, replacing what is there.  Run it on the
 *   reference machine, otherwise idle, as part of cutting a release — see
 *   `benchmarks/README.md`, "Baselines".  It refuses to write when any suite
 *   failed: a baseline with a hole in it would report that suite as
 *   unmeasured every night.
 * - `measure` writes one document holding every suite to `--out`, which is
 *   what the nightly workflow compares.  A failed suite is left out and
 *   reported by the comparison as unmeasured, rather than failing the run.
 *
 * `--group` and `--exclude` pass through to `run-all.ts`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, platform, release, arch, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  aggregateRounds,
  BENCHMARK_DOCUMENT_SCHEMA_VERSION,
  median,
  type AggregatedCase,
  type BenchmarkDocument,
  type BenchmarkEnvironment,
  type RecordedCase,
} from '../scripts/benchmark-regression-report.mjs';
import { runBenchmark } from './lib/harness.js';

const root = resolve(import.meta.dirname ?? '.', '..');
const BASELINE_DIRECTORY = join(root, 'benchmarks', 'baselines', 'bun');

/**
 * Suites that are measured but never baselined, each with the reason.  A
 * baseline would freeze a number that describes something other than what
 * the suite's name says, and the nightly would then guard the wrong thing.
 */
const UNBASELINED_SUITES: Readonly<Record<string, string>> = {
  'single-node/actor-creation.ts':
    '#1204 — times the spawn request being enqueued, not the actor starting: 0 of 11 000 actors have run preStart when it stops timing',
};

/**
 * The yardstick: a fixed pure-JavaScript workload — sorting, a JSON round
 * trip, map inserts and lookups — whose throughput says how fast this machine
 * and runtime are at the kind of work the framework does, with no framework
 * in it.  The comparison divides every figure by it, so a baseline from one
 * machine can be compared with a measurement on another.
 */
function calibrationWorkload(): void {
  let seed = 42;
  const numbers = new Array<number>(20_000);
  for (let index = 0; index < numbers.length; index++) {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    numbers[index] = seed;
  }
  numbers.sort((a, b) => a - b);
  const document = { kind: 'calibration', values: numbers.slice(0, 500), nested: { a: 1, b: [1, 2, 3], c: 'text' } };
  for (let index = 0; index < 20; index++) JSON.parse(JSON.stringify(document));
  const map = new Map<string, number>();
  for (let index = 0; index < 5_000; index++) map.set(`key-${index}`, index);
  let sum = 0;
  for (let index = 0; index < 5_000; index++) sum += map.get(`key-${index}`) ?? 0;
  if (sum !== 12_497_500) throw new Error('calibration workload computed the wrong sum');
}

async function calibrate(): Promise<number> {
  const result = await runBenchmark({ name: 'calibration', iterations: 200, warmupIterations: 20, run: calibrationWorkload });
  return result.opsPerSec;
}

function git(...args: string[]): string {
  const run = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return run.status === 0 ? run.stdout.trim() : '';
}

function environment(rounds: number, calibrations: ReadonlyArray<number>): BenchmarkEnvironment {
  const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
  const commit = git('rev-parse', '--short=12', 'HEAD') || 'unknown';
  const dirty = git('status', '--porcelain', '--untracked-files=no') !== '';
  const cpuList = cpus();
  return {
    runtime: 'bun',
    runtimeVersion: Bun.version,
    machine: {
      cpu: cpuList[0]?.model.trim() ?? 'unknown',
      cores: cpuList.length,
      memoryBytes: totalmem(),
      platform: platform(),
      release: release(),
      arch: arch(),
    },
    actorTsVersion: packageJson.version,
    commit: dirty ? `${commit}-dirty` : commit,
    date: new Date().toISOString(),
    rounds,
    calibrationOpsPerSec: median(calibrations),
  };
}

function parseLines(path: string): RecordedCase[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as RecordedCase);
}

type Measurement = {
  readonly cases: AggregatedCase[];
  readonly environment: BenchmarkEnvironment;
  readonly failedRounds: number;
};

async function measureRounds(rounds: number, passThrough: ReadonlyArray<string>): Promise<Measurement> {
  const scratch = mkdtempSync(join(tmpdir(), 'actor-ts-bench-'));
  try {
    const recorded: RecordedCase[][] = [];
    const calibrations: number[] = [];
    let failedRounds = 0;
    for (let round = 1; round <= rounds; round++) {
      calibrations.push(await calibrate());
      const file = join(scratch, `round-${round}.jsonl`);
      console.log(`\n=== round ${round} of ${rounds} ===`);
      const run = spawnSync('bun', ['run', join(root, 'benchmarks', 'run-all.ts'), `--results=${file}`, ...passThrough], {
        stdio: 'inherit',
        cwd: root,
      });
      if (run.status !== 0) failedRounds++;
      recorded.push(parseLines(file));
    }
    return { cases: aggregateRounds(recorded), environment: environment(rounds, calibrations), failedRounds };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function argument(args: ReadonlyArray<string>, name: string): string | undefined {
  return args.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const mode = args[0] === 'measure' || args[0] === 'record' ? args[0] : 'record';
  const rounds = Number(argument(args, 'rounds') ?? (mode === 'record' ? '5' : '3'));
  if (!Number.isInteger(rounds) || rounds < 1)
    throw new Error(`--rounds must be a positive integer, got ${argument(args, 'rounds')}`);
  const passThrough = args.filter((value) => value.startsWith('--group=') || value.startsWith('--exclude='));
  if (process.env.ACTOR_TS_BENCH_SMOKE === '1') throw new Error('smoke mode records nothing — unset ACTOR_TS_BENCH_SMOKE');

  const measurement = await measureRounds(rounds, passThrough);

  if (mode === 'measure') {
    const out = argument(args, 'out');
    if (out === undefined) throw new Error('measure needs --out=<file>');
    const document: BenchmarkDocument = {
      schemaVersion: BENCHMARK_DOCUMENT_SCHEMA_VERSION,
      environment: measurement.environment,
      cases: measurement.cases,
    };
    mkdirSync(dirname(resolve(out)), { recursive: true });
    writeFileSync(out, `${JSON.stringify(document, null, 2)}\n`);
    console.log(
      `\nwrote ${measurement.cases.length} case(s) to ${out}${measurement.failedRounds > 0 ? ` (${measurement.failedRounds} round(s) had a failed suite)` : ''}`,
    );
    return;
  }

  if (measurement.failedRounds > 0) {
    throw new Error(`${measurement.failedRounds} round(s) had a failed suite — no baseline written; fix the suite and re-run`);
  }
  const bySuite = new Map<string, AggregatedCase[]>();
  for (const row of measurement.cases) {
    if (UNBASELINED_SUITES[row.suite] !== undefined) continue;
    bySuite.set(row.suite, [...(bySuite.get(row.suite) ?? []), row]);
  }
  for (const [suite, cases] of bySuite) {
    const path = join(BASELINE_DIRECTORY, suite.replace(/\.ts$/, '.json'));
    mkdirSync(dirname(path), { recursive: true });
    const document: BenchmarkDocument = {
      schemaVersion: BENCHMARK_DOCUMENT_SCHEMA_VERSION,
      environment: measurement.environment,
      cases,
    };
    writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`);
  }
  console.log(`\nwrote ${bySuite.size} baseline file(s) under ${BASELINE_DIRECTORY}`);
  for (const [suite, reason] of Object.entries(UNBASELINED_SUITES)) console.log(`  not baselined: ${suite} — ${reason}`);
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
