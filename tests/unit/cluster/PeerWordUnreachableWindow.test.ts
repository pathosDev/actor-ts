/**
 * #1828 — the window after which a node clears an `unreachable` mark it holds
 * on a peer's word runs from the mark's *first* arrival.
 *
 * The merge stores an `unreachable` record over an `unreachable` one whenever
 * the incoming version is higher — a second observer that keeps re-marking the
 * member does exactly that.  If each such record restarted the window, the
 * way out for a mark whose first observer crashed would never be reached while
 * another observer kept gossiping.  The records enter through `mergeMember`
 * and the heartbeat through `onHeartbeat`, the seams the merge and liveness
 * suites use; the clock is a `ManualScheduler`, so the window is counted in
 * virtual time.
 */
import { afterEach, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { LogLevel, NoopLogger } from '../../../src/Logger.js';
import { Cluster } from '../../../src/cluster/Cluster.js';
import { ClusterOptions } from '../../../src/cluster/ClusterOptions.js';
import type { Member } from '../../../src/cluster/Member.js';
import { NodeAddress } from '../../../src/cluster/NodeAddress.js';
import type { HeartbeatMessage, MemberData, MemberStatus } from '../../../src/cluster/Protocol.js';
import { InMemoryTransport } from '../../../src/cluster/Transport.js';
import { ManualScheduler } from '../../../src/testkit/ManualScheduler.js';

const STABLE_AFTER_MS = 4_000;

type ClusterInternals = {
  readonly members: Map<string, Member>;
  mergeMember(from: NodeAddress, senderStatus: MemberStatus | undefined, data: MemberData): void;
  onHeartbeat(from: NodeAddress, message: HeartbeatMessage): void;
};

const internals = (cluster: Cluster): ClusterInternals => cluster as unknown as ClusterInternals;

const systems: ActorSystem[] = [];
afterEach(async () => {
  for (const system of systems.splice(0)) await system.terminate();
});

test('more unreachable gossip at higher versions does not restart the window from the first sighting', async () => {
  const scheduler = new ManualScheduler();
  const systemOptions = ActorSystemOptions.create()
    .withLogger(new NoopLogger())
    .withLogLevel(LogLevel.Off)
    .withScheduler(scheduler);
  const system = ActorSystem.create('peer-word-window', systemOptions);
  systems.push(system);
  const self = new NodeAddress('peer-word-window', '10.0.128.1', 9_601);
  const clusterOptions = ClusterOptions.create()
    .withHost(self.host)
    .withPort(self.port)
    .withTransport(new InMemoryTransport(self))
    // Nothing on a timer may decide anything here: the detector never gives
    // up on anyone within the test, and gossip and heartbeats wait an hour.
    .withFailureDetector({ heartbeatIntervalMs: 3_600_000, unreachableAfterMs: 3_600_000, downAfterMs: 7_200_000 })
    .withFailureDetectorAutoDown(false)
    .withGossipIntervalMs(3_600_000)
    .withSplitBrainResolver({ stableAfterMs: STABLE_AFTER_MS });
  const cluster = await Cluster.join(system, clusterOptions);

  const observer = new NodeAddress('peer-word-window', '10.0.128.2', 9_602);
  const subject = new NodeAddress('peer-word-window', '10.0.128.3', 9_603);
  const version = Date.now();
  internals(cluster).mergeMember(observer, 'up', { address: observer.toJSON(), status: 'up', version, roles: [] });
  internals(cluster).mergeMember(subject, 'up', { address: subject.toJSON(), status: 'up', version, roles: [] });
  const statusOfSubject = (): MemberStatus | undefined => internals(cluster).members.get(subject.toString())?.status;
  const heartbeatFromSubject = (seq: number): void =>
    internals(cluster).onHeartbeat(subject, { kind: 'heartbeat', from: subject.toJSON(), seq, ts: Date.now() });

  // First sighting of the mark, on the observer's word.
  internals(cluster).mergeMember(observer, 'up', {
    address: subject.toJSON(),
    status: 'unreachable',
    version: version + 1,
    roles: [],
  });
  expect(statusOfSubject()).toBe('unreachable');

  // Half a window later the mark arrives again, newer — still `unreachable`.
  scheduler.advance(STABLE_AFTER_MS / 2);
  internals(cluster).mergeMember(observer, 'up', {
    address: subject.toJSON(),
    status: 'unreachable',
    version: version + 2,
    roles: [],
  });
  expect(internals(cluster).members.get(subject.toString())?.version).toBe(version + 2);
  heartbeatFromSubject(1);
  expect(statusOfSubject()).toBe('unreachable');

  // One window after the *first* sighting the subject, still talking to this
  // node, is cleared — restarting at the re-mark would hold it another half.
  scheduler.advance(STABLE_AFTER_MS / 2);
  heartbeatFromSubject(2);
  expect(statusOfSubject()).toBe('up');
});

/**
 * The integration flake behind `05-singleton-failover`: after a partition
 * heals, a node's view kept members `unreachable` for a whole `stable-after`.
 *
 * Every node on the far side of a partition marks the silent members with its
 * own detector, but the `unreachable` record usually reaches it first through
 * a neighbour's gossip, and that sighting is filed as another node's word.  A
 * heartbeat after the heal then asked whether the detector holds the member
 * unreachable *now* — it does not, it has just heard from it again — and so
 * treated the node's own mark as a stranger's and held it for the window.
 * Every node did the same, nobody cleared the mark, and for twenty seconds
 * after the heal the cluster disagreed with itself about who was up: one node
 * that saw its peers `unreachable` hosted a singleton beside the one the rest
 * agreed on.
 */
test("a mark this node's own detector also made is cleared by the first heartbeat after recovery", async () => {
  const scheduler = new ManualScheduler();
  const systemOptions = ActorSystemOptions.create()
    .withLogger(new NoopLogger())
    .withLogLevel(LogLevel.Off)
    .withScheduler(scheduler);
  const system = ActorSystem.create('own-mark-clears', systemOptions);
  systems.push(system);
  const self = new NodeAddress('own-mark-clears', '10.0.129.1', 9_611);
  const clusterOptions = ClusterOptions.create()
    .withHost(self.host)
    .withPort(self.port)
    .withTransport(new InMemoryTransport(self))
    .withFailureDetector({ heartbeatIntervalMs: 3_600_000, unreachableAfterMs: 3_600_000, downAfterMs: 7_200_000 })
    .withFailureDetectorAutoDown(false)
    .withGossipIntervalMs(3_600_000)
    .withSplitBrainResolver({ stableAfterMs: STABLE_AFTER_MS });
  const cluster = await Cluster.join(system, clusterOptions);
  const cell = cluster as unknown as ClusterInternals & {
    trackReachability(member: Member, decision: 'healthy' | 'unreachable' | 'down'): void;
  };

  const neighbour = new NodeAddress('own-mark-clears', '10.0.129.2', 9_612);
  const subject = new NodeAddress('own-mark-clears', '10.0.129.3', 9_613);
  const version = Date.now();
  cell.mergeMember(neighbour, 'up', { address: neighbour.toJSON(), status: 'up', version, roles: [] });
  cell.mergeMember(subject, 'up', { address: subject.toJSON(), status: 'up', version, roles: [] });
  const subjectMember = (): Member => cell.members.get(subject.toString())!;

  // The neighbour's mark arrives first — filed as another node's word.
  cell.mergeMember(neighbour, 'up', { address: subject.toJSON(), status: 'unreachable', version: version + 1, roles: [] });
  // Then this node's own detector gives up on the subject as well.
  cell.trackReachability(subjectMember(), 'unreachable');

  // The partition heals: the detector hears the subject again, and the
  // subject's next heartbeat arrives long before a window has passed.
  scheduler.advance(STABLE_AFTER_MS / 10);
  cell.trackReachability(subjectMember(), 'healthy');
  cell.onHeartbeat(subject, { kind: 'heartbeat', from: subject.toJSON(), seq: 1, ts: Date.now() });

  expect(subjectMember().status).toBe('up');
});

test('the one-way case is unchanged: a mark only a peer made still waits out the window', async () => {
  const scheduler = new ManualScheduler();
  const systemOptions = ActorSystemOptions.create()
    .withLogger(new NoopLogger())
    .withLogLevel(LogLevel.Off)
    .withScheduler(scheduler);
  const system = ActorSystem.create('peer-mark-waits', systemOptions);
  systems.push(system);
  const self = new NodeAddress('peer-mark-waits', '10.0.130.1', 9_621);
  const clusterOptions = ClusterOptions.create()
    .withHost(self.host)
    .withPort(self.port)
    .withTransport(new InMemoryTransport(self))
    .withFailureDetector({ heartbeatIntervalMs: 3_600_000, unreachableAfterMs: 3_600_000, downAfterMs: 7_200_000 })
    .withFailureDetectorAutoDown(false)
    .withGossipIntervalMs(3_600_000)
    .withSplitBrainResolver({ stableAfterMs: STABLE_AFTER_MS });
  const cluster = await Cluster.join(system, clusterOptions);
  const cell = internals(cluster);
  const observer = new NodeAddress('peer-mark-waits', '10.0.130.2', 9_622);
  const subject = new NodeAddress('peer-mark-waits', '10.0.130.3', 9_623);
  const version = Date.now();
  cell.mergeMember(observer, 'up', { address: observer.toJSON(), status: 'up', version, roles: [] });
  cell.mergeMember(subject, 'up', { address: subject.toJSON(), status: 'up', version, roles: [] });
  cell.mergeMember(observer, 'up', { address: subject.toJSON(), status: 'unreachable', version: version + 1, roles: [] });

  scheduler.advance(STABLE_AFTER_MS / 10);
  cell.onHeartbeat(subject, { kind: 'heartbeat', from: subject.toJSON(), seq: 1, ts: Date.now() });

  expect(cell.members.get(subject.toString())?.status).toBe('unreachable');
});
