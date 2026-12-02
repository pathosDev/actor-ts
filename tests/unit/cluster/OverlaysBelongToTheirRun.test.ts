/**
 * A restarted member's storage identities and configuration facts belong to
 * the run that stated them (#1752).
 *
 * A restart is a new incarnation at the same `host:port`, so both runs'
 * records share one key in the member map.  A peer that has not heard of the
 * restart keeps gossiping the previous run's record at that run's lower
 * version, and `mergeMember` hands it to the overlays beside the record.  The
 * app version already refused a record naming another run (#843); the two
 * overlays here filled an empty slot from it — and storage identities are
 * fill-only, so the new run's own statement then never landed.
 *
 * Frames are fed through `handleWire` the way `MemberAppVersion.test.ts`
 * does it, so each round is a call rather than a wait.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { Cluster } from '../../../src/cluster/Cluster.js';
import { ClusterOptions } from '../../../src/cluster/ClusterOptions.js';
import type { Member } from '../../../src/cluster/Member.js';
import { NodeAddress } from '../../../src/cluster/NodeAddress.js';
import type {
  ConfigurationFactsData,
  GossipMessage,
  MemberData,
  MemberStatus,
  StorageIdentitiesData,
} from '../../../src/cluster/Protocol.js';
import { InMemoryTransport } from '../../../src/cluster/Transport.js';
import { NoopLogger } from '../../../src/Logger.js';

const SYSTEM = 'overlay-runs';
const HOST = 'h';

const systems: ActorSystem[] = [];
const clusters: Cluster[] = [];

afterEach(async () => {
  for (const cluster of clusters.splice(0)) {
    try {
      await cluster.leave();
    } catch {
      /* teardown is best-effort */
    }
  }
  for (const system of systems.splice(0)) {
    try {
      await system.terminate();
    } catch {
      /* teardown is best-effort */
    }
  }
});

async function startNode(port: number): Promise<Cluster> {
  const system = ActorSystem.create(SYSTEM, ActorSystemOptions.create().withLogger(new NoopLogger()));
  systems.push(system);
  const clusterOptions = ClusterOptions.create()
    .withHost(HOST)
    .withPort(port)
    .withTransport(new InMemoryTransport(new NodeAddress(SYSTEM, HOST, port, 'test-run')))
    .withSeeds([])
    .withGossipIntervalMs(30);
  const cluster = await Cluster.join(system, clusterOptions);
  clusters.push(cluster);
  return cluster;
}

/** The merge entry point the cases drive, so a round is a call and not a wait. */
interface ClusterInternals {
  handleWire(from: NodeAddress, message: GossipMessage): void;
}

type ClaimSpec = {
  readonly cluster: Cluster;
  /** The connection the frame arrives on. */
  readonly sender: NodeAddress;
  /** The member the record describes; equal to `sender` for a self-announcement. */
  readonly subject: NodeAddress;
  readonly version: number;
  readonly sequence: number;
  readonly status?: MemberStatus;
  readonly removedAt?: number;
  readonly storageIdentities?: StorageIdentitiesData;
  readonly configurationFacts?: ConfigurationFactsData;
};

function gossipClaim(spec: ClaimSpec): void {
  const record: MemberData = {
    address: spec.subject.toJSON(),
    status: spec.status ?? 'up',
    version: spec.version,
    roles: [],
    ...(spec.removedAt === undefined ? {} : { removedAt: spec.removedAt }),
    ...(spec.storageIdentities === undefined ? {} : { storageIdentities: spec.storageIdentities }),
    ...(spec.configurationFacts === undefined ? {} : { configurationFacts: spec.configurationFacts }),
  };
  (spec.cluster as unknown as ClusterInternals).handleWire(spec.sender, {
    kind: 'gossip',
    from: spec.sender.toJSON(),
    sequence: spec.sequence,
    members: [record],
  });
}

function heldRecordOf(cluster: Cluster, address: NodeAddress): Member | undefined {
  return cluster.getMembers().find((member) => member.address.equals(address));
}

type Restart = {
  readonly cluster: Cluster;
  readonly previousRun: NodeAddress;
  readonly nextRun: NodeAddress;
  readonly relay: NodeAddress;
  readonly version: number;
};

/**
 * A relay with standing, then the subject's new run announcing itself with
 * nothing beside the record — the state the relay's stale copy lands on.
 */
async function restartedSubject(port: number): Promise<Restart> {
  const cluster = await startNode(port);
  const previousRun = new NodeAddress(SYSTEM, HOST, port + 1, 'previous-run');
  const nextRun = new NodeAddress(SYSTEM, HOST, port + 1, 'next-run');
  const relay = new NodeAddress(SYSTEM, HOST, port + 2, 'relay-run');
  const version = Date.now();
  gossipClaim({ cluster, sender: relay, subject: relay, version, sequence: version });
  gossipClaim({ cluster, sender: nextRun, subject: nextRun, version, sequence: version });
  expect(heldRecordOf(cluster, nextRun)?.address.incarnation).toBe('next-run');
  return { cluster, previousRun, nextRun, relay, version };
}

describe("a previous run's record fills neither overlay of the run that replaced it (#1752)", () => {
  test("its tombstone's storage identity does not land, and the new run's own statement does", async () => {
    const { cluster, previousRun, nextRun, relay, version } = await restartedSubject(59_971);

    gossipClaim({
      cluster,
      sender: relay,
      subject: previousRun,
      version: version - 60_000,
      sequence: version + 1,
      status: 'removed',
      removedAt: Date.now(),
      storageIdentities: { journal: 'previous-database' },
    });
    expect(heldRecordOf(cluster, nextRun)?.storageIdentities).toBeUndefined();

    gossipClaim({
      cluster,
      sender: nextRun,
      subject: nextRun,
      version,
      sequence: version + 1,
      storageIdentities: { journal: 'new-database' },
    });
    expect(heldRecordOf(cluster, nextRun)?.storageIdentities).toEqual({ journal: 'new-database' });
  });

  test("its live record's configuration facts do not land", async () => {
    // The crash shape: no leave, so the relay still holds the previous run as
    // a live member, at the version it last saw.
    const { cluster, previousRun, nextRun, relay, version } = await restartedSubject(59_974);

    gossipClaim({
      cluster,
      sender: relay,
      subject: previousRun,
      version: version - 60_000,
      sequence: version + 1,
      configurationFacts: { 'actor-ts.remote.max-frame-bytes': '1' },
    });

    expect(heldRecordOf(cluster, nextRun)?.configurationFacts).toBeUndefined();
  });

  test('a record that names no run still fills an empty slot, as before the field existed', async () => {
    const cluster = await startNode(59_977);
    const subject = new NodeAddress(SYSTEM, HOST, 59_978);
    const relay = new NodeAddress(SYSTEM, HOST, 59_979);
    const version = Date.now();
    gossipClaim({ cluster, sender: relay, subject: relay, version, sequence: version });
    gossipClaim({ cluster, sender: subject, subject, version, sequence: version });

    gossipClaim({
      cluster,
      sender: relay,
      subject,
      version,
      sequence: version + 1,
      storageIdentities: { journal: 'shared-database' },
      configurationFacts: { 'actor-ts.remote.max-frame-bytes': '1048576' },
    });

    const held = heldRecordOf(cluster, subject);
    expect(held?.storageIdentities).toEqual({ journal: 'shared-database' });
    expect(held?.configurationFacts).toEqual({ 'actor-ts.remote.max-frame-bytes': '1048576' });
  });
});
