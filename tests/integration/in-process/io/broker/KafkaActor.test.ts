/**
 * Manual-commit / exactly-once-with-processing tests for KafkaActor (#2).
 *
 * The test seam is `KafkaActor.createKafkaInstance()` — we subclass
 * the actor and return a mock `KafkaInstanceLike` whose consumer/
 * producer are pure JavaScript objects we can drive synchronously.
 * That lets us exercise the manual-commit pump's promise dance
 * without involving kafkajs at all.
 */
import { describe, expect, test } from 'bun:test';
import { Actor } from '../../../../../src/Actor.js';
import { ActorRef } from '../../../../../src/ActorRef.js';
import { ActorSystem } from '../../../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../../../src/ActorSystemOptions.js';
import { LogLevel, NoopLogger } from '../../../../../src/Logger.js';
import {
  KafkaActor,
  withAutoHeartbeat,
  type KafkaCommand,
  type KafkaConsumerLike,
  type KafkaInstanceLike,
  type KafkaProducerLike,
  type KafkaRecord,
} from '../../../../../src/io/broker/KafkaActor.js';
import { KafkaOptions, KafkaOptionsBuilder, type KafkaOptionsType } from '../../../../../src/io/broker/KafkaOptions.js';
import { acknowledgeDelivery, negativelyAcknowledgeDelivery } from '../../../../../src/io/broker/BrokerAcknowledgment.js';
import { DeadLetter } from '../../../../../src/SystemMessages.js';
import { RecordingLogger } from '../../../../util/RecordingLogger.js';
import { createTestActorSystem } from '../../../../util/TestActorSystem.js';

import { awaitCondition, sleep } from '../../../../util/AwaitCondition.js';

/**
 * The window in which one *too many* of something shows up.
 *
 * A poll returns on the arrival that reaches the number it is waiting for, so
 * it can only ever confirm the lower half of an exact claim — `toHaveLength(1)`,
 * `toBe(3)`, `toEqual([…])`.  Polling `>=` and then holding still for this long
 * is what restores the upper half.
 */
const SETTLE_MS = 20;

/* --------------------------- Mocks ----------------------------- */

type MockMessage = {
  readonly topic: string;
  readonly partition: number;
  readonly offset: string;
};

class MockProducer implements KafkaProducerLike {
  disconnected = false;
  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {
    this.disconnected = true;
  }
  async send(): Promise<unknown> {
    return undefined;
  }
}

class MockConsumer implements KafkaConsumerLike {
  /** Records committed via `commitOffsets`, in the order they arrived. */
  readonly committed: Array<{ topic: string; partition: number; offset: string }> = [];
  /** Each `eachMessage` invocation's resolution — `null` while still pending. */
  readonly inflight: Array<{
    message: MockMessage;
    promise: Promise<void>;
    resolved: boolean;
    rejected: boolean;
    rejectError?: Error;
    /** Number of times the captured heartbeat() callback has fired. */
    heartbeats: number;
  }> = [];
  private autoCommit = true;
  private eachMessage:
    | ((m: {
        topic: string;
        partition: number;
        message: {
          offset: string;
          key: Uint8Array | null;
          value: Uint8Array | null;
          timestamp: string;
          headers?: Record<string, never>;
        };
        heartbeat?: () => Promise<void>;
      }) => Promise<void>)
    | null = null;

  /** Every subscribe() this consumer received, in order. */
  readonly subscribed: Array<{ topic: string; fromBeginning: boolean }> = [];
  disconnected = false;

  async connect(): Promise<void> {}
  async disconnect(): Promise<void> {
    this.disconnected = true;
  }
  async subscribe(args?: { topic: string; fromBeginning?: boolean }): Promise<void> {
    if (args) this.subscribed.push({ topic: args.topic, fromBeginning: args.fromBeginning ?? false });
  }

  /** Topics this consumer was subscribed to, sorted. */
  get subscribedTopics(): string[] {
    return this.subscribed.map((s) => s.topic).sort();
  }

  async run(args: {
    autoCommit?: boolean;
    eachMessage: (m: {
      topic: string;
      partition: number;
      message: {
        offset: string;
        key: Uint8Array | null;
        value: Uint8Array | null;
        timestamp: string;
        headers?: Record<string, never>;
      };
      heartbeat?: () => Promise<void>;
    }) => Promise<void>;
  }): Promise<void> {
    this.autoCommit = args.autoCommit ?? true;
    this.eachMessage = args.eachMessage;
  }

  async commitOffsets(args: ReadonlyArray<{ topic: string; partition: number; offset: string }>): Promise<void> {
    for (const actor of args) this.committed.push({ ...actor });
  }

  /** Drive a message into the pump.  Returns the in-flight tracker. */
  push(topic: string, partition: number, offset: string): (typeof this.inflight)[number] {
    if (!this.eachMessage) throw new Error('mock consumer: run() not called yet');
    const tracker = {
      message: { topic, partition, offset },
      promise: Promise.resolve() as Promise<void>,
      resolved: false,
      rejected: false,
      rejectError: undefined as Error | undefined,
      heartbeats: 0,
    };
    // Record every kafkajs heartbeat() invocation so tests can assert
    // the actor really called through to the broker, not just bumped
    // an internal counter.
    const heartbeat = async (): Promise<void> => {
      tracker.heartbeats += 1;
    };
    tracker.promise = this.eachMessage({
      topic,
      partition,
      message: {
        offset,
        key: null,
        value: null,
        timestamp: String(Date.now()),
        headers: {},
      },
      heartbeat,
    }).then(
      () => {
        tracker.resolved = true;
      },
      (err: Error) => {
        tracker.rejected = true;
        tracker.rejectError = err;
      },
    );
    this.inflight.push(tracker);
    return tracker;
  }

  /** True iff `args.autoCommit === false` was set in run(). */
  get manualCommitConfigured(): boolean {
    return !this.autoCommit;
  }
}

class MockKafka implements KafkaInstanceLike {
  /**
   * One entry per `producer()` / `consumer()` call.  A reconnect asks
   * for fresh clients, so the list length is the number of connect
   * attempts that got that far — which is how the reconnect tests prove
   * a re-subscribe landed on the *new* consumer.
   */
  readonly producers: MockProducer[] = [];
  readonly consumers: MockConsumer[] = [];

  /** Every `producer()` config, in order — how the HOCON tests see the block. */
  readonly producerConfigs: Array<{ idempotent?: boolean; allowAutoTopicCreation?: boolean } | undefined> = [];

  producer(config?: { idempotent?: boolean; allowAutoTopicCreation?: boolean }): KafkaProducerLike {
    const producer = new MockProducer();
    this.producers.push(producer);
    this.producerConfigs.push(config);
    return producer;
  }

  consumer(): KafkaConsumerLike {
    const consumer = new MockConsumer();
    this.consumers.push(consumer);
    return consumer;
  }

  /** The most recent producer — the live one while connected. */
  get producer_(): MockProducer {
    const latest = this.producers[this.producers.length - 1];
    if (!latest) throw new Error('mock kafka: no producer was created');
    return latest;
  }

  /** The most recent consumer — the live one while connected. */
  get consumer_(): MockConsumer {
    const latest = this.consumers[this.consumers.length - 1];
    if (!latest) throw new Error('mock kafka: no consumer was created');
    return latest;
  }
}

/** KafkaActor variant that injects a single mock instance. */
class MockKafkaActor extends KafkaActor {
  readonly mock = new MockKafka();
  protected override async createKafkaInstance(): Promise<KafkaInstanceLike> {
    return this.mock;
  }

  /** Real kafkajs surfaces a drop through a failing send / pump. */
  publicSimulateLoss(): void {
    this.handleConnectionLost(new Error('simulated broker loss'));
  }
  publicConnectionState(): string {
    return this.connectionState;
  }
  /**
   * How many topics the actor *wants* subscribed, independent of any one
   * consumer.  A `subscribe` that arrives during an outage lands here and
   * nowhere else, so it is the only way to observe that it was remembered
   * rather than dropped — before the reconnect that applies it.
   */
  publicDesiredCount(): number {
    return this.desiredSubscriptionCount;
  }
  /** The options as the three layers resolved them. */
  publicResolvedOptions(): KafkaOptionsType {
    return this.options;
  }
}

/* --------------------------- Helpers ---------------------------- */

/**
 * How the target answers a record that arrives with a `replyTo` — one sent
 * under the default `acknowledgment: 'on-reply'`.  A record without one (a
 * manual-commit or `'on-delivery'` record) is only captured.
 */
type TargetReply = 'acknowledge' | 'negative' | 'hold';

class CapturingTarget extends Actor<KafkaRecord> {
  readonly received: KafkaRecord[] = [];
  constructor(private readonly reply: TargetReply = 'acknowledge') {
    super();
  }
  override onReceive(rec: KafkaRecord): void {
    this.received.push(rec);
    if (this.reply === 'acknowledge') acknowledgeDelivery(rec);
    else if (this.reply === 'negative') negativelyAcknowledgeDelivery(rec, 'test says no');
  }
  /** Answer every held record now. */
  release(reply: 'acknowledge' | 'negative'): void {
    for (const rec of this.received) {
      if (reply === 'acknowledge') acknowledgeDelivery(rec);
      else negativelyAcknowledgeDelivery(rec, 'test says no');
    }
  }
}

function quietSystem(name: string): ActorSystem {
  const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  return ActorSystem.create(name, sysOptions);
}

/**
 * Wait until the pump forwarded `count` record(s) to the target.
 *
 * `eachMessage` tells the target and registers the pending commit in the same
 * synchronous block, and the tell is delivered in a *later* actor turn — so a
 * record arriving at the target means the pending entry that a `commit`,
 * `negativeAcknowledgment` or `heartbeat` has to find is already in place.
 * That is what makes this the right thing to wait on before driving one, and
 * why it is not merely a proxy for the sleep it replaces.
 */
function awaitForwarded(target: CapturingTarget, count: number): Promise<void> {
  return awaitCondition(() => target.received.length >= count, {
    timeoutMs: 4_000,
    label: `${count} record(s) reached the target, so their commits are pending`,
  });
}

async function bootActor(
  sys: ActorSystem,
  options: KafkaOptionsBuilder,
  reply: TargetReply = 'acknowledge',
): Promise<{
  actor: ActorRef<KafkaCommand>;
  mock: MockKafka;
  target: CapturingTarget;
  instance: MockKafkaActor;
}> {
  const target = new CapturingTarget(reply);
  const targetRef = sys.spawn(() => target, 'target');
  const ref = { current: null as MockKafkaActor | null };
  const actor = sys.spawn(() => {
    const actor = new MockKafkaActor(options.withTarget(targetRef));
    ref.current = actor;
    return actor;
  }, 'kafka');
  // `connected` is set only after `connectImplementation` returned, and that
  // method subscribes every desired topic and calls `run()` before it does —
  // so this one condition covers the whole boot, including the `run()`
  // registration a later `push()` depends on.
  await awaitCondition(() => ref.current !== null && ref.current.publicConnectionState() === 'connected', {
    timeoutMs: 4_000,
    label: 'the Kafka actor connected and started its consumer pump',
  });
  return {
    actor: actor as ActorRef<KafkaCommand>,
    mock: ref.current!.mock,
    target,
    instance: ref.current!,
  };
}

/** Drop the connection and wait for the reconnect to build fresh clients. */
async function reconnect(instance: MockKafkaActor): Promise<void> {
  const consumerCount = instance.mock.consumers.length;
  instance.publicSimulateLoss();
  // Both halves matter: a fresh consumer object appears one turn *before* its
  // subscriptions are replayed, and `connected` is what the base class sets
  // after `connectImplementation` — and so after `applyDesiredSubscriptions`
  // — returned.  Waiting on the object alone is the #1145 shape.
  await awaitCondition(() => instance.mock.consumers.length > consumerCount && instance.publicConnectionState() === 'connected', {
    timeoutMs: 4_000,
    label: 'the reconnect built a fresh consumer and replayed its topics',
  });
  // Callers count the consumers exactly; see SETTLE_MS.
  await sleep(SETTLE_MS);
}

/* ============================================================== */
/* Tests                                                          */
/* ============================================================== */

describe("KafkaActor — auto-commit acknowledges on the target's reply (#975)", () => {
  test("the default holds kafkajs's handler until the target acknowledges", async () => {
    const sys = quietSystem('kafka-on-reply');
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1' /* commitMode default = 'auto' */ })
        .withTopics(['orders']);
      const { mock, target } = await bootActor(sys, kafkaOptions, 'hold');
      expect(mock.consumer_.manualCommitConfigured).toBe(false);
      const tracker = mock.consumer_.push('orders', 0, '42');
      await awaitForwarded(target, 1);
      // In the mailbox and not yet processed: kafkajs must not be allowed to
      // commit, which it does the moment this promise resolves.
      await sleep(SETTLE_MS); // the claim is "still pending"; see SETTLE_MS
      expect(tracker.resolved).toBe(false);
      expect(tracker.rejected).toBe(false);
      expect(target.received[0]!.replyTo).toBeDefined();

      target.release('acknowledge');
      await tracker.promise;
      expect(tracker.resolved).toBe(true);
      // Auto-mode → kafkajs commits internally; the actor never calls commitOffsets.
      expect(mock.consumer_.committed).toEqual([]);
    } finally {
      await sys.terminate();
    }
  });

  test('a negative reply rejects the handler, so the offset is not committed', async () => {
    const sys = quietSystem('kafka-on-reply-negative');
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1' })
        .withTopics(['orders']);
      const { mock } = await bootActor(sys, kafkaOptions, 'negative');
      const tracker = mock.consumer_.push('orders', 0, '7');
      await tracker.promise;
      expect(tracker.rejected).toBe(true);
      expect(tracker.rejectError?.message).toContain('test says no');
    } finally {
      await sys.terminate();
    }
  });

  test('no reply within acknowledgmentTimeoutMs rejects the handler', async () => {
    const sys = quietSystem('kafka-on-reply-timeout');
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1' })
        .withTopics(['orders'])
        .withAcknowledgmentTimeoutMs(50);
      const { mock } = await bootActor(sys, kafkaOptions, 'hold');
      const tracker = mock.consumer_.push('orders', 0, '8');
      await tracker.promise;
      expect(tracker.rejected).toBe(true);
      expect(tracker.rejectError?.message).toContain('within 50 ms');
    } finally {
      await sys.terminate();
    }
  });

  test('a target that never acknowledges is named once, however many records time out (#1877)', async () => {
    const log = new RecordingLogger();
    const sysOptions = ActorSystemOptions.create().withLogger(log).withLogLevel(LogLevel.Info);
    const sys = ActorSystem.create('kafka-on-reply-silent', sysOptions);
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1' })
        .withTopics(['orders'])
        .withAcknowledgmentTimeoutMs(50);
      const { mock } = await bootActor(sys, kafkaOptions, 'hold');
      await mock.consumer_.push('orders', 0, '8').promise;
      await mock.consumer_.push('orders', 0, '9').promise;
      const silent = log.records.filter(
        (r) => r.level === 'warn' && r.message.includes('has not acknowledged a single delivery'),
      );
      expect(silent).toHaveLength(1);
      expect(silent[0]!.message).toContain('KafkaActor: target ');
    } finally {
      await sys.terminate();
    }
  });

  test('a reply that is not part of the contract does not acknowledge', async () => {
    const sys = quietSystem('kafka-on-reply-unexpected');
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1' })
        .withTopics(['orders']);
      const { mock, target } = await bootActor(sys, kafkaOptions, 'hold');
      const tracker = mock.consumer_.push('orders', 0, '9');
      await awaitForwarded(target, 1);
      target.received[0]!.replyTo!.tell({ kind: 'done' } as never);
      await tracker.promise;
      expect(tracker.rejected).toBe(true);
    } finally {
      await sys.terminate();
    }
  });

  test('stopping the actor gives up on an outstanding reply instead of holding the disconnect', async () => {
    const sys = quietSystem('kafka-on-reply-stop');
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1' })
        .withTopics(['orders']);
      const { actor, mock, target } = await bootActor(sys, kafkaOptions, 'hold');
      const tracker = mock.consumer_.push('orders', 0, '10');
      await awaitForwarded(target, 1);
      actor.stop();
      await awaitCondition(() => tracker.rejected, {
        timeoutMs: 2_000,
        label: 'teardown rejected the handler waiting for a reply',
      });
      expect(tracker.rejectError?.message).toContain('disconnecting');
    } finally {
      await sys.terminate();
    }
  });

  test('acknowledgment = on-delivery resolves the handler as soon as the record is told', async () => {
    const sys = quietSystem('kafka-on-delivery');
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1' })
        .withTopics(['orders'])
        .withAcknowledgment('on-delivery');
      const { mock, target } = await bootActor(sys, kafkaOptions, 'hold');
      const tracker = mock.consumer_.push('orders', 0, '42');
      await tracker.promise;
      expect(tracker.resolved).toBe(true);
      await awaitForwarded(target, 1);
      await sleep(SETTLE_MS); // the upper half of "exactly one"; see SETTLE_MS
      expect(target.received).toHaveLength(1);
      expect(target.received[0]!.offset).toBe('42');
      expect(target.received[0]!.replyTo).toBeUndefined();
      expect(mock.consumer_.committed).toEqual([]);
    } finally {
      await sys.terminate();
    }
  });

  test('the consumer start is logged with the effective commit mode and acknowledgment', async () => {
    const log = new RecordingLogger();
    const sysOptions = ActorSystemOptions.create().withLogger(log).withLogLevel(LogLevel.Info);
    const sys = ActorSystem.create('kafka-log-mode', sysOptions);
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1' })
        .withTopics(['orders']);
      await bootActor(sys, kafkaOptions);
      const started = log.records.filter((record) => record.message.includes("consumer group 'g1' started"));
      expect(started).toHaveLength(1);
      expect(started[0]!.level).toBe('info');
      expect(started[0]!.message).toContain('commit mode auto, acknowledgment on-reply (timeout 30000 ms)');
    } finally {
      await sys.terminate();
    }
  });
});

describe('KafkaActor — manual commit (#2)', () => {
  test('eachMessage stays pending until a commit command arrives', async () => {
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create('kafka-manual', sysOptions);
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1', commitMode: 'manual' })
        .withTopics(['orders']);
      const { actor, mock, target } = await bootActor(sys, kafkaOptions);
      expect(mock.consumer_.manualCommitConfigured).toBe(true);

      const tracker = mock.consumer_.push('orders', 0, '42');
      // Waiting on the forwarded record is what makes the two "still pending"
      // assertions below mean anything: under a fixed sleep an unresolved
      // tracker could equally mean the pump had not run yet.
      await awaitForwarded(target, 1);
      await sleep(SETTLE_MS); // the two "still pending" claims are absences
      expect(target.received).toHaveLength(1);
      // Still pending — manual mode hasn't received commit yet.
      expect(tracker.resolved).toBe(false);
      expect(tracker.rejected).toBe(false);

      actor.tell({ kind: 'commit', topic: 'orders', partition: 0, offset: '42' });
      await tracker.promise;
      expect(tracker.resolved).toBe(true);
      // Committed offset is `next` = 43.
      expect(mock.consumer_.committed).toEqual([{ topic: 'orders', partition: 0, offset: '43' }]);
    } finally {
      await sys.terminate();
    }
  });

  test('nack rejects the pending promise and skips the commit', async () => {
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create('kafka-nack', sysOptions);
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1', commitMode: 'manual' })
        .withTopics(['orders']);
      const { actor, mock, target } = await bootActor(sys, kafkaOptions);
      const tracker = mock.consumer_.push('orders', 1, '7');
      await awaitForwarded(target, 1);
      actor.tell({ kind: 'negativeAcknowledgment', topic: 'orders', partition: 1, offset: '7', reason: 'bad data' });
      await tracker.promise;
      expect(tracker.rejected).toBe(true);
      expect(tracker.rejectError?.message).toBe('bad data');
      expect(mock.consumer_.committed).toEqual([]);
    } finally {
      await sys.terminate();
    }
  });

  test('commit-timeout rejects the pending promise after commitTimeoutMs', async () => {
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create('kafka-timeout', sysOptions);
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1', commitMode: 'manual', commitTimeoutMs: 60 })
        .withTopics(['orders']);
      const { mock } = await bootActor(sys, kafkaOptions);
      const tracker = mock.consumer_.push('orders', 0, '99');
      await tracker.promise; // wait for the timeout to fire
      expect(tracker.rejected).toBe(true);
      expect(tracker.rejectError?.message).toMatch(/no commit\/nack/);
      expect(mock.consumer_.committed).toEqual([]);
    } finally {
      await sys.terminate();
    }
  });

  test('commit for unknown / already-committed offset is a silent no-op', async () => {
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create('kafka-unknown', sysOptions);
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1', commitMode: 'manual' })
        .withTopics(['orders']);
      const { actor, mock } = await bootActor(sys, kafkaOptions);
      // No push — no pending entry.  Commit shouldn't throw.
      actor.tell({ kind: 'commit', topic: 'orders', partition: 0, offset: '0' });
      // An absence cannot be polled: `committed` is already empty, so a
      // predicate over it returns at t=0.  This is the turn in which a commit
      // for an offset nobody is waiting on would show up.
      await sleep(30);
      expect(mock.consumer_.committed).toEqual([]);
    } finally {
      await sys.terminate();
    }
  });

  test('multiple in-flight commits across partitions resolve independently', async () => {
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create('kafka-multi', sysOptions);
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1', commitMode: 'manual' })
        .withTopics(['orders']);
      const { actor, mock, target } = await bootActor(sys, kafkaOptions);
      const t1 = mock.consumer_.push('orders', 0, '10');
      const t2 = mock.consumer_.push('orders', 1, '20');
      const t3 = mock.consumer_.push('orders', 2, '30');
      // All three pumps have run by the time all three records landed; the
      // assertion below is then an absence — none of them may have resolved
      // without a commit — so it gets a settle rather than a poll.
      await awaitForwarded(target, 3);
      await sleep(SETTLE_MS); // "none resolved" is an absence, so it is a settle
      expect(t1.resolved || t2.resolved || t3.resolved).toBe(false);

      // Commit them out of order to verify the map doesn't care.
      actor.tell({ kind: 'commit', topic: 'orders', partition: 1, offset: '20' });
      actor.tell({ kind: 'commit', topic: 'orders', partition: 2, offset: '30' });
      actor.tell({ kind: 'commit', topic: 'orders', partition: 0, offset: '10' });
      await Promise.all([t1.promise, t2.promise, t3.promise]);
      expect([t1.resolved, t2.resolved, t3.resolved]).toEqual([true, true, true]);
      // Each committed at next-offset.  Order matches the cmd arrival.
      expect(mock.consumer_.committed.map((c) => `${c.partition}:${c.offset}`)).toEqual(['1:21', '2:31', '0:11']);
    } finally {
      await sys.terminate();
    }
  });

  test('actor.stop() rejects every pending commit so kafkajs disconnects cleanly', async () => {
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create('kafka-stop', sysOptions);
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1', commitMode: 'manual' })
        .withTopics(['orders']);
      const { actor, mock, target } = await bootActor(sys, kafkaOptions);
      const pushed = mock.consumer_.push('orders', 0, '5');
      await awaitForwarded(target, 1);
      actor.stop();
      await pushed.promise;
      expect(pushed.rejected).toBe(true);
      expect(pushed.rejectError?.message).toMatch(/disconnecting/);
    } finally {
      await sys.terminate();
    }
  });

  test('large offset values stay exact via BigInt arithmetic', async () => {
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create('kafka-bigint', sysOptions);
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1', commitMode: 'manual' })
        .withTopics(['orders']);
      const { actor, mock, target } = await bootActor(sys, kafkaOptions);
      // Offset close to Number.MAX_SAFE_INTEGER + a few — Number arithmetic
      // would lose precision; BigInt arithmetic stays exact.
      const big = '9007199254740993'; // 2^53 + 1
      const tracker = mock.consumer_.push('orders', 0, big);
      await awaitForwarded(target, 1);
      actor.tell({ kind: 'commit', topic: 'orders', partition: 0, offset: big });
      await tracker.promise;
      expect(mock.consumer_.committed[0]?.offset).toBe('9007199254740994');
    } finally {
      await sys.terminate();
    }
  });
});

describe('KafkaActor — options parsing', () => {
  test('commitMode + commitTimeoutMs flow through to the consumer pump', async () => {
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create('kafka-options', sysOptions);
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['x:9092'])
        .withConsumer({ groupId: 'g', commitMode: 'manual', commitTimeoutMs: 100 })
        .withTopics(['t']);
      const { mock } = await bootActor(sys, kafkaOptions);
      // run() must have been called with autoCommit: false.
      expect(mock.consumer_.manualCommitConfigured).toBe(true);
    } finally {
      await sys.terminate();
    }
  });

  test('with no producer block anywhere, the producer gets the built-in defaults (#1845 G10)', async () => {
    // reference.conf publishes no producer leaf, so these two are decided by
    // `builtInDefaultOptions` alone — an idempotent producer by accident would
    // need the cluster's idempotence ACL, and auto-created topics would hide a
    // typo'd topic name.
    const sys = createTestActorSystem({ name: 'kafka-producer-defaults' });
    try {
      const kafkaOptions = KafkaOptions.create().withBrokers(['fake:9092']);
      const { mock } = await bootActor(sys, kafkaOptions);
      expect(mock.producerConfigs[0]).toEqual({ idempotent: false, allowAutoTopicCreation: false });
    } finally {
      await sys.terminate();
    }
  });

  test('HOCON producer { … } reaches the kafkajs producer (#871)', async () => {
    const sys = createTestActorSystem({
      name: 'kafka-producer-hocon',
      // A nested literal, never a dotted top-level key: `{'actor-ts.io.…': x}`
      // stays a literal key in the tree, so `hasPath` would resolve the
      // *reference.conf* value instead and the assertion would prove nothing.
      config: {
        'actor-ts': {
          io: { broker: { kafka: { producer: { idempotent: true } } } },
        },
      },
    });
    try {
      const kafkaOptions = KafkaOptions.create().withBrokers(['fake:9092']);
      const { mock } = await bootActor(sys, kafkaOptions);
      // `idempotent` comes from HOCON; `allowAutoTopicCreation` was not named
      // there and keeps its built-in default rather than being blanked out by
      // the shallow merge — the whole reason the reader rebuilds the block.
      expect(mock.producerConfigs[0]).toEqual({ idempotent: true, allowAutoTopicCreation: false });
    } finally {
      await sys.terminate();
    }
  });

  test('a constructor producer block still wins over HOCON (#871)', async () => {
    const sys = createTestActorSystem({
      name: 'kafka-producer-precedence',
      config: {
        'actor-ts': {
          io: { broker: { kafka: { producer: { idempotent: true, 'allow-auto-topic-creation': true } } } },
        },
      },
    });
    try {
      const kafkaOptions = KafkaOptions.create().withBrokers(['fake:9092']).withProducer({ idempotent: false });
      const { mock } = await bootActor(sys, kafkaOptions);
      // The leaf the constructor named wins; the sibling HOCON set survives
      // underneath it, because the group is merged per leaf (#975).
      expect(mock.producerConfigs[0]).toEqual({ idempotent: false, allowAutoTopicCreation: true });
    } finally {
      await sys.terminate();
    }
  });

  test('withConsumer({ groupId }) keeps a HOCON consumer.commit-mode = manual (#975)', async () => {
    const sys = createTestActorSystem({
      name: 'kafka-consumer-precedence',
      config: {
        'actor-ts': {
          io: {
            broker: {
              kafka: {
                consumer: {
                  'group-id': 'from-hocon',
                  'commit-mode': 'manual',
                  'commit-timeout': '5s',
                  'from-beginning': true,
                },
              },
            },
          },
        },
      },
    });
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'orders' })
        .withTopics(['orders']);
      const { mock, instance } = await bootActor(sys, kafkaOptions);
      // Field by field: the one leaf code named, and every leaf it did not.
      expect(instance.publicResolvedOptions().consumer).toEqual({
        groupId: 'orders',
        commitMode: 'manual',
        commitTimeoutMs: 5_000,
        fromBeginning: true,
      });
      // And the pump honours it: kafkajs was told not to auto-commit.
      expect(mock.consumer_.manualCommitConfigured).toBe(true);
    } finally {
      await sys.terminate();
    }
  });

  test('an undefined leaf in withConsumer does not shadow the HOCON one (#975)', async () => {
    const sys = createTestActorSystem({
      name: 'kafka-consumer-undefined-leaf',
      config: { 'actor-ts': { io: { broker: { kafka: { consumer: { 'commit-mode': 'manual' } } } } } },
    });
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'orders', commitMode: undefined })
        .withTopics(['orders']);
      const { instance } = await bootActor(sys, kafkaOptions);
      expect(instance.publicResolvedOptions().consumer).toEqual({ groupId: 'orders', commitMode: 'manual' });
    } finally {
      await sys.terminate();
    }
  });

  test('HOCON acknowledgment leaves reach the resolved options', async () => {
    const sys = createTestActorSystem({
      name: 'kafka-acknowledgment-hocon',
      config: {
        'actor-ts': {
          io: {
            broker: {
              kafka: {
                acknowledgment: 'on-delivery',
                'acknowledgment-timeout': '2s',
              },
            },
          },
        },
      },
    });
    try {
      const kafkaOptions = KafkaOptions.create().withBrokers(['fake:9092']).withConsumer({ groupId: 'g' }).withTopics(['t']);
      const { instance } = await bootActor(sys, kafkaOptions);
      expect(instance.publicResolvedOptions().acknowledgment).toBe('on-delivery');
      expect(instance.publicResolvedOptions().acknowledgmentTimeoutMs).toBe(2_000);
    } finally {
      await sys.terminate();
    }
  });
});

describe('KafkaActor — subscriptions across a reconnect (#504)', () => {
  test('configured topics are subscribed with the configured fromBeginning', async () => {
    const sys = createTestActorSystem({ name: 'kafka-sub-config' });
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1', fromBeginning: true })
        .withTopics(['orders', 'invoices']);
      const { mock } = await bootActor(sys, kafkaOptions);
      expect(mock.consumer_.subscribed).toEqual([
        { topic: 'orders', fromBeginning: true },
        { topic: 'invoices', fromBeginning: true },
      ]);
    } finally {
      await sys.terminate();
    }
  });

  test('configured topics are re-subscribed on the reconnect consumer', async () => {
    const sys = createTestActorSystem({ name: 'kafka-sub-reconnect' });
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1' })
        .withTopics(['orders'])
        .withReconnect({ initialDelayMs: 10, maxDelayMs: 20, factor: 1 });
      const { mock, instance } = await bootActor(sys, kafkaOptions);
      const firstConsumer = mock.consumer_;
      const firstProducer = mock.producer_;

      await reconnect(instance);
      expect(instance.publicConnectionState()).toBe('connected');
      expect(mock.consumers).toHaveLength(2);
      // The dead clients were disconnected rather than leaked (#504).
      expect(firstConsumer.disconnected).toBe(true);
      expect(firstProducer.disconnected).toBe(true);
      expect(mock.consumer_.subscribedTopics).toEqual(['orders']);
    } finally {
      await sys.terminate();
    }
  });

  test('a topic added at runtime survives a reconnect', async () => {
    const sys = createTestActorSystem({ name: 'kafka-sub-runtime' });
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1' })
        .withTopics(['orders'])
        .withReconnect({ initialDelayMs: 10, maxDelayMs: 20, factor: 1 });
      const { actor, mock, instance } = await bootActor(sys, kafkaOptions);

      actor.tell({ kind: 'subscribe', topic: 'audit' });
      await awaitCondition(() => mock.consumer_.subscribedTopics.length >= 2, {
        timeoutMs: 4_000,
        label: 'the runtime topic reached the live consumer',
      });
      // The topic set is asserted exactly; see SETTLE_MS.
      await sleep(SETTLE_MS);
      expect(mock.consumer_.subscribedTopics).toEqual(['audit', 'orders']);

      await reconnect(instance);
      expect(mock.consumers).toHaveLength(2);
      expect(mock.consumer_.subscribedTopics).toEqual(['audit', 'orders']);
    } finally {
      await sys.terminate();
    }
  });

  test('a subscribe issued while disconnected lands on the next connect', async () => {
    const sys = createTestActorSystem({ name: 'kafka-sub-offline' });
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1' })
        .withTopics(['orders'])
        .withReconnect({ initialDelayMs: 80, maxDelayMs: 80, factor: 1 });
      const { actor, mock, instance } = await bootActor(sys, kafkaOptions);

      instance.publicSimulateLoss();
      expect(instance.publicConnectionState()).toBe('disconnected');
      actor.tell({ kind: 'subscribe', topic: 'audit' });
      // The desired set is the only place an offline subscribe can be seen —
      // there is no consumer to apply it to yet.  Waiting for it here is what
      // makes the reconnect below prove a *replay* rather than a fresh
      // subscribe that happened to arrive after the new consumer existed.
      await awaitCondition(() => instance.publicDesiredCount() >= 2, {
        timeoutMs: 4_000,
        label: 'the offline subscribe was remembered',
      });
      await awaitCondition(() => mock.consumers.length >= 2 && instance.publicConnectionState() === 'connected', {
        timeoutMs: 4_000,
        label: 'the backoff retry connected and applied the remembered topic',
      });
      // The topic set is asserted exactly; see SETTLE_MS.
      await sleep(SETTLE_MS);
      expect(instance.publicConnectionState()).toBe('connected');
      // Not dropped on the floor while offline — applied on the reconnect.
      expect(mock.consumer_.subscribedTopics).toEqual(['audit', 'orders']);
    } finally {
      await sys.terminate();
    }
  });

  test('every subscribe is in before run() so kafkajs sees the full set', async () => {
    const sys = createTestActorSystem({ name: 'kafka-sub-order' });
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1' })
        .withTopics(['a', 'b', 'c']);
      const { mock } = await bootActor(sys, kafkaOptions);
      // run() captures eachMessage — a push only works once it has been
      // called, and the subscriptions must already be recorded by then.
      expect(mock.consumer_.subscribedTopics).toEqual(['a', 'b', 'c']);
      expect(() => mock.consumer_.push('a', 0, '1')).not.toThrow();
    } finally {
      await sys.terminate();
    }
  });
});

describe('KafkaActor — heartbeat (#78)', () => {
  test('heartbeat command forwards to the captured kafkajs callback', async () => {
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create('kafka-hb-1', sysOptions);
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1', commitMode: 'manual', commitTimeoutMs: 1_000 })
        .withTopics(['orders']);
      const { actor, mock, target } = await bootActor(sys, kafkaOptions);
      const tracker = mock.consumer_.push('orders', 0, '7');
      await awaitForwarded(target, 1);

      // Three heartbeats while the handler is "busy".
      actor.tell({ kind: 'heartbeat', topic: 'orders', partition: 0, offset: '7' });
      actor.tell({ kind: 'heartbeat', topic: 'orders', partition: 0, offset: '7' });
      actor.tell({ kind: 'heartbeat', topic: 'orders', partition: 0, offset: '7' });
      await awaitCondition(() => tracker.heartbeats >= 3, {
        timeoutMs: 4_000,
        label: 'all three heartbeats reached the kafkajs callback',
      });
      // Three commands, three heartbeats — not four; see SETTLE_MS.
      await sleep(SETTLE_MS);
      expect(tracker.heartbeats).toBe(3);

      // Commit completes the in-flight cleanly — heartbeat must not have
      // affected offset state.
      actor.tell({ kind: 'commit', topic: 'orders', partition: 0, offset: '7' });
      await tracker.promise;
      expect(tracker.resolved).toBe(true);
      expect(mock.consumer_.committed).toEqual([{ topic: 'orders', partition: 0, offset: '8' }]);
    } finally {
      await sys.terminate();
    }
  });

  test('heartbeat for an unknown / already-committed offset is a silent no-op', async () => {
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create('kafka-hb-2', sysOptions);
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1', commitMode: 'manual' })
        .withTopics(['orders']);
      const { actor, mock } = await bootActor(sys, kafkaOptions);
      // No push — pendingCommits is empty.  Stray heartbeats from a
      // racing handler must not crash the actor.
      actor.tell({ kind: 'heartbeat', topic: 'orders', partition: 0, offset: '999' });
      actor.tell({ kind: 'heartbeat', topic: 'unknown', partition: 5, offset: '0' });
      // An absence, and one whose observable side is a *crash* that did not
      // happen — there is nothing to poll for, only a turn to give away.
      await sleep(SETTLE_MS);
      expect(mock.consumer_.committed).toEqual([]);
    } finally {
      await sys.terminate();
    }
  });

  test('withAutoHeartbeat schedules periodic heartbeats and clears on completion', async () => {
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create('kafka-hb-3', sysOptions);
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1', commitMode: 'manual', commitTimeoutMs: 1_000 })
        .withTopics(['orders']);
      const { actor, mock, target } = await bootActor(sys, kafkaOptions);
      const tracker = mock.consumer_.push('orders', 0, '11');
      await awaitForwarded(target, 1);

      // Tight 25ms cadence so a 120ms body fires ~4-5 heartbeats.  The body's
      // delay IS the assertion here: the claim is that a handler that runs
      // this long gets that many heartbeats, so it cannot be shortened into a
      // poll without deleting what is under test.
      const result = await withAutoHeartbeat(
        { kafka: actor, record: { topic: 'orders', partition: 0, offset: '11' }, everyMs: 25 },
        async () => {
          await sleep(120); // the elapsed time IS the assertion
          return 'done';
        },
      );
      expect(result).toBe('done');
      // Heartbeats fire on a setInterval — count is approximate but
      // must be >= 3 (otherwise the helper's not actually firing).
      expect(tracker.heartbeats).toBeGreaterThanOrEqual(3);

      actor.tell({ kind: 'commit', topic: 'orders', partition: 0, offset: '11' });
      await tracker.promise;
      // After commit the timer is gone — wait a full cadence and
      // verify no more heartbeats fired.  An absence over elapsed time: the
      // counter staying flat is only meaningful *because* more than one
      // 25 ms cadence passed, so this is the assertion, not a wait before it.
      const finalCount = tracker.heartbeats;
      await sleep(60); // more than one cadence with no new heartbeat — an absence
      expect(tracker.heartbeats).toBe(finalCount);
    } finally {
      await sys.terminate();
    }
  });

  test('withAutoHeartbeat clears the timer when the body throws', async () => {
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create('kafka-hb-4', sysOptions);
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1', commitMode: 'manual' })
        .withTopics(['orders']);
      const { actor, mock, target } = await bootActor(sys, kafkaOptions);
      const tracker = mock.consumer_.push('orders', 0, '13');
      await awaitForwarded(target, 1);

      // The body's delay is the fixture: it has to outlast the 20 ms cadence,
      // or the timer under test never fires before the throw.
      await expect(
        withAutoHeartbeat({ kafka: actor, record: { topic: 'orders', partition: 0, offset: '13' }, everyMs: 20 }, async () => {
          await sleep(50); // must outlast the cadence
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');

      // Brief drain so any heartbeat `tell()`s already on the actor's
      // mailbox at throw-time finish processing before we sample.
      await sleep(30);
      const countAfterDrain = tracker.heartbeats;
      // Timer must be cleared even on throw — otherwise a lingering
      // setInterval would keep telling heartbeats forever.  After
      // another full cadence, the counter must stay flat.
      await sleep(60);
      expect(tracker.heartbeats).toBe(countAfterDrain);

      actor.tell({ kind: 'negativeAcknowledgment', topic: 'orders', partition: 0, offset: '13' });
      await tracker.promise;
      expect(tracker.rejected).toBe(true);
    } finally {
      await sys.terminate();
    }
  });
});

/** Every `DeadLetter` whose message is a Kafka record. */
function collectDeadLetteredRecords(sys: ActorSystem): KafkaRecord[] {
  const seen: KafkaRecord[] = [];
  sys.eventStream.subscribe(
    sys.spawnAnonymous(
      () =>
        new (class extends Actor<DeadLetter> {
          override onReceive(letter: DeadLetter): void {
            const message = letter.message as Partial<KafkaRecord> | null;
            if (typeof message === 'object' && message !== null && typeof message.offset === 'string') {
              seen.push(message as KafkaRecord);
            }
          }
        })(),
    ),
    DeadLetter,
  );
  return seen;
}

/** Push one record `times` times — kafkajs re-reading an uncommitted offset — and settle each handler. */
async function rereadAuto(
  consumer: MockConsumer,
  offset: string,
  times: number,
): Promise<Array<(typeof consumer.inflight)[number]>> {
  const trackers: Array<(typeof consumer.inflight)[number]> = [];
  for (let index = 0; index < times; index++) {
    const tracker = consumer.push('orders', 0, offset);
    await tracker.promise;
    trackers.push(tracker);
  }
  return trackers;
}

describe('KafkaActor — the poison-message policy (#991)', () => {
  test('without a deadLetter block a failing record is left uncommitted every time, without limit', async () => {
    const sys = quietSystem('kafka-poison-off');
    try {
      const deadLettered = collectDeadLetteredRecords(sys);
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1' })
        .withTopics(['orders']);
      const { mock, target } = await bootActor(sys, kafkaOptions, 'negative');
      const trackers = await rereadAuto(mock.consumer_, '42', 5);
      expect(trackers.map((tracker) => tracker.rejected)).toEqual([true, true, true, true, true]);
      expect(target.received.map((record) => record.deliveryAttempt)).toEqual([
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
      await sleep(SETTLE_MS); // the claim is "nothing dead-lettered"; see SETTLE_MS
      expect(deadLettered).toEqual([]);
    } finally {
      await sys.terminate();
    }
  });

  test('auto-commit: the maxAttempts-th failure resolves the handler, so kafkajs commits past it, and dead-letters it', async () => {
    const sys = quietSystem('kafka-poison-auto');
    try {
      const deadLettered = collectDeadLetteredRecords(sys);
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1' })
        .withTopics(['orders'])
        .withDeadLetter({ maxAttempts: 3 });
      const { mock, target } = await bootActor(sys, kafkaOptions, 'negative');
      const trackers = await rereadAuto(mock.consumer_, '42', 3);
      expect(trackers.map((tracker) => tracker.rejected)).toEqual([true, true, false]);
      expect(trackers[2]!.resolved).toBe(true);
      expect(target.received.map((record) => record.deliveryAttempt)).toEqual([1, 2, 3]);
      await awaitCondition(() => deadLettered.length === 1, { timeoutMs: 4_000, label: 'the record was dead-lettered' });
      expect(deadLettered[0]!.offset).toBe('42');
      expect(deadLettered[0]!.deliveryAttempt).toBe(3);
    } finally {
      await sys.terminate();
    }
  });

  test('auto-commit: action drop moves on past the record and publishes no dead letter', async () => {
    const sys = quietSystem('kafka-poison-drop');
    try {
      const deadLettered = collectDeadLetteredRecords(sys);
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1' })
        .withTopics(['orders'])
        .withDeadLetter({ maxAttempts: 2, action: 'drop' });
      const { mock } = await bootActor(sys, kafkaOptions, 'negative');
      const trackers = await rereadAuto(mock.consumer_, '42', 2);
      expect(trackers.map((tracker) => tracker.rejected)).toEqual([true, false]);
      await sleep(SETTLE_MS); // the claim is "nothing dead-lettered"; see SETTLE_MS
      expect(deadLettered).toEqual([]);
    } finally {
      await sys.terminate();
    }
  });

  test('a different offset is a different record, with a count of its own', async () => {
    const sys = quietSystem('kafka-poison-per-offset');
    try {
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1' })
        .withTopics(['orders'])
        .withDeadLetter({ maxAttempts: 2 });
      const { mock } = await bootActor(sys, kafkaOptions, 'negative');
      const first = await rereadAuto(mock.consumer_, '42', 1);
      const second = await rereadAuto(mock.consumer_, '43', 1);
      expect([...first, ...second].map((tracker) => tracker.rejected)).toEqual([true, true]);
    } finally {
      await sys.terminate();
    }
  });

  test('manual commit: the maxAttempts-th nack commits the offset itself and dead-letters the record', async () => {
    const sys = quietSystem('kafka-poison-manual');
    try {
      const deadLettered = collectDeadLetteredRecords(sys);
      const kafkaOptions = KafkaOptions.create()
        .withBrokers(['fake:9092'])
        .withConsumer({ groupId: 'g1', commitMode: 'manual' })
        .withTopics(['orders'])
        .withDeadLetter({ maxAttempts: 2 });
      const { actor, mock, target } = await bootActor(sys, kafkaOptions);
      const trackers: Array<(typeof mock.consumer_.inflight)[number]> = [];
      for (let index = 0; index < 2; index++) {
        const tracker = mock.consumer_.push('orders', 0, '42');
        await awaitForwarded(target, index + 1);
        actor.tell({ kind: 'negativeAcknowledgment', topic: 'orders', partition: 0, offset: '42' });
        await tracker.promise;
        trackers.push(tracker);
      }
      expect(trackers.map((tracker) => tracker.rejected)).toEqual([true, false]);
      // One past the record, the offset kafkajs reads next.
      expect(mock.consumer_.committed).toEqual([{ topic: 'orders', partition: 0, offset: '43' }]);
      await awaitCondition(() => deadLettered.length === 1, { timeoutMs: 4_000, label: 'the record was dead-lettered' });
    } finally {
      await sys.terminate();
    }
  });
});
