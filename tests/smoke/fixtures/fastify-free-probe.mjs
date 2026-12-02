/**
 * Child process of smoke case 71 and `FastifyNotLoaded.test.ts` (#413): import
 * the entry points named on the command line, then report whether `fastify`
 * was ever resolved.
 *
 * Each runtime is asked in its own terms.  On Node the parent starts this
 * under a `module.registerHooks` resolve hook (`fastify-resolve-hook-node.mjs`)
 * and on Deno under an import map pointing `fastify` at
 * `fastify-stand-in.mjs`; both set `globalThis.__actorTsFastifyResolved`.  On
 * Bun, whose runtime plugins are not consulted for a package's resolution, the
 * module registry is read directly: `require.cache` holds every file Bun
 * loaded, ESM included.  With `--canary` the probe also imports `fastify`
 * itself, so the parent can prove the method sees a load before it trusts its
 * silence.
 *
 * Prints one line, `FASTIFY_RESOLVED=<true|false>`, and exits 0; a failing
 * import prints the error and exits 1.
 */
const entries = [];
let canary = false;
const argv = globalThis.Deno !== undefined ? globalThis.Deno.args : globalThis.process.argv.slice(2);
for (const argument of argv) {
  if (argument === '--canary') canary = true;
  else entries.push(argument);
}

try {
  for (const entry of entries) await import(entry);
  if (canary) {
    const name = 'fastify';
    await import(name);
  }
} catch (e) {
  console.log(`IMPORT_FAILED ${e?.stack ?? e}`);
  exit(1);
}
// `require` is in scope in Bun's ESM too; the `typeof` keeps Node and Deno,
// where it is not, from throwing.
const moduleFiles = globalThis.Bun !== undefined && typeof require !== 'undefined' ? Object.keys(require.cache) : [];
const loadedOnBun = moduleFiles.some((file) => /[\\/]node_modules[\\/]fastify[\\/]/.test(file));
console.log(`FASTIFY_RESOLVED=${globalThis.__actorTsFastifyResolved === true || loadedOnBun}`);
exit(0);

function exit(code) {
  if (globalThis.Deno !== undefined) globalThis.Deno.exit(code);
  else globalThis.process.exit(code);
}
