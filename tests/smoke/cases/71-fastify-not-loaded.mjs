/**
 * Smoke case: importing actor-ts does not load `fastify` on any runtime (#413).
 *
 * `fastify` is an optional peer since the native backend became the default,
 * so the root entry, the cluster entry and the HTTP entry — which still
 * exports `FastifyBackend` — must load without it.  `FastifyNotLoaded.test.ts`
 * holds that under Bun against the sources; this holds it on the runtime the
 * harness is on, against whatever it imports (the build on Node and Deno).
 *
 * A fresh child per question, since the harness itself has long since loaded
 * everything.  Each runtime is asked in its own terms (see
 * `fixtures/fastify-free-probe.mjs`): a Node resolve hook, a Deno import map,
 * Bun's module registry.  The canary run imports `fastify` on purpose, so a
 * method that went blind on some runtime fails here rather than passing.
 */
import { spawn } from 'node:child_process';

export const name = 'fastify not loaded';
export const description = 'the root, cluster and http entries load without resolving fastify';

const CHILD_TIMEOUT_MS = 30_000;

export async function run({ runtime }) {
  const fromBuild = readEnvironment('ACTOR_TS_SMOKE_USE_DIST') === '1';
  const entry = (subsystem) =>
    new URL(fromBuild ? `../../../dist/${subsystem}index.js` : `../../../src/${subsystem}index.ts`, import.meta.url).href;
  const entries = [entry(''), entry('cluster/'), entry('http/')];

  const clean = await probe(runtime, entries);
  if (clean !== 'FASTIFY_RESOLVED=false') {
    throw new Error(`importing the root, cluster and http entries on ${runtime} resolved fastify: ${clean}`);
  }
  const canary = await probe(runtime, [entry(''), '--canary']);
  if (canary !== 'FASTIFY_RESOLVED=true') {
    throw new Error(
      `the probe did not see an explicit import of fastify on ${runtime} (${canary}) — its silence above proves nothing`,
    );
  }
}

/** Run the probe child under this runtime's hook and return its one line of output. */
function probe(runtime, probeArguments) {
  const fixture = (file) => urlToPath(new URL(`../fixtures/${file}`, import.meta.url));
  const probeScript = fixture('fastify-free-probe.mjs');
  const [command, commandArguments] =
    runtime === 'deno'
      ? [
          globalThis.Deno.execPath(),
          ['run', '-A', `--import-map=${fixture('fastify-import-map.json')}`, probeScript, ...probeArguments],
        ]
      : runtime === 'node'
        ? [
            globalThis.process.execPath,
            [
              '--import',
              new URL('../fixtures/fastify-resolve-hook-node.mjs', import.meta.url).href,
              probeScript,
              ...probeArguments,
            ],
          ]
        : [globalThis.process.execPath, [probeScript, ...probeArguments]];
  return new Promise((resolve, reject) => {
    const child = spawn(command, commandArguments, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    // Every path ends the child: an abandoned one keeps a pipe open and the
    // harness then hangs after its last green line (#1196).
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`the probe child did not finish within ${CHILD_TIMEOUT_MS}ms on ${runtime}: ${stdout} ${stderr}`));
    }, CHILD_TIMEOUT_MS);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) reject(new Error(`the probe child exited ${code} on ${runtime}: ${stdout.trim()} ${stderr.trim()}`));
      else resolve(stdout.trim().split(/\r?\n/).at(-1) ?? '');
    });
  });
}

/** Read an environment variable without assuming which runtime exposes it how. */
function readEnvironment(variable) {
  if (globalThis.Deno !== undefined) return globalThis.Deno.env.get(variable);
  return globalThis.process.env[variable];
}

/** `fileURLToPath` for the one shape this case produces, without a `node:url` import. */
function urlToPath(url) {
  const path = decodeURIComponent(url.pathname);
  // Windows file URLs arrive as `/C:/…`; the leading slash is not part of it.
  return /^\/[A-Za-z]:/.test(path) ? path.slice(1) : path;
}
