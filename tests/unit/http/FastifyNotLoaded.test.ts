import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

/**
 * `fastify` is an optional peer (#413): importing actor-ts — the core, the
 * cluster entry, the HTTP entry with every backend it exports, the testkit —
 * must not load it.  `CoreStaticImports.test.ts` holds the static import graph
 * of the sources; this holds the runtime, in a fresh process, because a lazy
 * `import()` that fires during module evaluation, or a type import that stops
 * being erased, would pass the graph walk and still load the package.
 *
 * The child is `tests/smoke/fixtures/fastify-free-probe.mjs`, which smoke case
 * 71 also runs on Node and Deno against the build; under Bun it reads
 * `require.cache`, which lists every file Bun loaded, ESM included.  The canary
 * run imports `fastify` on purpose and must see it, so a probe that went blind
 * cannot pass the first case.
 */
const repositoryRoot = join(import.meta.dir, '..', '..', '..');
const probe = join(repositoryRoot, 'tests', 'smoke', 'fixtures', 'fastify-free-probe.mjs');
const entry = (path: string): string => join(repositoryRoot, 'src', path);

function probeOutput(...probeArguments: string[]): string {
  const child = Bun.spawnSync({ cmd: [process.execPath, probe, ...probeArguments], cwd: repositoryRoot });
  return new TextDecoder().decode(child.stdout).trim();
}

describe('fastify is not loaded by importing actor-ts (#413)', () => {
  test('the root, cluster, http and testkit entries load without resolving fastify', () => {
    const output = probeOutput(entry('index.ts'), entry('cluster/index.ts'), entry('http/index.ts'), entry('testkit/index.ts'));
    expect(output).toBe('FASTIFY_RESOLVED=false');
  });

  test('the canary: the same probe sees fastify when it is imported', () => {
    expect(probeOutput(entry('index.ts'), '--canary')).toBe('FASTIFY_RESOLVED=true');
  });
});
