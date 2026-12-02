/**
 * A node that formed through discovery looks again once it is alone, and a
 * tombstoned seed is not re-dialled (#1853).
 *
 * Discovery ran once, at bootstrap, and what it found became the node's
 * seeds — a snapshot.  A node that has lost every peer since re-dialled only
 * those stale seeds and stayed a cluster of one until it was restarted.  Now
 * the redial tick runs a fresh `lookup()` while the node is alone and probes
 * what it finds.  actor-ts never merges two clusters (#1176), so what answers
 * is met as another island: the other side names it at ERROR, and with
 * `down-smaller-island = on` the lone node downs itself into a restart.
 *
 * The redial tick is driven by hand — `redialUnmetSeeds` is what the timer
 * calls — so each case is about what one tick does, not about its cadence.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { Cluster } from '../../../src/cluster/Cluster.js';
import { bootstrapCluster } from '../../../src/cluster/ClusterBootstrap.js';
import { ClusterBootstrapOptions } from '../../../src/cluster/ClusterBootstrapOptions.js';
import { ClusterOptions } from '../../../src/cluster/ClusterOptions.js';
import { Member } from '../../../src/cluster/Member.js';
import { NodeAddress } from '../../../src/cluster/NodeAddress.js';
import type { MemberStatus } from '../../../src/cluster/Protocol.js';
import { InMemoryTransport } from '../../../src/cluster/Transport.js';
import type { SeedProvider } from '../../../src/discovery/index.js';
import { NoopLogger } from '../../../src/Logger.js';
import { awaitCondition } from '../../util/AwaitCondition.js';
import { RecordingLogger } from '../../util/RecordingLogger.js';

const SYSTEM = 'rediscovery';
const HOST = '127.0.0.1';

const systems: ActorSystem[] = [];

afterEach(async () => {
  for (const system of systems.splice(0)) {
    try {
      await system.terminate();
    } catch {
      /* teardown is best-effort */
    }
  }
});

/** The private surface the cases drive: the redial tick and the member map. */
type ClusterInternals = {
  redialUnmetSeeds(): void;
  readonly members: Map<string, Member>;
  readonly seedAddrs: NodeAddress[];
};

const internals = (cluster: Cluster): ClusterInternals => cluster as unknown as ClusterInternals;

/** A one-node cluster of its own, standing for the cluster the lone node lost. */
async function standalone(port: number, logger = new RecordingLogger()): Promise<{ cluster: Cluster; logger: RecordingLogger }> {
  const system = ActorSystem.create(SYSTEM, ActorSystemOptions.create().withLogger(logger));
  systems.push(system);
  const clusterOptions = ClusterOptions.create()
    .withHost(HOST)
    .withPort(port)
    .withSeeds([])
    .withTransport(new InMemoryTransport(new NodeAddress(SYSTEM, HOST, port)));
  const cluster = await Cluster.join(system, clusterOptions);
  await awaitCondition(() => cluster.selfMember()?.status === 'up', { timeoutMs: 4_000, label: 'the cluster formed' });
  return { cluster, logger };
}

/** A node bootstrapped through `provider`, with no static seeds. */
async function bootstrapped(port: number, provider: SeedProvider): Promise<Cluster> {
  const bootstrapOptions = ClusterBootstrapOptions.create(SYSTEM)
    .withHost(HOST)
    .withPort(port)
    .withTransport(new InMemoryTransport(new NodeAddress(SYSTEM, HOST, port)))
    .withDiscovery(provider)
    .withAwaitReady(false)
    .withReceptionist(false)
    .withLogger(new NoopLogger());
  const result = await bootstrapCluster(bootstrapOptions);
  systems.push(result.system);
  await awaitCondition(() => result.cluster.selfMember()?.status === 'up', {
    timeoutMs: 4_000,
    label: 'the bootstrapped node formed its cluster',
  });
  return result.cluster;
}

function stage(cluster: Cluster, address: NodeAddress, status: MemberStatus): void {
  internals(cluster).members.set(address.toString(), new Member(address, status, 1));
}

/** A provider that answered nothing at bootstrap and answers `later` from then on. */
function changingProvider(): { provider: SeedProvider; lookups: () => number; answer: (addresses: NodeAddress[]) => void } {
  let lookups = 0;
  let current: NodeAddress[] = [];
  return {
    provider: {
      lookup: async () => {
        lookups += 1;
        return current;
      },
    },
    lookups: () => lookups,
    answer: (addresses) => {
      current = addresses;
    },
  };
}

/** Every address `cluster` sends a frame to from here on. */
function recordSends(cluster: Cluster): NodeAddress[] {
  const sent: NodeAddress[] = [];
  const transport = (cluster as unknown as { transport: { send(to: NodeAddress, message: unknown): void } }).transport;
  const send = transport.send.bind(transport);
  transport.send = (to, message) => {
    sent.push(to);
    send(to, message);
  };
  return sent;
}

const foreignClusterReported = (logger: RecordingLogger): boolean =>
  logger.records.some((record) => record.level === 'error' && record.message.includes(`a second cluster named "${SYSTEM}"`));

describe('a node bootstrapped through discovery looks again once it is alone (#1853)', () => {
  test('a fresh lookup finds the lost cluster, which meets it as another island', async () => {
    const { logger } = await standalone(43_901);
    const discovery = changingProvider();
    const lone = await bootstrapped(43_902, discovery.provider);
    const atBootstrap = discovery.lookups();

    // The cluster it belonged to is back under an address the boot-time
    // lookup never returned — as restarted pods come back.
    discovery.answer([new NodeAddress(SYSTEM, HOST, 43_901)]);
    internals(lone).redialUnmetSeeds();

    await awaitCondition(() => foreignClusterReported(logger), {
      timeoutMs: 4_000,
      label: "the other cluster heard the lone node's probe",
    });
    expect(discovery.lookups()).toBe(atBootstrap + 1);
  });

  test('a node with a live peer does not look', async () => {
    const discovery = changingProvider();
    const node = await bootstrapped(43_904, discovery.provider);
    const atBootstrap = discovery.lookups();
    stage(node, new NodeAddress(SYSTEM, HOST, 43_905), 'up');

    internals(node).redialUnmetSeeds();

    expect(discovery.lookups()).toBe(atBootstrap);
  });

  test('a node joined with static seeds is given no rediscovery', async () => {
    const discovery = changingProvider();
    const bootstrapOptions = ClusterBootstrapOptions.create(SYSTEM)
      .withHost(HOST)
      .withPort(43_906)
      .withTransport(new InMemoryTransport(new NodeAddress(SYSTEM, HOST, 43_906)))
      .withSeeds([])
      .withDiscovery(discovery.provider)
      .withAwaitReady(false)
      .withReceptionist(false)
      .withLogger(new NoopLogger());
    const result = await bootstrapCluster(bootstrapOptions);
    systems.push(result.system);
    await awaitCondition(() => result.cluster.selfMember()?.status === 'up', { timeoutMs: 4_000, label: 'formed' });

    internals(result.cluster).redialUnmetSeeds();

    expect(discovery.lookups()).toBe(0);
  });

  test('an address discovery returns that this node holds a tombstone of is not probed', async () => {
    const discovery = changingProvider();
    const lone = await bootstrapped(43_908, discovery.provider);
    const tombstoned = new NodeAddress(SYSTEM, HOST, 43_907);
    const unknown = new NodeAddress(SYSTEM, HOST, 43_909);
    stage(lone, tombstoned, 'removed');
    discovery.answer([tombstoned, unknown]);
    const sent = recordSends(lone);

    internals(lone).redialUnmetSeeds();
    // The unknown address is probed in the same step, so once it has been the
    // decision about the tombstoned one has been taken too.
    await awaitCondition(() => sent.some((address) => address.equals(unknown)), {
      timeoutMs: 2_000,
      label: 'the unknown address was probed',
    });

    expect(sent.some((address) => address.equals(tombstoned))).toBe(false);
  });
});

describe('a tombstoned seed is not re-dialled (#1853)', () => {
  test('after both sides downed each other the halves stay apart: no probe goes to the tombstone', async () => {
    const { cluster: node } = await standalone(43_911, new RecordingLogger());
    const seed = new NodeAddress(SYSTEM, HOST, 43_912);
    internals(node).seedAddrs.push(seed);
    stage(node, seed, 'removed');
    const sent = recordSends(node);

    internals(node).redialUnmetSeeds();

    expect(sent.some((address) => address.equals(seed))).toBe(false);
  });

  test('the control: a seed it holds no record of is probed', async () => {
    const { cluster: node } = await standalone(43_913, new RecordingLogger());
    const seed = new NodeAddress(SYSTEM, HOST, 43_914);
    internals(node).seedAddrs.push(seed);
    const sent = recordSends(node);

    internals(node).redialUnmetSeeds();

    expect(sent.some((address) => address.equals(seed))).toBe(true);
  });
});
