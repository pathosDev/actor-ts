/**
 * The benchmark baseline and comparison surface, typed for its callers.
 *
 * `scripts/benchmark-regression-report.mjs` is plain ESM JavaScript and the
 * repository compiles with `allowJs` off, so `benchmarks/baseline.ts` and
 * `tests/unit/ci/BenchmarkRegressionReport.test.ts` cannot import it without a
 * declaration — the arrangement `scripts/nightly-flake-report.d.mts` uses.
 * Hand-written; the test reading real values through it keeps it honest.
 */

/** One line `run-all.ts --results` appends per measured case (`RecordedResult` in the harness). */
export type RecordedCase = {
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
  readonly rssDeltaBytes?: number;
};

/** A case aggregated over rounds: medians, and the per-round throughputs. */
export type AggregatedCase = {
  readonly suite: string;
  readonly group: string;
  readonly name: string;
  readonly unit: string;
  readonly iterations: number;
  readonly warmupIterations: number;
  readonly opsPerIteration: number;
  readonly rounds: number;
  readonly opsPerSec: number;
  readonly perOpNs: number;
  readonly p50Ns: number;
  readonly p99Ns: number;
  readonly opsPerSecRounds: ReadonlyArray<number>;
};

/** Where and how a document was measured. */
export type BenchmarkEnvironment = {
  readonly runtime: string;
  readonly runtimeVersion: string;
  readonly machine: {
    readonly cpu: string;
    readonly cores: number;
    readonly memoryBytes: number;
    readonly platform: string;
    readonly release: string;
    readonly arch: string;
  };
  readonly actorTsVersion: string;
  readonly commit: string;
  readonly date: string;
  readonly rounds: number;
  /** Throughput of the fixed calibration workload — the per-machine yardstick. */
  readonly calibrationOpsPerSec: number;
};

/** A committed baseline (one suite) or a nightly measurement (every suite). */
export type BenchmarkDocument = {
  readonly schemaVersion: number;
  readonly environment: BenchmarkEnvironment;
  readonly cases: ReadonlyArray<AggregatedCase>;
};

export type ComparedCase = {
  readonly suite: string;
  readonly name: string;
  readonly unit: string;
  readonly baselineOpsPerSec: number;
  readonly currentOpsPerSec: number;
  readonly baselineP99Ns: number;
  readonly currentP99Ns: number;
  readonly rounds: number;
  readonly ratio: number;
  readonly regressed: boolean;
};

export type ComparisonResult = {
  readonly status: 'no-baseline' | 'ok' | 'breach';
  readonly threshold: number;
  readonly minimumRounds: number;
  readonly rows: ReadonlyArray<ComparedCase>;
  readonly incompatible: ReadonlyArray<{ readonly reference: AggregatedCase; readonly measured: AggregatedCase }>;
  readonly unmeasured: ReadonlyArray<AggregatedCase>;
  readonly unbaselined: ReadonlyArray<AggregatedCase>;
};

export const ISSUE_TITLE_PREFIX: string;
export const BENCHMARK_DOCUMENT_SCHEMA_VERSION: number;
export const DEFAULT_THRESHOLD: number;
export const DEFAULT_MINIMUM_ROUNDS: number;

export function median(values: ReadonlyArray<number>): number;
export function caseKey(row: { readonly suite: string; readonly name: string }): string;
export function aggregateRounds(rounds: ReadonlyArray<ReadonlyArray<RecordedCase>>): AggregatedCase[];
export function assertDocument(document: unknown, origin: string): BenchmarkDocument;
export function compare(
  baselines: ReadonlyArray<BenchmarkDocument>,
  current: BenchmarkDocument,
  options?: { readonly threshold?: number; readonly minimumRounds?: number },
): ComparisonResult;
export function titleOf(result: ComparisonResult): string;
export function buildReport(
  result: ComparisonResult,
  context?: {
    readonly runUrl?: string;
    readonly baselineEnvironment?: BenchmarkEnvironment;
    readonly currentEnvironment?: BenchmarkEnvironment;
  },
): string;
export function readBaselines(directory: string): BenchmarkDocument[];
export function parseArguments(argv: ReadonlyArray<string>): Record<string, string>;
