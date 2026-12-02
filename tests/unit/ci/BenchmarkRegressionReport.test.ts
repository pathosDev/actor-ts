/**
 * The nightly benchmark comparison (#528): baselines aggregated from rounds,
 * compared relative to each machine's calibration, a breach only when the
 * median of enough rounds says so — and never a failed run.
 *
 * `benchmarks-nightly.yml` measures the suite on a hosted runner and sets it
 * against baselines produced on a reference machine.  Everything with
 * judgement in it lives in `scripts/benchmark-regression-report.mjs`, so that
 * is what these cases pin; the last describe runs the script as the workflow
 * does, because "no baseline is not a failure" is a property of the process.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  aggregateRounds,
  assertDocument,
  BENCHMARK_DOCUMENT_SCHEMA_VERSION,
  buildReport,
  compare,
  ISSUE_TITLE_PREFIX,
  median,
  titleOf,
  type BenchmarkDocument,
  type BenchmarkEnvironment,
  type RecordedCase,
} from '../../../scripts/benchmark-regression-report.mjs';

const SCRIPT = resolve(import.meta.dir, '../../../scripts/benchmark-regression-report.mjs');

function line(overrides: Partial<RecordedCase> = {}): RecordedCase {
  return {
    suite: 'single-node/tell-throughput.ts',
    group: 'single-node · tell-throughput',
    name: 'batch=1k',
    unit: 'msg',
    iterations: 100,
    warmupIterations: 10,
    opsPerIteration: 1_000,
    opsPerSec: 1_000_000,
    perOpNs: 1_000,
    p50Ns: 900_000,
    p99Ns: 2_000_000,
    ...overrides,
  };
}

function environment(calibrationOpsPerSec: number): BenchmarkEnvironment {
  return {
    runtime: 'bun',
    runtimeVersion: '1.4.4',
    machine: { cpu: 'test cpu', cores: 4, memoryBytes: 8e9, platform: 'linux', release: '6', arch: 'x64' },
    actorTsVersion: '0.0.0',
    commit: 'abc',
    date: '2026-12-02T00:00:00.000Z',
    rounds: 3,
    calibrationOpsPerSec,
  };
}

/** A document of one case, measured over the given per-round throughputs. */
function documentOf(
  rounds: ReadonlyArray<number>,
  calibration: number,
  overrides: Partial<RecordedCase> = {},
): BenchmarkDocument {
  return {
    schemaVersion: BENCHMARK_DOCUMENT_SCHEMA_VERSION,
    environment: environment(calibration),
    cases: aggregateRounds(rounds.map((opsPerSec) => [line({ ...overrides, opsPerSec })])),
  };
}

describe('aggregateRounds', () => {
  test('a case becomes the median of each figure, with its rounds kept', () => {
    const [aggregated] = aggregateRounds([
      [line({ opsPerSec: 100, p99Ns: 9 })],
      [line({ opsPerSec: 300, p99Ns: 1 })],
      [line({ opsPerSec: 200, p99Ns: 5 })],
    ]);

    expect(aggregated!.opsPerSec).toBe(200);
    expect(aggregated!.p99Ns).toBe(5);
    expect(aggregated!.rounds).toBe(3);
    expect(aggregated!.opsPerSecRounds).toEqual([100, 300, 200]);
    expect(aggregated!.warmupIterations).toBe(10);
  });

  test('a case missing from a round — its suite failed there — carries fewer rounds', () => {
    const cases = aggregateRounds([[line(), line({ name: 'other' })], [line()]]);

    expect(cases.find((row) => row.name === 'other')!.rounds).toBe(1);
    expect(cases.find((row) => row.name === 'batch=1k')!.rounds).toBe(2);
  });

  test('the median of an even list is the mean of the middle two', () => {
    expect(median([4, 1, 3, 2])).toBe(2.5);
    expect(() => median([])).toThrow();
  });
});

describe('compare', () => {
  test('no baseline is its own status, not a pass and not a breach', () => {
    expect(compare([], documentOf([1, 1, 1], 1)).status).toBe('no-baseline');
  });

  test('a case 40 % slower in every round is a breach', () => {
    const result = compare([documentOf([1_000_000], 100)], documentOf([600_000, 590_000, 610_000], 100));

    expect(result.status).toBe('breach');
    expect(result.rows[0]!.regressed).toBe(true);
    expect(result.rows[0]!.ratio).toBeCloseTo(0.6, 5);
  });

  test('one slow round out of three is noise, not a regression', () => {
    const result = compare([documentOf([1_000_000], 100)], documentOf([500_000, 980_000, 1_010_000], 100));

    expect(result.status).toBe('ok');
    expect(result.rows[0]!.ratio).toBeCloseTo(0.98, 5);
  });

  test('a slower machine is not a regression: throughput is read against its calibration', () => {
    // Half the throughput on a machine that runs the calibration at half the speed.
    const result = compare([documentOf([1_000_000], 200)], documentOf([500_000, 500_000, 500_000], 100));

    expect(result.status).toBe('ok');
    expect(result.rows[0]!.ratio).toBeCloseTo(1, 5);
  });

  test('a faster machine does not hide a regression either', () => {
    const result = compare([documentOf([1_000_000], 100)], documentOf([1_000_000, 1_000_000, 1_000_000], 200));

    expect(result.status).toBe('breach');
    expect(result.rows[0]!.ratio).toBeCloseTo(0.5, 5);
  });

  test('fewer rounds than the minimum cannot breach, however slow', () => {
    const result = compare([documentOf([1_000_000], 100)], documentOf([100_000, 100_000], 100));

    expect(result.status).toBe('ok');
    expect(result.rows[0]!.regressed).toBe(false);
    expect(compare([documentOf([1_000_000], 100)], documentOf([100_000, 100_000], 100), { minimumRounds: 2 }).status).toBe(
      'breach',
    );
  });

  test('the threshold is a strict bound: exactly 25 % slower is not more than 25 %', () => {
    expect(compare([documentOf([1_000], 1)], documentOf([750, 750, 750], 1)).status).toBe('ok');
    expect(compare([documentOf([1_000], 1)], documentOf([749, 749, 749], 1)).status).toBe('breach');
  });

  test('a changed workload is listed for a refresh and never compared', () => {
    const result = compare([documentOf([1_000_000], 100)], documentOf([1, 1, 1], 100, { warmupIterations: 50 }));

    expect(result.status).toBe('ok');
    expect(result.rows).toEqual([]);
    expect(result.incompatible).toHaveLength(1);
  });

  test('a baselined case not measured tonight, and a new one, are both reported', () => {
    const baseline = documentOf([1_000], 1);
    const tonight = documentOf([1_000, 1_000, 1_000], 1, { name: 'renamed' });
    const result = compare([baseline], tonight);

    expect(result.unmeasured.map((row) => row.name)).toEqual(['batch=1k']);
    expect(result.unbaselined.map((row) => row.name)).toEqual(['renamed']);
  });
});

describe('the report', () => {
  test('a breach names the case, its change and its title prefix', () => {
    const result = compare([documentOf([1_000_000], 100)], documentOf([600_000, 600_000, 600_000], 100));
    const body = buildReport(result, { runUrl: 'https://example.invalid/run/1' });

    expect(titleOf(result)).toStartWith(ISSUE_TITLE_PREFIX);
    expect(titleOf(result)).toContain('1 case(s)');
    expect(body).toContain('**1 of 1 case(s) regressed.**');
    expect(body).toContain('-40.0 %');
    expect(body).toContain('https://example.invalid/run/1');
  });

  test('no baseline says where baselines come from', () => {
    expect(buildReport(compare([], documentOf([1], 1)))).toContain('Baselines are produced on the reference machine');
  });

  test('a document of another schema version is refused', () => {
    expect(() => assertDocument({ schemaVersion: 99, environment: environment(1), cases: [] }, 'x.json')).toThrow(
      'schemaVersion 99',
    );
    expect(() => assertDocument({ schemaVersion: 1, environment: environment(0), cases: [] }, 'x.json')).toThrow(
      'calibrationOpsPerSec',
    );
  });
});

describe('the script, run as the workflow runs it', () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
  });

  function scratch(): string {
    const directory = mkdtempSync(join(tmpdir(), 'benchmark-report-'));
    directories.push(directory);
    return directory;
  }

  function run(...args: string[]) {
    return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  }

  test('no baseline directory reports no-baseline and exits 0', () => {
    const directory = scratch();
    writeFileSync(join(directory, 'current.json'), JSON.stringify(documentOf([1, 1, 1], 1)));

    const result = run(
      `--baselines=${join(directory, 'missing')}`,
      `--current=${join(directory, 'current.json')}`,
      `--out=${join(directory, 'body.md')}`,
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('status=no-baseline');
    expect(readFileSync(join(directory, 'body.md'), 'utf8')).toContain('No baseline is committed');
  });

  test('a breach exits 0 too — it files an issue, it does not fail a run', () => {
    const directory = scratch();
    mkdirSync(join(directory, 'baselines', 'single-node'), { recursive: true });
    writeFileSync(
      join(directory, 'baselines', 'single-node', 'tell-throughput.json'),
      JSON.stringify(documentOf([1_000_000], 100)),
    );
    writeFileSync(join(directory, 'current.json'), JSON.stringify(documentOf([500_000, 500_000, 500_000], 100)));

    const result = run(
      `--baselines=${join(directory, 'baselines')}`,
      `--current=${join(directory, 'current.json')}`,
      `--out=${join(directory, 'body.md')}`,
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('status=breach');
    expect(result.stdout).toContain(`title=${ISSUE_TITLE_PREFIX}`);
  });
});
