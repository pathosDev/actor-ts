/**
 * #1897 — a bound HTTP server goes down with its system.
 *
 * The unbind was registered only as a coordinated-shutdown task, and a plain
 * `terminate()` does not run the pipeline unless
 * `run-by-actor-system-terminate` says so.  So after `terminate()` resolved
 * the listener stayed open: it went on answering requests with handlers whose
 * actors were gone, and its socket kept the process alive — which is how it
 * was found, as a Bun process that never exited.  The runtime was incidental.
 *
 * Asserted per backend, by the one thing a client can observe: whether the
 * port still answers after `terminate()`.
 */
import { describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { CoordinatedShutdownId, Phases } from '../../../src/CoordinatedShutdown.js';
import { ExpressBackend } from '../../../src/http/backend/ExpressBackend.js';
import { FastifyBackend } from '../../../src/http/backend/FastifyBackend.js';
import { HonoBackend } from '../../../src/http/backend/HonoBackend.js';
import { NativeHttpBackend } from '../../../src/http/backend/NativeHttpBackend.js';
import { NativeHttpBackendOptions } from '../../../src/http/backend/NativeHttpBackendOptions.js';
import type { HttpServerBackend } from '../../../src/http/backend/HttpServerBackend.js';
import { HttpExtensionId } from '../../../src/http/HttpExtension.js';
import { complete, get, path } from '../../../src/http/Route.js';
import { Status } from '../../../src/http/Types.js';
import { NoopLogger } from '../../../src/Logger.js';

const routes = path(
  'alive',
  get(() => complete(Status.OK, 'yes')),
);

async function answers(port: number): Promise<boolean> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/alive`, { signal: AbortSignal.timeout(1_000) });
    await response.text();
    return true;
  } catch {
    return false;
  }
}

function newSystem(name: string): ActorSystem {
  return ActorSystem.create(name, ActorSystemOptions.create().withLogger(new NoopLogger()));
}

const BACKENDS: ReadonlyArray<readonly [string, () => HttpServerBackend]> = [
  ['fastify', () => new FastifyBackend()],
  ['express', () => new ExpressBackend()],
  ['hono', () => new HonoBackend()],
  ['native', () => new NativeHttpBackend()],
  ['native (runtime listener)', () => new NativeHttpBackend(NativeHttpBackendOptions.create().withListener('runtime'))],
];

describe('terminate() unbinds the HTTP servers the system bound (#1897)', () => {
  test.each(BACKENDS)('%s: the port stops answering once terminate() resolves', async (name, backend) => {
    const system = newSystem(`unbind-on-terminate-${name}`);
    const binding = await system.extension(HttpExtensionId).newServerAt('127.0.0.1', 0).useBackend(backend()).bind(routes);
    expect(await answers(binding.port)).toBe(true);

    await system.terminate();

    expect(await answers(binding.port)).toBe(false);
  });

  test('an unbind already done is not repeated, and terminate() still resolves', async () => {
    const system = newSystem('unbind-before-terminate');
    const binding = await system.extension(HttpExtensionId).newServerAt('127.0.0.1', 0).bind(routes);
    await binding.unbind();
    await system.terminate();
    expect(await answers(binding.port)).toBe(false);
  });

  test('under the pipeline it is the same one unbind — the service-unbind task is gone afterwards', async () => {
    const system = newSystem('unbind-pipeline');
    const binding = await system.extension(HttpExtensionId).newServerAt('127.0.0.1', 0).bind(routes);
    await system.terminate({ runCoordinatedShutdown: true });
    expect(await answers(binding.port)).toBe(false);
    const shutdown = system.extension(CoordinatedShutdownId);
    expect(shutdown.removeTask(Phases.ServiceUnbind, `http-unbind-${binding.host}:${binding.port}`)).toBe(false);
  });
});
