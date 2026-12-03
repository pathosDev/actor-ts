/**
 * #1172 — cluster TLS material is rotated without a restart.
 *
 * The transport captured `cert`, `key` and `ca` once, at construction, so an
 * operator who replaced expiring files on disk changed nothing: the node kept
 * serving the old certificate until peers refused it at expiry.  Now
 * `TcpTransport.reloadTls` swaps the material new handshakes use — in place on
 * Node, by listening again on the same port on Bun and Deno — and
 * `Cluster.reloadTls()` re-reads the `actor-ts.remote.tls` files.
 *
 * Pinned by the certificate a fresh handshake presents: the rotation fixtures
 * are two leaves of one test CA that differ only in their common name.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { connect, type TLSSocket } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { Cluster } from '../../../src/cluster/Cluster.js';
import { ClusterOptions } from '../../../src/cluster/ClusterOptions.js';
import { NodeAddress } from '../../../src/cluster/NodeAddress.js';
import { InMemoryTransport, TcpTransport } from '../../../src/cluster/Transport.js';
import { Config } from '../../../src/config/Config.js';
import { NoopLogger } from '../../../src/Logger.js';
import { BunTcpBackend } from '../../../src/runtime/tcp/BunTcpBackend.js';
import type { TcpBackend, TlsTransportOptionsType } from '../../../src/runtime/tcp/index.js';
import { awaitCondition } from '../../util/AwaitCondition.js';

const HOST = '127.0.0.1';
const fixture = (name: string): string => fileURLToPath(new URL(`../../fixtures/tls-rotation/${name}`, import.meta.url));
const CA = readFileSync(fixture('rotation-ca.pem'), 'utf8');
const material = (leaf: 'first' | 'second'): TlsTransportOptionsType => ({
  cert: readFileSync(fixture(`${leaf}-cert.pem`), 'utf8'),
  key: readFileSync(fixture(`${leaf}-key.pem`), 'utf8'),
  ca: CA,
  serverName: 'localhost',
  requestClientCert: false,
});

const transports: TcpTransport[] = [];
const systems: ActorSystem[] = [];
const sockets: TLSSocket[] = [];
const directories: string[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const transport of transports.splice(0)) await transport.shutdown();
  for (const system of systems.splice(0)) await system.terminate();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** One free loopback port from the OS, released before the transport binds it. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, HOST, () => {
      const { port } = probe.address() as { port: number };
      probe.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}

async function startTransport(tls: TlsTransportOptionsType | null): Promise<{ transport: TcpTransport; port: number }> {
  const port = await freePort();
  const transport = new TcpTransport(new NodeAddress('rotation', HOST, port, 'run-1'), new NoopLogger(), {
    tls,
    bindHost: HOST,
    bindPort: port,
  });
  transports.push(transport);
  await transport.start();
  return { transport, port };
}

/** Handshake with the listener, verifying it against the test CA; the common name it presented. */
function presentedName(port: number): Promise<{ name: string; socket: TLSSocket }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: HOST, port, ca: CA, servername: 'localhost' }, () => {
      resolve({ name: String(socket.getPeerCertificate().subject?.CN), socket });
    });
    sockets.push(socket);
    socket.once('error', reject);
  });
}

describe('TcpTransport.reloadTls (#1172)', () => {
  test('a new handshake presents the new certificate, and an open connection stays open', async () => {
    const { transport, port } = await startTransport(material('first'));
    const before = await presentedName(port);
    expect(before.name).toBe('first');
    let closedEarly = false;
    before.socket.once('close', () => {
      closedEarly = true;
    });

    await transport.reloadTls(material('second'));

    expect((await presentedName(port)).name).toBe('second');
    // The connection made before the reload kept its session.
    expect(closedEarly).toBe(false);
    expect(before.socket.writable).toBe(true);
  });

  test('a plaintext transport refuses, because TLS is chosen at start', async () => {
    const { transport } = await startTransport(null);
    await expect(transport.reloadTls(material('second'))).rejects.toThrow(/runs plaintext/);
  });

  test('a reload that would change the client-certificate policy is refused and the old material stays', async () => {
    const { transport, port } = await startTransport(material('first'));
    const demanding = { ...material('second'), requestClientCert: true };
    await expect(transport.reloadTls(demanding)).rejects.toThrow(/not that policy/);
    expect((await presentedName(port)).name).toBe('first');
  });

  test('a certificate without its key is refused before anything is swapped', async () => {
    const { transport, port } = await startTransport(material('first'));
    const { key: _key, ...withoutKey } = material('second');
    await expect(transport.reloadTls(withoutKey)).rejects.toThrow();
    expect((await presentedName(port)).name).toBe('first');
  });
});

describe('on Bun, a TLS listener is the node:tls server (#1172)', () => {
  /**
   * `Bun.listen` cannot rotate: its `reload({ tls })` keeps the old
   * certificate, and replacing the listener closed the accepted connections
   * on Linux under Bun 1.4.2 while leaving them open on Windows under 1.4.4 —
   * so the end-to-end case above passed locally and failed in CI.  Which
   * server a TLS listener runs on is checked here directly, on every platform.
   */
  type ListenCall = Parameters<TcpBackend['listen']>[0];
  const recordingSecureListener = (): { calls: ListenCall[]; backend: Pick<TcpBackend, 'listen'> } => {
    const calls: ListenCall[] = [];
    return {
      calls,
      backend: {
        listen: async (options) => {
          calls.push(options);
          return { port: 1, close: () => {}, reloadTls: () => {} };
        },
      },
    };
  };
  const handlers = { onOpen: () => {}, onData: () => {}, onClose: () => {}, onError: () => {} };

  test('a TLS listen goes to the node:tls backend, and its listener can reload', async () => {
    const secure = recordingSecureListener();
    const backend = new BunTcpBackend(undefined, secure.backend);
    const listener = await backend.listen({ host: HOST, port: 0, tls: material('first'), handlers });
    expect(secure.calls).toHaveLength(1);
    expect(listener.reloadTls).toBeDefined();
  });

  test('a plaintext listen stays on Bun.listen', async () => {
    const secure = recordingSecureListener();
    const backend = new BunTcpBackend(undefined, secure.backend);
    const listener = await backend.listen({ host: HOST, port: 0, handlers });
    try {
      expect(secure.calls).toHaveLength(0);
      expect(listener.port).toBeGreaterThan(0);
    } finally {
      await listener.close();
    }
  });

  // Before Bun 1.4.3, `setSecureContext` on a listening server is accepted and
  // ignored; a rotation must say it cannot happen rather than report success.
  test('on a Bun older than 1.4.3 a rotation is refused, naming the version', async () => {
    const secure = recordingSecureListener();
    const backend = new BunTcpBackend(undefined, secure.backend, '1.4.2');
    const listener = await backend.listen({ host: HOST, port: 0, tls: material('first'), handlers });
    expect(() => listener.reloadTls?.(material('second'))).toThrow(/Bun 1\.4\.2 cannot replace .* from Bun 1\.4\.3 on/);
  });

  test('from Bun 1.4.3 on, the rotation reaches the node:tls listener', async () => {
    for (const version of ['1.4.3', '1.4.4', '1.5.0', '2.0.0-canary.1']) {
      let reloaded = 0;
      const secure: Pick<TcpBackend, 'listen'> = {
        listen: async () => ({
          port: 1,
          close: () => {},
          reloadTls: () => {
            reloaded++;
          },
        }),
      };
      const listener = await new BunTcpBackend(undefined, secure, version).listen({
        host: HOST,
        port: 0,
        tls: material('first'),
        handlers,
      });
      listener.reloadTls?.(material('second'));
      expect(reloaded).toBe(1);
    }
  });
});

describe('Cluster.reloadTls (#1172)', () => {
  test('without an argument it re-reads the actor-ts.remote.tls files an operator rotated', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'actor-ts-tls-rotation-'));
    directories.push(directory);
    const certFile = join(directory, 'node-cert.pem');
    const keyFile = join(directory, 'node-key.pem');
    const caFile = join(directory, 'ca.pem');
    copyFileSync(fixture('first-cert.pem'), certFile);
    copyFileSync(fixture('first-key.pem'), keyFile);
    copyFileSync(fixture('rotation-ca.pem'), caFile);
    const config = Config.parseString(`actor-ts.remote.tls {
      enabled = on
      cert-file = ${JSON.stringify(certFile)}
      key-file = ${JSON.stringify(keyFile)}
      ca-file = ${JSON.stringify(caFile)}
      request-client-cert = off
      server-name = "localhost"
    }`);
    const system = ActorSystem.create(
      'rotation-files',
      ActorSystemOptions.create().withLogger(new NoopLogger()).withConfig(config),
    );
    systems.push(system);
    const port = await freePort();
    const cluster = await Cluster.join(system, ClusterOptions.create().withHost(HOST).withPort(port));
    await awaitCondition(() => cluster.upMembers().length === 1, { label: 'the node is up', timeoutMs: 5_000 });
    expect((await presentedName(port)).name).toBe('first');

    copyFileSync(fixture('second-cert.pem'), certFile);
    copyFileSync(fixture('second-key.pem'), keyFile);
    await cluster.reloadTls();

    expect((await presentedName(port)).name).toBe('second');
    await cluster.leave();
  }, 15_000);

  test('a cluster whose transport runs no TLS refuses, naming the transport', async () => {
    const system = ActorSystem.create('rotation-in-memory', ActorSystemOptions.create().withLogger(new NoopLogger()));
    systems.push(system);
    const transport = new InMemoryTransport(new NodeAddress('rotation-in-memory', 'h', 57_431));
    const cluster = await Cluster.join(system, ClusterOptions.create().withHost('h').withPort(57_431).withTransport(transport));
    await expect(cluster.reloadTls(material('second'))).rejects.toThrow(/InMemoryTransport transport has no TLS material/);
    await expect(cluster.reloadTls()).rejects.toThrow(/no file to re-read/);
    await cluster.leave();
  });
});
