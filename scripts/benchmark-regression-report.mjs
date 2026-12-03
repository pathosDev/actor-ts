/**
 * Benchmark baselines and the nightly comparison against them (#528).
 *
 * ## Why this exists
 *
 * `benchmarks.yml` proves the suites compile and run, and nothing more.  A 3x
 * throughput regression merges silently: the v0.12.0 sharding rework shipped
 * a measured −28 % / −41 % ask/s drop with no gate and no tracking issue.
 *
 * Two halves, both here so one test covers them:
 *
 * - **Aggregation** — `aggregateRounds` turns several rounds of
 *   `run-all.ts --results` lines into one row per case, the median of each
 *   figure across rounds.  `benchmarks/baseline.ts` calls it for both a
 *   committed baseline and a nightly measurement, so the two are built the
 *   same way.
 * - **Comparison** — `compare` sets a nightly measurement against the
 *   committed baselines and decides whether a case regressed.
 *
 * ## What counts as a regression
 *
 * A baseline is produced on a reference machine and the nightly runs on a
 * hosted runner, so raw throughput is not comparable: the runner is simply a
 * different computer.  Each document therefore carries a **calibration** —
 * the throughput of a fixed pure-JavaScript workload measured in the same
 * session — and every figure is compared *relative to its own machine's
 * calibration*.  That removes the CPU's speed from the ratio; it does not
 * remove core count, memory bandwidth or I/O, which is one reason the
 * threshold is generous.
 *
 * The other reason is noise.  The comparison suite (#27) measured 2 %, 15 %
 * and 34 % spread across five consecutive rounds with the ordering unchanged.
 * So a case regresses only when its throughput fell by more than `threshold`
 * (default 25 %) in the **median of at least `minimumRounds` rounds** (default
 * 3) — more than half of the rounds were that much slower, not one unlucky
 * sample.  Latency percentiles are reported beside it but never decide: p99
 * on a shared runner is the noisiest figure there is.
 *
 * A case is not compared at all when its workload changed — iterations,
 * warmup or batch size differ from the baseline's — because the numbers then
 * describe different work.  It is listed as needing a refresh instead.
 *
 * ## Shape
 *
 *     node scripts/benchmark-regression-report.mjs \
 *       --baselines=benchmarks/baselines/bun \
 *       --current=bench-results/current.json \
 *       --run-url=https://github.com/owner/repo/actions/runs/123 \
 *       --out=benchmark-report.md
 *
 * Prints `status=no-baseline|ok|breach` and `title=…` on stdout for the
 * workflow to branch on, and exits 0 on every path: a breach files an issue,
 * it never fails a run.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Marker in every issue title, so the workflow can find the open one. */
export const ISSUE_TITLE_PREFIX = '[Nightly] Benchmark regression:';

/** The version of the document format below; a reader refuses any other. */
export const BENCHMARK_DOCUMENT_SCHEMA_VERSION = 1;

/** Default share of throughput a case may lose before it counts as regressed. */
export const DEFAULT_THRESHOLD = 0.25;

/** Default number of rounds a regression has to hold over. */
export const DEFAULT_MINIMUM_ROUNDS = 3;

/** The median of a non-empty list; the mean of the middle two for an even one. */
export function median(values) {
  if (values.length === 0) throw new Error('median of nothing');
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Identity of a case across rounds and documents. */
export function caseKey(row) {
  return `${row.suite}\u0000${row.name}`;
}

/**
 * Several rounds of recorded lines into one row per case: the median of each
 * figure, and the per-round throughputs kept so a comparison can see how many
 * rounds agree.  A case missing from some rounds (its suite failed there)
 * carries fewer rounds, and the comparison reads that.
 */
export function aggregateRounds(rounds) {
  const byCase = new Map();
  for (const round of rounds) {
    for (const row of round) {
      const key = caseKey(row);
      const entry = byCase.get(key) ?? { first: row, rows: [] };
      entry.rows.push(row);
      byCase.set(key, entry);
    }
  }
  return [...byCase.values()]
    .map(({ first, rows }) => ({
      suite: first.suite,
      group: first.group,
      name: first.name,
      unit: first.unit,
      iterations: first.iterations,
      warmupIterations: first.warmupIterations,
      opsPerIteration: first.opsPerIteration,
      rounds: rows.length,
      opsPerSec: median(rows.map((row) => row.opsPerSec)),
      perOpNs: median(rows.map((row) => row.perOpNs)),
      p50Ns: median(rows.map((row) => row.p50Ns)),
      p99Ns: median(rows.map((row) => row.p99Ns)),
      opsPerSecRounds: rows.map((row) => row.opsPerSec),
    }))
    .sort((a, b) => caseKey(a).localeCompare(caseKey(b)));
}

/** Throw unless `document` is a benchmark document this reader understands. */
export function assertDocument(document, origin) {
  if (document === null || typeof document !== 'object') throw new Error(`${origin}: not a JSON object`);
  if (document.schemaVersion !== BENCHMARK_DOCUMENT_SCHEMA_VERSION) {
    throw new Error(`${origin}: schemaVersion ${document.schemaVersion}, expected ${BENCHMARK_DOCUMENT_SCHEMA_VERSION}`);
  }
  const calibration = document.environment?.calibrationOpsPerSec;
  if (typeof calibration !== 'number' || !(calibration > 0)) {
    throw new Error(`${origin}: environment.calibrationOpsPerSec must be a positive number`);
  }
  if (!Array.isArray(document.cases)) throw new Error(`${origin}: cases must be an array`);
  return document;
}

/**
 * Set the nightly measurement against the baselines.
 *
 * `baselines` is a list of documents (one per suite, as committed); `current`
 * is one document holding every suite measured tonight.  Returns the status
 * and a row per case, each with the calibration-normalised ratio of tonight's
 * median throughput to the baseline's (1.0 = unchanged, 0.7 = 30 % slower).
 */
export function compare(baselines, current, options = {}) {
  const threshold = options.threshold ?? DEFAULT_THRESHOLD;
  const minimumRounds = options.minimumRounds ?? DEFAULT_MINIMUM_ROUNDS;
  if (baselines.length === 0) {
    return { status: 'no-baseline', threshold, minimumRounds, rows: [], incompatible: [], unmeasured: [], unbaselined: [] };
  }
  const currentCalibration = current.environment.calibrationOpsPerSec;
  const tonight = new Map(current.cases.map((row) => [caseKey(row), row]));
  const baselined = new Set();
  const rows = [];
  const incompatible = [];
  const unmeasured = [];
  for (const baseline of baselines) {
    const baselineCalibration = baseline.environment.calibrationOpsPerSec;
    for (const reference of baseline.cases) {
      const key = caseKey(reference);
      baselined.add(key);
      const measured = tonight.get(key);
      if (measured === undefined) {
        unmeasured.push(reference);
        continue;
      }
      const sameWork =
        measured.iterations === reference.iterations
        && measured.warmupIterations === reference.warmupIterations
        && measured.opsPerIteration === reference.opsPerIteration;
      if (!sameWork) {
        incompatible.push({ reference, measured });
        continue;
      }
      const referenceScore = reference.opsPerSec / baselineCalibration;
      const ratios = measured.opsPerSecRounds.map((opsPerSec) => opsPerSec / currentCalibration / referenceScore);
      const ratio = median(ratios);
      rows.push({
        suite: reference.suite,
        name: reference.name,
        unit: reference.unit,
        baselineOpsPerSec: reference.opsPerSec,
        currentOpsPerSec: measured.opsPerSec,
        baselineP99Ns: reference.p99Ns,
        currentP99Ns: measured.p99Ns,
        rounds: ratios.length,
        ratio,
        regressed: ratio < 1 - threshold && ratios.length >= minimumRounds,
      });
    }
  }
  const unbaselined = current.cases.filter((row) => !baselined.has(caseKey(row)));
  const status = rows.some((row) => row.regressed) ? 'breach' : 'ok';
  return { status, threshold, minimumRounds, rows, incompatible, unmeasured, unbaselined };
}

function percent(ratio) {
  const change = (ratio - 1) * 100;
  return `${change >= 0 ? '+' : ''}${change.toFixed(1)} %`;
}

function rate(value, unit) {
  return `${Math.round(value).toLocaleString('en-US')} ${unit}/s`;
}

function environmentLine(label, environment) {
  const machine = environment.machine ?? {};
  return (
    `- **${label}:** ${environment.runtime ?? '?'} ${environment.runtimeVersion ?? '?'}, `
    + `${machine.cpu ?? 'unknown CPU'} × ${machine.cores ?? '?'}, ${machine.platform ?? '?'}, `
    + `commit \`${environment.commit ?? '?'}\`, ${environment.date ?? '?'}, `
    + `calibration ${Math.round(environment.calibrationOpsPerSec).toLocaleString('en-US')} op/s`
  );
}

/** The issue title for a result — the count is in it so a list view says how bad. */
export function titleOf(result) {
  const regressed = result.rows.filter((row) => row.regressed).length;
  return `${ISSUE_TITLE_PREFIX} ${regressed} case(s) slower by more than ${Math.round(result.threshold * 100)} %`;
}

/** The Markdown body: what was compared, what regressed, what could not be compared. */
export function buildReport(result, context = {}) {
  const lines = ['## Nightly benchmark comparison', ''];
  if (context.runUrl) lines.push(`Run: ${context.runUrl}`, '');
  if (result.status === 'no-baseline') {
    lines.push(
      "No baseline is committed under `benchmarks/baselines/`, so nothing was compared.  Tonight's measurement is in the",
      "run's artifact.  Baselines are produced on the reference machine as part of cutting a release — see",
      '`benchmarks/README.md`, "Baselines".',
    );
    return `${lines.join('\n')}\n`;
  }
  if (context.baselineEnvironment) lines.push(environmentLine('baseline', context.baselineEnvironment));
  if (context.currentEnvironment) lines.push(environmentLine('tonight', context.currentEnvironment));
  lines.push(
    '',
    `A case regresses when its calibration-normalised throughput fell by more than ${Math.round(result.threshold * 100)} % `
      + `in the median of at least ${result.minimumRounds} rounds.  p99 is shown, never judged.`,
    '',
  );
  const regressed = result.rows.filter((row) => row.regressed);
  if (regressed.length === 0) {
    lines.push(`**No regression.**  ${result.rows.length} case(s) compared.`);
  } else {
    lines.push(`**${regressed.length} of ${result.rows.length} case(s) regressed.**`, '');
    lines.push('| suite | case | baseline | tonight | normalised change | rounds | p99 baseline → tonight |');
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | --- |');
    for (const row of regressed.sort((a, b) => a.ratio - b.ratio)) {
      lines.push(
        `| \`${row.suite}\` | ${row.name} | ${rate(row.baselineOpsPerSec, row.unit)} | ${rate(row.currentOpsPerSec, row.unit)} `
          + `| ${percent(row.ratio)} | ${row.rounds} | ${(row.baselineP99Ns / 1e6).toFixed(2)} ms → ${(row.currentP99Ns / 1e6).toFixed(2)} ms |`,
      );
    }
  }
  if (result.incompatible.length > 0) {
    lines.push(
      '',
      `**${result.incompatible.length} case(s) changed their workload** (iterations, warmup or batch size) and need a`
        + ' refreshed baseline before they can be compared:',
      '',
    );
    for (const { reference } of result.incompatible) lines.push(`- \`${reference.suite}\` — ${reference.name}`);
  }
  if (result.unmeasured.length > 0) {
    lines.push(
      '',
      `**${result.unmeasured.length} baselined case(s) were not measured tonight** — a suite failed, or a case was`
        + ' renamed or removed:',
      '',
    );
    for (const reference of result.unmeasured) lines.push(`- \`${reference.suite}\` — ${reference.name}`);
  }
  if (result.unbaselined.length > 0) {
    lines.push('', `${result.unbaselined.length} case(s) measured tonight have no baseline yet; the next refresh adds them.`);
  }
  return `${lines.join('\n')}\n`;
}

/** Every `*.json` under `directory`, recursively, as parsed documents. */
export function readBaselines(directory) {
  if (!existsSync(directory)) return [];
  const out = [];
  // The directory entries carry their own type, so no separate stat call can
  // race the read (CodeQL js/file-system-race).
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) out.push(...readBaselines(path));
    else if (entry.name.endsWith('.json')) out.push(assertDocument(JSON.parse(readFileSync(path, 'utf8')), path));
  }
  return out;
}

/** `--name=value` arguments into a record. */
export function parseArguments(argv) {
  const out = {};
  for (const argument of argv) {
    const match = /^--([\w-]+)=(.*)$/.exec(argument);
    if (match) out[match[1]] = match[2];
  }
  return out;
}

function main(argv) {
  const args = parseArguments(argv);
  if (!args.baselines || !args.current || !args.out) {
    throw new Error(
      'usage: --baselines=<dir> --current=<file> --out=<file> [--threshold=0.25] [--minimum-rounds=3] [--run-url=<url>]',
    );
  }
  const baselines = readBaselines(args.baselines);
  const current = assertDocument(JSON.parse(readFileSync(args.current, 'utf8')), args.current);
  const result = compare(baselines, current, {
    threshold: args.threshold === undefined ? undefined : Number(args.threshold),
    minimumRounds: args['minimum-rounds'] === undefined ? undefined : Number(args['minimum-rounds']),
  });
  writeFileSync(
    args.out,
    buildReport(result, {
      runUrl: args['run-url'],
      baselineEnvironment: baselines[0]?.environment,
      currentEnvironment: current.environment,
    }),
  );
  console.log(`status=${result.status}`);
  console.log(`title=${titleOf(result)}`);
}

// `import.meta.main`, like the sibling scripts: a test imports the exported
// half without running the driver.
if (import.meta.main) main(process.argv.slice(2));
