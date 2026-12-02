/**
 * What `fastify-import-map.json` resolves `fastify` to on Deno (#413): a
 * stand-in that records it was loaded.  Deno has no resolve hook, so the
 * import map is the hook.
 */
globalThis.__actorTsFastifyResolved = true;

export default function fastify() {
  throw new Error('fastify stand-in: the probe records a load and serves nothing');
}
