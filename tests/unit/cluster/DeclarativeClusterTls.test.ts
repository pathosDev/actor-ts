/**
 * #1854 — TLS for the cluster transport without building one by hand.
 *
 * Before, the transport `Cluster` built was always plaintext (`tls: null`),
 * `actor-ts.remote.tls.enabled` bought only a startup warning saying so
 * (#591), and the way to encrypt the wire was a hand-built `TcpTransport` —
 * the route that produced #941's identity trap, because an injected
 * transport's address was never compared with the one the cluster computed.
 *
 * Pinned here: two nodes reach `up` over TLS both ways — hand-built
 * transports and the declarative option with the repository's test
 * certificates (one-way TLS: the fixture leaf carries `serverAuth` only, so
 * no listener asks for a client certificate) — the HOCON block encrypts the
 * built transport too, certificate files with the switch off are warned
 * about, and the join refuses an injected transport built for another
 * address, or TLS settings set beside one.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { Cluster } from '../../../src/cluster/Cluster.js';
import { ClusterOptions, type ClusterOptionsBuilder } from '../../../src/cluster/ClusterOptions.js';
import { NodeAddress } from '../../../src/cluster/NodeAddress.js';
import { InMemoryTransport, TcpTransport } from '../../../src/cluster/Transport.js';
import { Config, ConfigError } from '../../../src/config/Config.js';
import { ConfigKeys } from '../../../src/config/ConfigKeys.js';
import { NoopLogger } from '../../../src/Logger.js';
import type { TlsTransportOptionsType } from '../../../src/runtime/tcp/index.js';
import { OptionsError } from '../../../src/util/OptionsValidator.js';
import { awaitCondition } from '../../util/AwaitCondition.js';
import { RecordingLogger } from '../../util/RecordingLogger.js';

const HOST = '127.0.0.1';
const fixture = (name: string): string => fileURLToPath(new URL(`../../fixtures/tls/${name}`, import.meta.url));
const CERT_FILE = fixture('localhost-cert.pem');
const KEY_FILE = fixture('localhost-key.pem');
const CA_FILE = fixture('test-ca.pem');
const TLS: TlsTransportOptionsType = {
  cert: readFileSync(CERT_FILE, 'utf8'),
  key: readFileSync(KEY_FILE, 'utf8'),
  ca: readFileSync(CA_FILE, 'utf8'),
  serverName: 'localhost',
  requestClientCert: false,
};

const systems: ActorSystem[] = [];
afterEach(async () => {
  for (const system of systems.splice(0, systems.length)) {
    try {
      await system.terminate();
    } catch {
      /* teardown is best-effort */
    }
  }
});

function newSystem(name: string, options: { log?: RecordingLogger; config?: Config } = {}): ActorSystem {
  let systemOptions = ActorSystemOptions.create().withLogger(options.log ?? new NoopLogger());
  if (options.config !== undefined) systemOptions = systemOptions.withConfig(options.config);
  const system = ActorSystem.create(name, systemOptions);
  systems.push(system);
  return system;
}

function nodeOptions(port: number, seedPort: number | null): ClusterOptionsBuilder {
  return ClusterOptions.create()
    .withHost(HOST)
    .withPort(port)
    .withSeeds(seedPort === null ? [] : [`${HOST}:${seedPort}`]);
}

/** Usage: two nodes formed — `first` sees both up. */
async function awaitTwoUp(first: Cluster): Promise<void> {
  await awaitCondition(() => first.upMembers().length === 2, {
    timeoutMs: 3_500,
    intervalMs: 20,
    label: 'both nodes are up over TLS',
  });
}

/** The TLS settings the transport a cluster built was handed — `null` for plaintext. */
function transportTls(cluster: Cluster): TlsTransportOptionsType | null {
  return (cluster as unknown as { transport: { tls: TlsTransportOptionsType | null } }).transport.tls;
}

describe('cluster TLS (#1854)', () => {
  test('two nodes over hand-built TLS transports both reach up', async () => {
    const name = 'tls-hand-built';
    const clusters: Cluster[] = [];
    for (const [port, seed] of [
      [58451, null],
      [58452, 58451],
    ] as const) {
      const transport = new TcpTransport(new NodeAddress(name, HOST, port), new NoopLogger(), {
        tls: TLS,
        bindHost: HOST,
        bindPort: port,
      });
      const options = nodeOptions(port, seed).withTransport(transport);
      clusters.push(await Cluster.join(newSystem(name), options));
    }
    await awaitTwoUp(clusters[0]!);
  }, 10_000);

  test('two nodes over the declarative option reach up, the transport carrying the TLS', async () => {
    const name = 'tls-declarative';
    const clusters: Cluster[] = [];
    for (const [port, seed] of [
      [58453, null],
      [58454, 58453],
    ] as const) {
      const options = nodeOptions(port, seed).withTls(TLS);
      clusters.push(await Cluster.join(newSystem(name), options));
    }
    await awaitTwoUp(clusters[0]!);
    for (const cluster of clusters) expect(transportTls(cluster)?.cert).toBe(TLS.cert);
  }, 10_000);

  test('the HOCON block encrypts the transport the cluster builds', async () => {
    const config = Config.parseString(`actor-ts.remote.tls {
      enabled = on
      cert-file = ${JSON.stringify(CERT_FILE)}
      key-file = ${JSON.stringify(KEY_FILE)}
      ca-file = ${JSON.stringify(CA_FILE)}
      server-name = "localhost"
      request-client-cert = false
    }`);
    const name = 'tls-hocon';
    const first = await Cluster.join(newSystem(name, { config }), nodeOptions(58455, null));
    await Cluster.join(newSystem(name, { config }), nodeOptions(58456, 58455));
    await awaitTwoUp(first);
    expect(transportTls(first)?.cert).toBe(TLS.cert);
  }, 10_000);

  test('without TLS the built transport stays plaintext, and nothing warns', async () => {
    const log = new RecordingLogger();
    const cluster = await Cluster.join(newSystem('tls-none', { log }), nodeOptions(58457, null));
    expect(transportTls(cluster)).toBeNull();
    expect(log.records.some((record) => record.message.includes('actor-ts.remote.tls'))).toBe(false);
  });

  test('certificate files with the switch off are ignored out loud', async () => {
    const log = new RecordingLogger();
    const config = Config.parseString(`actor-ts.remote.tls { enabled = off, cert-file = ${JSON.stringify(CERT_FILE)} }`);
    const cluster = await Cluster.join(newSystem('tls-files-off', { log, config }), nodeOptions(58458, null));
    expect(transportTls(cluster)).toBeNull();
    const warnings = log.records.filter(
      (record) => record.level === 'warn' && record.message.includes(ConfigKeys.remote.tls.enabled),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain('plaintext');
  });

  test('the switch on without a certificate refuses the join', async () => {
    const config = Config.parseString('actor-ts.remote.tls.enabled = on');
    await expect(Cluster.join(newSystem('tls-no-cert', { config }), nodeOptions(58459, null))).rejects.toThrow(ConfigError);
  });
});

describe('an injected transport (#1854)', () => {
  test('built for another address is refused, naming both', async () => {
    const name = 'tls-mismatch';
    const transport = new InMemoryTransport(new NodeAddress(name, HOST, 58461));
    const options = nodeOptions(58460, null).withTransport(transport);
    let refusal: unknown;
    try {
      await Cluster.join(newSystem(name), options);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(OptionsError);
    expect((refusal as Error).message).toContain(`${name}@${HOST}:58461`);
    expect((refusal as Error).message).toContain(`${name}@${HOST}:58460`);
  });

  test('built for this address is accepted', async () => {
    const name = 'tls-match';
    const transport = new InMemoryTransport(new NodeAddress(name, HOST, 58462));
    const cluster = await Cluster.join(newSystem(name), nodeOptions(58462, null).withTransport(transport));
    expect(cluster.selfAddress.toString()).toBe(`${name}@${HOST}:58462`);
  });

  test.each([
    ['tls', (options: ClusterOptionsBuilder) => options.withTls(TLS)],
    ['requirePeerIdentity', (options: ClusterOptionsBuilder) => options.withRequirePeerIdentity()],
  ] as const)('with %s set beside it is refused — the setting would reach nothing', async (field, set) => {
    const name = `tls-beside-${field}`;
    const transport = new InMemoryTransport(new NodeAddress(name, HOST, 58463));
    const options = set(nodeOptions(58463, null).withTransport(transport));
    await expect(Cluster.join(newSystem(name), options)).rejects.toThrow(new RegExp(field));
  });

  test('a deployment TLS block does not refuse an injected transport', async () => {
    const name = 'tls-file-and-injected';
    const config = Config.parseString(
      `actor-ts.remote.tls { enabled = on, cert-file = ${JSON.stringify(CERT_FILE)}, key-file = ${JSON.stringify(KEY_FILE)} }`,
    );
    const transport = new InMemoryTransport(new NodeAddress(name, HOST, 58464));
    await Cluster.join(newSystem(name, { config }), nodeOptions(58464, null).withTransport(transport));
  });
});
