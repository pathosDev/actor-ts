/**
 * `node --import` hook for `fastify-free-probe.mjs` (#413): an in-thread
 * resolve hook (`module.registerHooks`, Node >= 22.15) that records that
 * `fastify` was asked for — by `import` or `require` alike — and resolves it
 * as Node would have.
 */
import { registerHooks } from 'node:module';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === 'fastify' || specifier.startsWith('fastify/')) globalThis.__actorTsFastifyResolved = true;
    return nextResolve(specifier, context);
  },
});
