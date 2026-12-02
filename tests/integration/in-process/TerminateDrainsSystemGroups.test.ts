/**
 * `terminate()` drains the `/system` groups a user's messages pass through
 * (#1235), as it drains `/user`: a message handed to the receptionist or the
 * pub-sub mediator right before a terminate is processed, and so is the chain
 * of work it starts, however often it crosses between `/user` and `/system`.
 *
 * The discriminating case is the receptionist relay.  The drain used to
 * inspect `/user` only, so the first turn in which every busy cell sat under
 * `/system` ended the wait: against that probe the relay got through 63 of its
 * 200 rounds.  The mediator cases pass against the old probe as well — a
 * cluster's leave runs before the stop cascade and gives a single hop the time
 * it needs — and stay as the acceptance case the issue states.
 */
import { describe, expect, test } from 'bun:test';
import { Actor, ActorSystem, type ActorRef } from '../../../src/index.js';
import { Cluster, ClusterOptions, InMemoryTransport, NodeAddress } from '../../../src/cluster/index.js';
import { DistributedPubSubId, Publish, Subscribe } from '../../../src/cluster/pubsub/index.js';
import { Find, type Listing, ReceptionistId, Register, ServiceKey } from '../../../src/discovery/index.js';
import { SystemGroups, systemGroupPolicy } from '../../../src/internal/SystemPaths.js';

const ROUNDS = 200;
const relayKey = ServiceKey.of<number>('relay');

/**
 * Asks the receptionist for itself and sends itself the next round, until it
 * has seen {@link ROUNDS} of them: every other turn the only busy cell is the
 * receptionist under `/system`.
 */
class ReceptionistRelay extends Actor<number | Listing<number>> {
  constructor(
    private readonly receptionist: ActorRef<unknown>,
    private readonly seen: number[],
  ) {
    super();
  }

  override onReceive(message: number | Listing<number>): void {
    if (typeof message === 'number') this.onRound(message);
    else this.onListing(message);
  }

  private onRound(round: number): void {
    this.seen.push(round);
    if (round + 1 < ROUNDS) this.receptionist.tell(new Find(relayKey, this.self));
  }

  private onListing(listing: Listing<number>): void {
    for (const ref of listing.refs) ref.tell(this.seen.length);
  }
}

class Collector extends Actor<string> {
  constructor(private readonly seen: string[]) {
    super();
  }
  override onReceive(message: string): void {
    this.seen.push(message);
  }
}

async function startNode(name: string): Promise<{ system: ActorSystem; cluster: Cluster }> {
  const system = ActorSystem.create(name);
  const clusterOptions = ClusterOptions.create()
    .withHost('local')
    .withPort(1)
    .withTransport(new InMemoryTransport(new NodeAddress(name, 'local', 1)));
  const cluster = await Cluster.join(system, clusterOptions);
  return { system, cluster };
}

describe('terminate() drains the /system groups on a message path (#1235)', () => {
  test('a chain that alternates between /user and the receptionist runs to its end', async () => {
    const system = ActorSystem.create('drain-receptionist');
    const receptionist = system.extension(ReceptionistId).start(null);
    const seen: number[] = [];
    const relay = system.spawn(() => new ReceptionistRelay(receptionist, seen), 'relay');
    receptionist.tell(new Register(relayKey, relay as ActorRef<number>));
    receptionist.tell(new Find(relayKey, relay));

    await system.terminate();

    expect(seen).toEqual(Array.from({ length: ROUNDS }, (_, i) => i));
  });

  test('every publish told to the mediator before terminate reaches its subscriber', async () => {
    const { system, cluster } = await startNode('drain-mediator');
    const mediator = system.extension(DistributedPubSubId).start(cluster);
    const seen: string[] = [];
    const subscriber = system.spawn(() => new Collector(seen), 'collector');
    mediator.tell(new Subscribe('room', subscriber));

    const messages = Array.from({ length: 20 }, (_, i) => `message-${i}`);
    for (const message of messages) mediator.tell(new Publish('room', message));
    await system.terminate();

    expect(seen).toEqual(messages);
  });

  test('a running cluster does not spend the drain budget on its timers', async () => {
    const { system, cluster } = await startNode('drain-budget');
    system.extension(DistributedPubSubId).start(cluster);
    // Not a drain wait: gossip, heartbeats and the mediator's own ticks have to
    // be running for this to measure that their timers leave the groups quiet.
    await Bun.sleep(300);

    const startedAt = performance.now();
    await system.terminate();
    // The drain is bounded by shutdown-drain-timeout (2000 ms); a group that
    // never went quiet would spend all of it.
    expect(performance.now() - startedAt).toBeLessThan(1500);
  });

  test('DevTools is the one group the drain leaves out', () => {
    for (const group of Object.values(SystemGroups)) {
      expect(systemGroupPolicy(group).drainOnTerminate).toBe(group !== SystemGroups.devtools);
    }
  });
});
