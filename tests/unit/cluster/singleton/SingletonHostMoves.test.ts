/**
 * What the singleton manager does with a message, and with its own spawn,
 * around a change of host.
 *
 * - **#1265** — a host that stood down for a successor forwards a late
 *   message to it instead of holding it for a spawn that is not coming here,
 *   and never sends one back to the peer it came from.
 * - **#1285** — the host-disagreement hold lasts two rounds of the cluster's
 *   *configured* gossip, not two seconds whatever the gossip.
 * - **#1264** — hosting with nobody reachable to ask warns when the view holds
 *   an eligible member that is not reachably `up`, and stays silent on a
 *   genuinely standalone node.
 * - **#1211** — the sender rides through to the instance, and a frame for a
 *   manager this node never started reaches dead letters.
 *
 * A real single-node cluster, with other members written into its view the way
 * `StagedMember` does it — nothing runs behind them, which is the point: every
 * case is about what this node's view says, not about what the peer does.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Actor } from '../../../../src/Actor.js';
import type { ActorRef } from '../../../../src/ActorRef.js';
import { ActorSystem } from '../../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../../src/ActorSystemOptions.js';
import { Cluster } from '../../../../src/cluster/Cluster.js';
import { MemberUp } from '../../../../src/cluster/ClusterEvents.js';
import { ClusterOptions } from '../../../../src/cluster/ClusterOptions.js';
import { SINGLETON_HOST_DISAGREEMENT_HOLD_MS } from '../../../../src/cluster/Constants.js';
import { Member } from '../../../../src/cluster/Member.js';
import { NodeAddress } from '../../../../src/cluster/NodeAddress.js';
import type { EnvelopeMessage } from '../../../../src/cluster/Protocol.js';
import { StartSingletonOptions, singletonManagerPath } from '../../../../src/cluster/singleton/index.js';
import { InMemoryTransport } from '../../../../src/cluster/Transport.js';
import { SystemGroups, singletonManagerName, systemActorPath } from '../../../../src/internal/SystemPaths.js';
import { DeadLetter } from '../../../../src/SystemMessages.js';
import { CapturingScheduler } from '../../../util/CapturingScheduler.js';
import { RecordingLogger } from '../../../util/RecordingLogger.js';
import { stageMember } from '../../../util/StagedMember.js';
import { awaitCondition } from '../../../util/AwaitCondition.js';

const TYPE_NAME = 'counter';

/** What the singleton instances saw, across every case. */
const events: string[] = [];

/** Records each message with the path of whoever sent it. */
class Recorder extends Actor<string> {
  override preStart(): void {
    events.push('started');
  }

  override onReceive(message: string): void {
    events.push(`got:${message} from:${this.sender.map((ref) => ref.path.toString()).getOrElse('none')}`);
  }
}

/** Every dead letter, in order. */
const deadLetters: DeadLetter[] = [];

class DeadLetterWatcher extends Actor<DeadLetter> {
  override preStart(): void {
    this.system.eventStream.subscribe(this.self, DeadLetter);
  }

  override onReceive(letter: DeadLetter): void {
    this.onDeadLetter(letter);
  }

  private onDeadLetter(letter: DeadLetter): void {
    deadLetters.push(letter);
  }
}

class Silent extends Actor<unknown> {
  override onReceive(): void {
    /* only a sender to name */
  }
}

type Harness = {
  readonly system: ActorSystem;
  readonly cluster: Cluster;
  readonly scheduler: CapturingScheduler;
  readonly logger: RecordingLogger;
  readonly manager: () => ActorRef<unknown>;
  /** Every envelope this node sent another, by peer. */
  readonly sent: Array<{ readonly peer: NodeAddress; readonly envelope: EnvelopeMessage }>;
  /** Stage a node that sorts before this one — the elected host from here on — and tell the managers. */
  readonly stageElectedPeer: () => NodeAddress;
  /** Write a member into this node's view with `status`, without telling anyone. */
  readonly stageMemberWithStatus: (host: string, status: Member['status']) => NodeAddress;
};

let running: Harness | null = null;

afterEach(async () => {
  if (running) {
    await running.cluster.leave().catch(() => {
      /* best-effort */
    });
    await running.system.terminate().catch(() => {
      /* best-effort */
    });
    running = null;
  }
  events.length = 0;
  deadLetters.length = 0;
});

type NodeSettings = {
  readonly captured?: readonly number[];
  readonly gossipIntervalMs?: number;
};

async function startNode(systemName: string, port: number, settings: NodeSettings = {}): Promise<Harness> {
  const scheduler = new CapturingScheduler();
  for (const delayMs of settings.captured ?? []) scheduler.capture(delayMs);
  const logger = new RecordingLogger();
  const system = ActorSystem.create(systemName, ActorSystemOptions.create().withLogger(logger).withScheduler(scheduler));
  system.spawn(DeadLetterWatcher, 'dead-letter-watcher');
  const clusterOptions = ClusterOptions.create()
    .withHost('h')
    .withPort(port)
    .withSeeds([])
    .withTransport(new InMemoryTransport(new NodeAddress(systemName, 'h', port)))
    // A staged peer never answers a heartbeat; it must stay `up` for the case.
    .withFailureDetector({ heartbeatIntervalMs: 50, unreachableAfterMs: 600_000, downAfterMs: 1_200_000 })
    .withGossipIntervalMs(settings.gossipIntervalMs ?? 30);
  const cluster = await Cluster.join(system, clusterOptions);
  await awaitCondition(() => cluster.isLeader(), { timeoutMs: 4_000, label: 'the single node leads' });

  const sent: Array<{ readonly peer: NodeAddress; readonly envelope: EnvelopeMessage }> = [];
  const sendEnvelope = cluster._sendEnvelope.bind(cluster);
  cluster._sendEnvelope = (peer, envelope) => {
    sent.push({ peer, envelope: envelope as EnvelopeMessage });
    return sendEnvelope(peer, envelope);
  };

  const managerPath = systemActorPath(systemName, SystemGroups.clusterSingleton, singletonManagerName(TYPE_NAME));
  const segments = managerPath
    .replace(/^actor-ts:\/\/[^/]+\//, '')
    .split('/')
    .filter((s) => s.length > 0);
  const members = (cluster as unknown as { readonly members: Map<string, Member> }).members;
  const harness: Harness = {
    system,
    cluster,
    scheduler,
    logger,
    manager: () => {
      const resolved = system._resolvePath(segments);
      if (resolved.isNone()) throw new Error(`no singleton manager at ${managerPath}`);
      return resolved.value as ActorRef<unknown>;
    },
    sent,
    stageElectedPeer: () => {
      const peer = stageMember(cluster, new NodeAddress(systemName, 'a-elected', port));
      cluster._publishClusterEvent(new MemberUp(new Member(peer, 'up', 1)));
      return peer;
    },
    stageMemberWithStatus: (host, status) => {
      const node = new NodeAddress(systemName, host, port);
      members.set(node.toString(), new Member(node, status, 1));
      return node;
    },
  };
  running = harness;
  return harness;
}

function startSingleton(harness: Harness): void {
  harness.cluster.singleton.start(StartSingletonOptions.create<string>().withTypeName(TYPE_NAME).withActor(Recorder));
}

async function managerStarted(harness: Harness): Promise<void> {
  await awaitCondition(
    () => {
      try {
        harness.manager();
        return true;
      } catch {
        return false;
      }
    },
    { timeoutMs: 4_000, label: 'the manager started' },
  );
}

/** The user messages this node sent to `peer`'s singleton manager. */
function forwardedTo(harness: Harness, peer: NodeAddress): unknown[] {
  return harness.sent
    .filter(({ peer: to, envelope }) => to.equals(peer) && envelope.to === singletonManagerPath(peer.systemName, TYPE_NAME))
    .map(({ envelope }) => envelope.body)
    .filter((body) => typeof body === 'string');
}

describe('a host that stood down forwards to its successor (#1265)', () => {
  test('a late message goes on to the node that now hosts, not into a hold', async () => {
    const harness = await startNode('1265-forward', 44_801, { captured: [SINGLETON_HOST_DISAGREEMENT_HOLD_MS] });
    startSingleton(harness);
    await awaitCondition(() => events.includes('started'), { timeoutMs: 4_000, label: 'this node hosted' });

    // The election moves: this node stops its instance on its own reconcile.
    // Probes sent while it still hosts reach the instance; the first one after
    // the stand-down is forwarded.
    const successor = harness.stageElectedPeer();
    await awaitCondition(
      () => {
        harness.manager().tell({ kind: 'singleton-deliver', body: 'probe' });
        return forwardedTo(harness, successor).includes('probe');
      },
      { timeoutMs: 4_000, label: 'the stood-down host forwarded to its successor' },
    );

    harness.manager().tell({ kind: 'singleton-deliver', body: 'late' });
    await awaitCondition(() => forwardedTo(harness, successor).includes('late'), {
      timeoutMs: 4_000,
      label: 'the late message was forwarded',
    });
    expect(harness.scheduler.capturedAt(SINGLETON_HOST_DISAGREEMENT_HOLD_MS)).toBe(0);
    expect(deadLetters).toHaveLength(0);
  }, 20_000);

  test('a message that came from the successor is not sent back to it', async () => {
    const harness = await startNode('1265-no-bounce', 44_803, { captured: [SINGLETON_HOST_DISAGREEMENT_HOLD_MS] });
    startSingleton(harness);
    await awaitCondition(() => events.includes('started'), { timeoutMs: 4_000, label: 'this node hosted' });
    const successor = harness.stageElectedPeer();
    await awaitCondition(
      () => {
        harness.manager().tell({ kind: 'singleton-deliver', body: 'probe' });
        return forwardedTo(harness, successor).includes('probe');
      },
      { timeoutMs: 4_000, label: 'this node stood down for the successor' },
    );

    harness.manager().tell({ kind: 'singleton-deliver', body: 'from-successor', from: successor });
    await awaitCondition(() => harness.scheduler.capturedAt(SINGLETON_HOST_DISAGREEMENT_HOLD_MS) === 1, {
      timeoutMs: 4_000,
      label: 'the message was held instead',
    });
    expect(forwardedTo(harness, successor)).not.toContain('from-successor');

    harness.scheduler.fire(SINGLETON_HOST_DISAGREEMENT_HOLD_MS);
    await awaitCondition(() => deadLetters.some((letter) => letter.message === 'from-successor'), {
      timeoutMs: 4_000,
      label: 'the held message went to dead letters',
    });
    expect(harness.logger.records.some((record) => record.level === 'warn' && record.message.includes('stood down'))).toBe(true);
  }, 20_000);

  test('a node that never hosted holds rather than forwards — the #637 window is not a stand-down', async () => {
    const harness = await startNode('1265-never-hosted', 44_805, { captured: [SINGLETON_HOST_DISAGREEMENT_HOLD_MS] });
    const elected = harness.stageElectedPeer();
    startSingleton(harness);
    await managerStarted(harness);

    harness.manager().tell({ kind: 'singleton-deliver', body: 'early' });
    await awaitCondition(() => harness.scheduler.capturedAt(SINGLETON_HOST_DISAGREEMENT_HOLD_MS) === 1, {
      timeoutMs: 4_000,
      label: 'the message was held',
    });
    expect(forwardedTo(harness, elected)).toEqual([]);
    expect(events).toEqual([]);

    // The dead letter's reason names this side of the move, not the other.
    harness.scheduler.fire(SINGLETON_HOST_DISAGREEMENT_HOLD_MS);
    await awaitCondition(() => deadLetters.some((letter) => letter.message === 'early'), {
      timeoutMs: 4_000,
      label: 'the held message went to dead letters',
    });
    const reasons = harness.logger.records.filter((record) => record.message.includes('going to dead letters'));
    expect(reasons.map((record) => record.message).join('\n')).toContain('its own view never agreed');
  }, 20_000);
});

describe('the host-disagreement hold scales with the gossip (#1285)', () => {
  test('a cluster gossiping every three seconds holds for two of its rounds', async () => {
    const harness = await startNode('1285-slow-gossip', 44_807, {
      captured: [SINGLETON_HOST_DISAGREEMENT_HOLD_MS, 6_000],
      gossipIntervalMs: 3_000,
    });
    harness.stageElectedPeer();
    startSingleton(harness);
    await managerStarted(harness);

    harness.manager().tell({ kind: 'singleton-deliver', body: 'held' });
    await awaitCondition(() => harness.scheduler.capturedAt(6_000) === 1, {
      timeoutMs: 4_000,
      label: 'the hold was armed at two gossip rounds',
    });
    expect(harness.scheduler.capturedAt(SINGLETON_HOST_DISAGREEMENT_HOLD_MS)).toBe(0);
    expect(deadLetters).toHaveLength(0);
  }, 20_000);

  test('the default cadence keeps the two-second hold', async () => {
    const harness = await startNode('1285-default-gossip', 44_809, { captured: [SINGLETON_HOST_DISAGREEMENT_HOLD_MS] });
    harness.stageElectedPeer();
    startSingleton(harness);
    await managerStarted(harness);

    harness.manager().tell({ kind: 'singleton-deliver', body: 'held' });
    await awaitCondition(() => harness.scheduler.capturedAt(SINGLETON_HOST_DISAGREEMENT_HOLD_MS) === 1, {
      timeoutMs: 4_000,
      label: 'the hold was armed at its floor',
    });
  }, 20_000);
});

describe('hosting with nobody to ask (#1264)', () => {
  const unproven = (harness: Harness): boolean =>
    harness.logger.records.some((record) => record.level === 'warn' && record.message.includes('Uniqueness was not proven'));

  test('an eligible member on file but not up makes the spawn a warned one', async () => {
    const harness = await startNode('1264-joining-peer', 44_811);
    harness.stageMemberWithStatus('z-joining', 'joining');
    startSingleton(harness);
    await awaitCondition(() => events.includes('started'), { timeoutMs: 4_000, label: 'this node hosted' });

    expect(unproven(harness)).toBe(true);
    const warning = harness.logger.records.find((record) => record.message.includes('Uniqueness was not proven'));
    expect(warning?.message).toContain('z-joining');
  }, 20_000);

  test('a standalone node with no seeds and nobody on file spawns without a warning', async () => {
    const harness = await startNode('1264-standalone', 44_813);
    startSingleton(harness);
    await awaitCondition(() => events.includes('started'), { timeoutMs: 4_000, label: 'this node hosted' });

    expect(unproven(harness)).toBe(false);
  }, 20_000);
});

describe('the sender of a singleton message, and a message for no manager (#1211)', () => {
  test('the instance sees who sent a routed message', async () => {
    const harness = await startNode('1211-sender', 44_815);
    startSingleton(harness);
    await awaitCondition(() => events.includes('started'), { timeoutMs: 4_000, label: 'this node hosted' });
    const sender = harness.system.spawn(Silent, 'asker');

    harness.manager().tell({ kind: 'singleton-deliver', body: 'who' }, sender);
    await awaitCondition(() => events.some((event) => event.startsWith('got:who')), {
      timeoutMs: 4_000,
      label: 'the instance got the message',
    });
    expect(events).toContain(`got:who from:${sender.path.toString()}`);
  }, 20_000);

  test('a frame for a manager this node never started goes to dead letters with its sender', async () => {
    const harness = await startNode('1211-no-manager', 44_817);
    const peer = new NodeAddress('elsewhere', 'h', 44_818);
    const envelope: EnvelopeMessage = {
      kind: 'envelope',
      to: singletonManagerPath(harness.system.name, 'never-started'),
      from: 'actor-ts://elsewhere/user/asker',
      body: 'lost',
    };
    (
      harness.cluster as unknown as {
        dispatchEnvelope(from: NodeAddress, message: EnvelopeMessage): void;
      }
    ).dispatchEnvelope(peer, envelope);

    await awaitCondition(() => deadLetters.some((letter) => letter.message === 'lost'), {
      timeoutMs: 4_000,
      label: 'the frame reached dead letters',
    });
    const letter = deadLetters.find((candidate) => candidate.message === 'lost');
    expect(letter?.sender?.path.toString()).toBe('actor-ts://elsewhere/user/asker');
  }, 20_000);
});
