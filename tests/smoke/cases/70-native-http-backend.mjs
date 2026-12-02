/**
 * Smoke case: the native HTTP backend serves the DSL on each runtime, on both
 * of its listeners (#413).
 *
 * The bun-test suites run the shared HTTP and WebSocket contract against the
 * native backend under Bun only — `Bun.serve` for the runtime listener and
 * Bun's `node:http` for the `node` one.  The runtime listener is a different
 * server on each runtime (`Bun.serve`, `node:http` on Node, `Deno.serve`), and
 * so is the request and response translation in front of it, so the
 * per-runtime question — does each of them route, cap, stream, map errors and
 * upgrade the same way — is this case's.
 *
 * The `node` listener on Deno is the `node:http` shim; what it cannot hold is
 * reported by the binding rather than asserted here.  A WebSocket on the `node`
 * listener needs the optional `ws` peer, and is skipped where it cannot load.
 */
import net from 'node:net';

export const name = 'native http backend';
export const description = 'routes, caps, streams, errors and upgrades on the runtime and node listeners';

const CAP_BYTES = 1024;

export async function run({ actorTs, loadEntry }) {
  const { ActorSystem, ActorSystemOptions, LogLevel, NoopLogger } = actorTs;
  const http = await loadEntry('http');
  const {
    HttpExtensionId,
    NativeHttpBackend,
    NativeHttpBackendOptions,
    HttpError,
    WebsocketServerActor,
    websocket,
    completeJson,
    complete,
    concat,
    get,
    path,
    post,
  } = http;

  class Echo extends WebsocketServerActor {
    onMessage(message) {
      this.reply({ pong: message.n });
    }
  }

  for (const listener of ['runtime', 'node']) {
    const systemOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const system = ActorSystem.create(`smoke-native-${listener}`, systemOptions);
    let binding;
    try {
      const echo = system.spawn(Echo, 'echo');
      const backendOptions = NativeHttpBackendOptions.create().withMaxBodyBytes(CAP_BYTES).withListener(listener);
      const websocketUsable = listener === 'runtime' || (await canLoad('ws'));
      const routes = concat(
        path(
          'items',
          path(
            ':id',
            get((request) => completeJson(200, { id: request.params.id, x: request.query.x, method: request.method })),
          ),
        ),
        path(
          'upload',
          post((request) => completeJson(200, { length: request.body ? request.body.byteLength : 0 })),
        ),
        path(
          'stream',
          get(() => complete(200, streamOf(['alpha-', 'beta-', 'gamma']))),
        ),
        path(
          'boom',
          get(() => {
            throw new Error('leaky detail');
          }),
        ),
        path(
          'teapot',
          get(() => {
            throw new HttpError(418, 'short and stout');
          }),
        ),
        ...(websocketUsable ? [websocket('/ws', echo)] : []),
      );
      binding = await system
        .extension(HttpExtensionId)
        .newServerAt('127.0.0.1', 0)
        .useBackend(new NativeHttpBackend(backendOptions))
        .bind(routes);
      const base = `http://127.0.0.1:${binding.port}`;
      const label = `[${listener} listener]`;

      const item = await fetch(`${base}/items/a%20b?x=1&x=2`);
      assert(item.status === 200, `${label} GET /items answered ${item.status}`);
      assert(item.headers.get('x-content-type-options') === 'nosniff', `${label} the default security header is missing`);
      const itemBody = await item.json();
      assert(itemBody.id === 'a b', `${label} the path parameter was not decoded: ${JSON.stringify(itemBody)}`);
      assert(
        Array.isArray(itemBody.x) && itemBody.x.join(',') === '1,2',
        `${label} a repeated query parameter was not an array: ${JSON.stringify(itemBody)}`,
      );

      const head = await fetch(`${base}/items/7`, { method: 'HEAD' });
      assert(
        head.status === 200 && (await head.text()) === '',
        `${label} HEAD on a GET route answered ${head.status} with a body`,
      );

      const within = await fetch(`${base}/upload`, { method: 'POST', body: 'x'.repeat(100) });
      assert(within.status === 200 && (await within.json()).length === 100, `${label} a body under the cap was not read whole`);

      const over = await fetch(`${base}/upload`, { method: 'POST', body: 'x'.repeat(CAP_BYTES + 1) });
      assert(over.status === 413, `${label} a body over the cap answered ${over.status}, not 413`);
      await over.text();

      const chunkedOutcome = await chunkedOverCap(binding.port);
      assert(chunkedOutcome !== 'never', `${label} a chunked body over the cap that never ends was neither answered nor closed`);

      const streamed = await fetch(`${base}/stream`);
      assert((await streamed.text()) === 'alpha-beta-gamma', `${label} a stream body did not arrive whole`);

      const boom = await fetch(`${base}/boom`);
      const boomBody = await boom.text();
      assert(
        boom.status === 500 && !boomBody.includes('leaky'),
        `${label} an unhandled throw answered ${boom.status} ${boomBody}`,
      );

      const teapot = await fetch(`${base}/teapot`);
      assert(
        teapot.status === 418 && (await teapot.json()).error === 'short and stout',
        `${label} an HttpError lost its status or message`,
      );

      const missing = await fetch(`${base}/nowhere`);
      assert(
        missing.status === 404 && missing.headers.get('x-content-type-options') === 'nosniff',
        `${label} the framework 404 answered ${missing.status}`,
      );
      await missing.text();

      if (websocketUsable && typeof globalThis.WebSocket === 'function') {
        const pong = await websocketRoundTrip(`ws://127.0.0.1:${binding.port}/ws`, 7);
        assert(pong === 7, `${label} the WebSocket round trip answered ${pong}`);
      }
    } finally {
      if (binding) await binding.unbind();
      await system.terminate();
    }
  }
}

function streamOf(parts) {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream({
    async pull(controller) {
      await new Promise((resolve) => setTimeout(resolve, 1));
      if (index >= parts.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(parts[index++]));
    },
  });
}

async function canLoad(specifier) {
  try {
    await import(specifier);
    return true;
  } catch {
    return false;
  }
}

/**
 * Send a chunked body past the cap without its terminating chunk, and report
 * whether the server ended the exchange — an answer or a close — or left it
 * waiting.  Every path destroys the socket, so nothing keeps Deno's loop alive
 * (#1196).
 */
function chunkedOverCap(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    let settled = false;
    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish('never'), 5000);
    socket.on('error', () => finish('closed'));
    socket.on('close', () => finish('closed'));
    socket.on('data', () => finish('response'));
    socket.on('connect', () => {
      socket.write('POST /upload HTTP/1.1\r\nHost: 127.0.0.1\r\nTransfer-Encoding: chunked\r\n\r\n');
      const chunk = 'y'.repeat(512);
      for (let i = 0; i < 4; i++) socket.write(`${chunk.length.toString(16)}\r\n${chunk}\r\n`);
    });
  });
}

function websocketRoundTrip(url, n) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const timer = setTimeout(() => {
      socket.close();
      reject(new Error('no WebSocket reply within 5s'));
    }, 5000);
    socket.onopen = () => socket.send(JSON.stringify({ n }));
    socket.onmessage = (event) => {
      clearTimeout(timer);
      const reply = JSON.parse(String(event.data));
      socket.close();
      resolve(reply.pong);
    };
    socket.onerror = () => {
      clearTimeout(timer);
      reject(new Error('the WebSocket errored'));
    };
  });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
