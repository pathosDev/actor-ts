/**
 * DevTools served under a mount prefix, on every HTTP backend actor-ts ships.
 *
 * `DevTools.mount` hands back routes for a server it never sees, so the only
 * place its prefix behaviour can be checked is a real server with the routes
 * under `path('devtools', …)`.  Two things broke there in 0.19.1 and neither
 * showed at the root, which is all `attach` exercises:
 *
 *   - `/devtools/` answered 404 — the prefix consumed `devtools`, the bare
 *     slash left over reached the asset wildcard with an empty remainder
 *     (Fastify passes `''`), and `''` was looked up as an asset name;
 *   - the shell opened its socket at the host's root rather than beside
 *     itself — the UI half of that is `devtools-ui/tests/tapUrl.test.ts`, and
 *     the half here is that the socket *is* beside the shell.
 *
 * The embedded bundle is served, not a fake: what a consumer mounts is that
 * bundle, and its asset names are content-hashed, so one is read out of it.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { Config } from '../../../src/config/Config.js';
import { DevTools } from '../../../src/devtools/DevTools.js';
import { DevToolsOptions } from '../../../src/devtools/DevToolsOptions.js';
import { UI_ASSETS } from '../../../src/devtools/generated/UiAssets.js';
import { helloFrame, type DevToolsServerFrame } from '../../../src/devtools/protocol/index.js';
import type { ServerBinding } from '../../../src/http/backend/HttpServerBackend.js';
import { NativeHttpBackend } from '../../../src/http/backend/NativeHttpBackend.js';
import { NativeHttpBackendOptions } from '../../../src/http/backend/NativeHttpBackendOptions.js';
import { HttpExtensionId, type ServerBuilder } from '../../../src/http/HttpExtension.js';
import { path } from '../../../src/http/Route.js';
import { LogLevel, NoopLogger } from '../../../src/Logger.js';

/**
 * By the `actor-ts.http.backend` name the framework builds — except
 * `native-runtime`, the native backend on its `runtime` listener, which is
 * handed over with `useBackend` (see {@link serverAt}).
 */
const BACKENDS = ['fastify', 'express', 'hono', 'native', 'native-runtime'] as const;
type Backend = (typeof BACKENDS)[number];

const live: { binding: ServerBinding | null; system: ActorSystem }[] = [];
afterEach(async () => {
  for (const { binding, system } of live.splice(0)) {
    await binding?.unbind();
    await DevTools.detach(system);
    await system.terminate();
  }
});

function newSystem(backend: Backend, name: string): ActorSystem {
  const hocon = backend === 'native-runtime' ? '' : `actor-ts.http.backend = ${backend}`;
  const systemOptions = ActorSystemOptions.create()
    .withLogger(new NoopLogger())
    .withLogLevel(LogLevel.Off)
    .withConfig(Config.parseString(hocon));
  const system = ActorSystem.create(name, systemOptions);
  live.push({ binding: null, system });
  return system;
}

function serverAt(system: ActorSystem, backend: Backend): ServerBuilder {
  const server = system.extension(HttpExtensionId).newServerAt('127.0.0.1', 0);
  return backend === 'native-runtime'
    ? server.useBackend(new NativeHttpBackend(NativeHttpBackendOptions.create().withListener('runtime')))
    : server;
}

/** Mount DevTools under `/devtools` in a server of the given backend; its base URL. */
async function mountUnderPrefix(backend: Backend): Promise<string> {
  const system = newSystem(backend, 'devtools-under-prefix');
  const devtoolsOptions = DevToolsOptions.create().withAllowUngatedMount();
  const binding = await serverAt(system, backend).bind(path('devtools', DevTools.mount(system, devtoolsOptions)));
  live[live.length - 1] = { binding, system };
  return `http://127.0.0.1:${binding.port}`;
}

/** The content-hashed shell entry, as the build named it. */
const MAIN_SCRIPT = UI_ASSETS.map((asset) => asset.path).find((name) => /^main-[A-Za-z0-9_-]+[.]js$/.test(name))!;

/** Open the tap at `socketUrl`, say hello, and return the first frame. */
async function greet(socketUrl: string): Promise<DevToolsServerFrame> {
  const socket = new WebSocket(socketUrl);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve());
      socket.addEventListener('error', () => reject(new Error(`websocket failed to open at ${socketUrl}`)));
    });
    const frame = new Promise<DevToolsServerFrame>((resolve) => {
      socket.addEventListener('message', (event) => resolve(JSON.parse(String(event.data)) as DevToolsServerFrame));
    });
    socket.send(JSON.stringify(helloFrame('prefix-test')));
    return await frame;
  } finally {
    socket.close();
  }
}

/** The served shell is the embedded `index.html`, whatever URL reached it. */
async function expectShell(response: Response): Promise<void> {
  expect(response.status).toBe(200);
  expect(response.headers.get('content-type')).toContain('text/html');
  expect(await response.text()).toContain('<devtools-root>');
}

describe.each(BACKENDS)('DevTools.mount under /devtools on %s', (backend) => {
  test('redirects /devtools to /devtools/', async () => {
    const url = await mountUnderPrefix(backend);
    const response = await fetch(`${url}/devtools`, { redirect: 'manual' });
    expect(response.status).toBe(301);
    expect(response.headers.get('location')).toBe('/devtools/');
  });

  test('serves the shell at /devtools/', async () => {
    const url = await mountUnderPrefix(backend);
    await expectShell(await fetch(`${url}/devtools/`));
  });

  test('serves the shell by name and an asset beside it', async () => {
    const url = await mountUnderPrefix(backend);
    await expectShell(await fetch(`${url}/devtools/index.html`));
    const script = await fetch(`${url}/devtools/${MAIN_SCRIPT}`);
    expect(script.status).toBe(200);
    expect(script.headers.get('content-type')).toContain('javascript');
  });

  test('404s a name the bundle does not carry', async () => {
    const url = await mountUnderPrefix(backend);
    const response = await fetch(`${url}/devtools/no-such-asset.js`);
    expect(response.status).toBe(404);
  });

  test('upgrades the tap socket beside the shell, at /devtools/api/ws', async () => {
    const url = await mountUnderPrefix(backend);
    const frame = await greet(`${url.replace(/^http/, 'ws')}/devtools/api/ws`);
    expect(frame.kind).toBe('welcome');
  });
});

describe.each(BACKENDS.filter((backend) => backend !== 'native-runtime'))('DevTools.attach at the root on %s', (backend) => {
  test('serves the shell at /, an asset, and the tap at /api/ws', async () => {
    const system = newSystem(backend, 'devtools-at-root');
    const devtools = await DevTools.attach(system, { port: 0, host: '127.0.0.1' });
    await expectShell(await fetch(`${devtools.url}/`));
    await expectShell(await fetch(`${devtools.url}/index.html`));
    expect((await fetch(`${devtools.url}/${MAIN_SCRIPT}`)).status).toBe(200);
    expect((await fetch(`${devtools.url}/no-such-asset.js`)).status).toBe(404);
    const frame = await greet(`${devtools.url.replace(/^http/, 'ws')}/api/ws`);
    expect(frame.kind).toBe('welcome');
  });
});
