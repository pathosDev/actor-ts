import { match } from 'ts-pattern';
import type { Config } from '../../config/Config.js';
import { ConfigKeys } from '../../config/ConfigKeys.js';
import type { RetiredLeaves } from '../../config/RetiredKeys.js';
import type { ActorRef } from '../../ActorRef.js';
import { Lazy } from '../../util/Lazy.js';
import { lazyImportModule } from '../../util/LazyImport.js';
import {
  BrokerAcknowledgmentTracker,
  BrokerDeliveryNotAcknowledgedError,
  BrokerSilentTargetWatch,
  type BrokerDeliveryReply,
} from './BrokerAcknowledgment.js';
import { BrokerActor, type OutboundEnvelope } from './BrokerActor.js';
import {
  DEFAULT_BROKER_ACKNOWLEDGMENT_MODE,
  DEFAULT_BROKER_ACKNOWLEDGMENT_TIMEOUT_MS,
  readBrokerAcknowledgmentOptionsFromConfig,
  readBrokerDeadLetterOptionsFromConfig,
} from './BrokerOptions.js';
import {
  BrokerDeliveryAttemptCounter,
  resolveBrokerPoisonMessagePolicy,
  type BrokerPoisonMessagePolicy,
} from './BrokerPoisonMessages.js';
import { toBrokerDriverTls } from './BrokerTls.js';
import type { BrokerDriverTlsOptions } from './BrokerTls.js';
import { KafkaOptionsValidator } from './KafkaOptions.js';
import type { KafkaOptions, KafkaOptionsType } from './KafkaOptions.js';

/** Inbound Kafka record delivered to subscribers. */
export type KafkaRecord = {
  readonly topic: string;
  readonly partition: number;
  readonly offset: string;
  readonly key: Uint8Array | null;
  readonly value: Uint8Array | null;
  readonly timestamp: string;
  readonly headers: Readonly<Record<string, Uint8Array | string | null>>;
  /**
   * Which delivery of this record this is, from 1 — present under a
   * `deadLetter` policy (#991), whose count it is.  Kafka keeps no count of
   * its own, so the actor counts per `(topic, partition, offset)`, in memory:
   * a restart, or a rebalance that moves the partition to another member,
   * numbers the record from 1 again.
   */
  readonly deliveryAttempt?: number;
  /**
   * Where the target replies `{ kind: 'acknowledgment' }` once it has
   * processed the record — present only under `acknowledgment: 'on-reply'`
   * with `commitMode: 'auto'`, the default.  See `acknowledgeDelivery`.
   */
  readonly replyTo?: ActorRef<BrokerDeliveryReply>;
};

/** Outbound Kafka publish envelope.  `key` / `partition` optional. */
export type KafkaPublish = {
  readonly topic: string;
  readonly value: Uint8Array | string;
  readonly key?: Uint8Array | string;
  readonly partition?: number;
  readonly headers?: Readonly<Record<string, string | Uint8Array>>;
};

/**
 * Offset-commit policy (#2):
 *
 *   - `'auto'` (the default) — kafkajs commits the offsets whose handler
 *     resolved, and the actor resolves it as `acknowledgment` says.  Under
 *     the default `'on-reply'` that is once the target replied
 *     `{ kind: 'acknowledgment' }` — **at-least-once**: a negative reply, no
 *     reply in time, or a crash leaves the offset uncommitted and the record
 *     is read again, so handlers must be idempotent.  Under `'on-delivery'`
 *     it is as soon as the record is in the target's mailbox —
 *     **at-most-once**: a record lost from there is never read again (#975).
 *   - `'manual'` — the consumer pump pauses on each message and
 *     waits for an explicit `{ kind: 'commit', topic, partition,
 *     offset }` command before resolving the kafkajs promise and
 *     advancing the partition.  Combined with idempotent producing,
 *     this gives "exactly-once-with-processing" semantics.
 *     `acknowledgment` does not apply.
 */
export type KafkaCommitMode = 'auto' | 'manual';

/** Publish a record via the actor's producer. */
type PublishCommand = { readonly kind: 'publish'; readonly publish: KafkaPublish };

/**
 * Add a topic to the running consumer at runtime.  The topic becomes
 * *desired* state: it is re-subscribed on every reconnect, and one sent
 * while the actor is disconnected lands on the next connect instead of
 * being dropped.
 */
type SubscribeCommand = { readonly kind: 'subscribe'; readonly topic: string };

/**
 * Per-topic restore payload for the desired-subscription set.  Only
 * `fromBeginning` differs per topic: configured topics inherit
 * `consumer.fromBeginning`, a runtime add starts at the current offset.
 */
type KafkaSubscription = {
  readonly fromBeginning: boolean;
};

/**
 * Commit the offset for a message that was delivered in
 * `commitMode: 'manual'` mode.  The pump's `eachMessage` promise
 * resolves; kafkajs commits `offset + 1` and reads the next message
 * on this partition.  Sending `commit` outside manual-commit mode
 * is silently ignored.
 */
type CommitCommand = { readonly kind: 'commit'; readonly topic: string; readonly partition: number; readonly offset: string };

/**
 * Negative-acknowledge a manual-commit message — the offset is
 * **not** committed and the eachMessage promise rejects, so
 * kafkajs treats the partition as having failed: on rebalance /
 * restart the same offset will be re-delivered.  The optional
 * `reason` shows up in the actor's warn log.
 */
type NegativeAcknowledgmentCommand = {
  readonly kind: 'negativeAcknowledgment';
  readonly topic: string;
  readonly partition: number;
  readonly offset: string;
  readonly reason?: string;
};

/**
 * Bump the consumer's session-deadline mid-processing (#78).
 * `commitMode: 'manual'` pauses the eachMessage pump until the
 * handler ack's; if the handler runs longer than the consumer's
 * `sessionTimeoutMs` (kafkajs default 30 s) the broker evicts the
 * member, the partition rebalances, and the message is
 * re-delivered after the rebalance settles.
 *
 * `heartbeat` invokes the captured kafkajs `heartbeat()` callback
 * for the still-pending record, which restarts the session clock
 * without touching the offset.  Send it periodically from any
 * handler that's likely to exceed `sessionTimeoutMs / 3`; the
 * `withAutoHeartbeat()` helper schedules it for you.  Heartbeats
 * for an unknown / already-committed record are a silent no-op.
 */
type HeartbeatCommand = {
  readonly kind: 'heartbeat';
  readonly topic: string;
  readonly partition: number;
  readonly offset: string;
};

export type KafkaCommand = PublishCommand | SubscribeCommand | CommitCommand | NegativeAcknowledgmentCommand | HeartbeatCommand;

/**
 * Kafka producer + consumer in one actor, backed by `kafkajs`.  When
 * `consumer.groupId` is set, a consumer is started after `connectImplementation`
 * and consumed records are delivered to `target`.  When a producer is
 * the only goal, leave `consumer` and `topics` empty.
 *
 * **Offset-commit semantics.**
 *
 *   - `commitMode: 'auto'` (default) with `acknowledgment: 'on-reply'`
 *     (default) — the actor `ask`s the target with each record and kafkajs
 *     commits it only after the target replied `{ kind: 'acknowledgment' }`
 *     → **at-least-once** (#975).  A negative reply or no reply within
 *     `acknowledgmentTimeoutMs` rejects kafkajs's handler, so the offset is
 *     not committed and the record is read again.
 *   - `commitMode: 'auto'` with `acknowledgment: 'on-delivery'` — committed
 *     once the record is in the target's mailbox → **at-most-once**.
 *   - `commitMode: 'manual'` — pump pauses on each message and waits
 *     for an explicit `commit` command from the handler (#2).  The
 *     handler is responsible for sending exactly one `commit` (or
 *     `nack`) per delivered record.  If neither arrives within
 *     `commitTimeoutMs` the pump rejects internally, kafkajs treats
 *     the partition as failed, and re-delivery happens on rebalance.
 *     Produces **exactly-once-with-processing**: a message that
 *     successfully passed through `commit` is committed; a crash or
 *     `nack` re-delivers.
 *
 * **Poison messages** (#991).  A record that keeps failing is read again
 * without limit.  With a `deadLetter` block the actor counts failures per
 * `(topic, partition, offset)`, and the `maxAttempts`-th one moves the
 * partition past the record instead — in auto-commit mode by resolving
 * kafkajs's handler, in manual mode by committing the offset itself — and
 * publishes the record to `system.deadLetters` (or only logs it, under
 * `action: 'drop'`).
 *
 * In the default mode the target replies on the record's `replyTo`:
 *
 *   class OrderProcessor extends Actor<KafkaRecord> {
 *     async onReceive(rec: KafkaRecord) {
 *       await db.insertOrder(JSON.parse(rec.value!.toString()));
 *       acknowledgeDelivery(rec);   // a throw above means no reply → redelivery
 *     }
 *   }
 *
 * The manual-commit shape:
 *
 *   const kafka = system.spawnAnonymous(() => new KafkaActor(
 *     KafkaOptions.create()
 *       .withBrokers(['kafka:9092'])
 *       .withConsumer({ groupId: 'orders', commitMode: 'manual' })
 *       .withTopics(['orders'])
 *       .withTarget(orderProcessor),
 *   )));
 *
 *   class OrderProcessor extends Actor<KafkaRecord> {
 *     constructor(private readonly kafka: ActorRef<KafkaCommand>) { super(); }
 *     async onReceive(rec: KafkaRecord) {
 *       try {
 *         await db.insertOrder(JSON.parse(rec.value!.toString()));
 *         this.kafka.tell({ kind: 'commit', topic: rec.topic,
 *                            partition: rec.partition, offset: rec.offset });
 *       } catch (e) {
 *         this.kafka.tell({ kind: 'negativeAcknowledgment', topic: rec.topic,
 *                            partition: rec.partition, offset: rec.offset });
 *       }
 *     }
 *   }
 */
export class KafkaActor extends BrokerActor<KafkaOptionsType, KafkaCommand, KafkaPublish, KafkaSubscription> {
  private kafka: KafkaInstanceLike | null = null;
  private producer: KafkaProducerLike | null = null;
  private consumer: KafkaConsumerLike | null = null;
  /**
   * Map of `<topic>|<partition>|<offset>` → in-flight commit promise
   * resolver.  Only populated in `commitMode: 'manual'`; entries are
   * inserted by the eachMessage pump and removed by `commit` /
   * `nack` / the timeout.
   */
  private readonly pendingCommits = new Map<string, PendingCommit>();
  /**
   * The `acknowledgment`-mode replies outstanding on the current consumer —
   * `commitMode: 'auto'` only.  Replaced per connection and cancelled by
   * teardown, so `consumer.disconnect` is not held by handlers waiting for
   * replies that can no longer commit anything.
   */
  private acknowledgments: BrokerAcknowledgmentTracker | null = null;
  /** Names a target that never acknowledges, once — across reconnects (#1877). */
  private readonly silentTargets = new BrokerSilentTargetWatch('KafkaActor', (line) => this.log.warn(line));
  /** The `deadLetter` policy, or `null` for unlimited redelivery (#991).  Resolved on connect. */
  private poisonMessagePolicy: BrokerPoisonMessagePolicy | null = null;
  /**
   * Failed deliveries per `(topic, partition, offset)` — Kafka counts none.
   * Kept across reconnects, because a consumer restart is exactly when kafkajs
   * re-reads an uncommitted record; forgotten once a record is committed or
   * given up on.
   */
  private readonly attempts = new BrokerDeliveryAttemptCounter();

  constructor(options: KafkaOptions = {}) {
    super(options);
  }

  protected configKey(): string {
    return ConfigKeys.io.broker.kafka.root;
  }
  protected builtInDefaultOptions(): Partial<KafkaOptionsType> {
    return {
      ssl: false,
      producer: { idempotent: false, allowAutoTopicCreation: false },
      acknowledgment: DEFAULT_BROKER_ACKNOWLEDGMENT_MODE,
      acknowledgmentTimeoutMs: DEFAULT_BROKER_ACKNOWLEDGMENT_TIMEOUT_MS,
    };
  }
  protected readOptionsFromConfig(config: Config): Partial<KafkaOptionsType> {
    return readKafkaOptionsFromConfig(config);
  }
  /**
   * Both groups hold independent settings, so each is layered per leaf: a
   * HOCON `producer { idempotent = true }` keeps the built-in
   * `allowAutoTopicCreation`, and `withConsumer({ groupId })` keeps a HOCON
   * `consumer.commit-mode = manual` (#975).
   */
  protected override leafMergedOptionGroups(): ReadonlyArray<keyof KafkaOptionsType> {
    return ['producer', 'consumer'];
  }
  protected override retiredLeaves(): RetiredLeaves {
    return RETIRED_KAFKA_LEAVES;
  }
  protected requiredOptions(): ReadonlyArray<keyof KafkaOptionsType> {
    return ['brokers'];
  }
  protected override optionsValidator(): KafkaOptionsValidator {
    return new KafkaOptionsValidator();
  }
  protected endpointLabel(): string {
    const brokers = this.options.brokers;
    return Array.isArray(brokers) ? `kafka://${brokers.join(',')}` : `kafka://${brokers ?? ''}`;
  }

  /** @internal Test seam — override to inject a fake kafkajs module. */
  protected kafkaModule(): Promise<KafkajsModule> {
    return kafkaLazy.get();
  }

  /**
   * Build a `KafkaInstanceLike` from the configured options.  Override
   * in a subclass for tests that want to inject mock producers /
   * consumers without going through the kafkajs peer dep — that's the
   * test seam used by `tests/unit/io/broker/KafkaActor.test.ts`.
   *
   * Overriding this replaces the client config, `ssl` included — override
   * {@link kafkaModule} instead when a test wants to *observe* it.
   */
  protected async createKafkaInstance(): Promise<KafkaInstanceLike> {
    const kafkajs = await this.kafkaModule();
    const Constructor = kafkajs.Kafka ?? (kafkajs as unknown as { default: { Kafka: KafkaConstructor } }).default.Kafka;
    const brokersRaw = this.options.brokers;
    const brokers: ReadonlyArray<string> = Array.isArray(brokersRaw)
      ? brokersRaw
      : (typeof brokersRaw === 'string' ? brokersRaw : '')
          .split(',')
          .map((s: string) => s.trim())
          .filter(Boolean);
    const ssl = this.options.ssl;
    return new Constructor({
      clientId: this.options.clientId,
      brokers: [...brokers],
      // kafkajs's `ssl` is `boolean | tls.ConnectionOptions`; the material
      // form goes through the same driver mapping as every other broker so
      // `serverName` reaches it under Node's `servername` spelling (#743).
      ssl: typeof ssl === 'object' ? toBrokerDriverTls(ssl) : ssl,
      sasl: this.options.sasl,
    });
  }

  protected async connectImplementation(): Promise<void> {
    this.kafka = await this.createKafkaInstance();
    this.producer = this.kafka.producer({
      idempotent: this.options.producer?.idempotent,
      allowAutoTopicCreation: this.options.producer?.allowAutoTopicCreation,
    });
    await this.producer.connect();

    if (this.options.consumer?.groupId) {
      this.consumer = this.kafka.consumer({ groupId: this.options.consumer.groupId });
      await this.consumer.connect();
      // Every subscribe must be in before `run` — kafkajs starts the
      // fetch loop from the subscription set it has at that moment.
      // This restores the whole desired set (configured `topics` plus
      // any runtime additions), which is what makes a runtime topic
      // survive a reconnect.
      await this.applyDesiredSubscriptions();
      const target = this.options.target;
      const manualCommit = this.options.consumer.commitMode === 'manual';
      const commitTimeoutMs = this.options.consumer.commitTimeoutMs ?? 30_000;
      const acknowledgment = this.options.acknowledgment ?? DEFAULT_BROKER_ACKNOWLEDGMENT_MODE;
      const acknowledgmentTimeoutMs = this.options.acknowledgmentTimeoutMs ?? DEFAULT_BROKER_ACKNOWLEDGMENT_TIMEOUT_MS;
      const acknowledgments = new BrokerAcknowledgmentTracker(acknowledgment, acknowledgmentTimeoutMs, this.silentTargets);
      this.acknowledgments = acknowledgments;
      const policy = resolveBrokerPoisonMessagePolicy(this.options);
      this.poisonMessagePolicy = policy;
      // Once per consumer start, so what the actor actually guarantees is in
      // the log rather than only in the options that produced it (#975).
      this.log.info(
        manualCommit
          ? `KafkaActor: consumer group '${this.options.consumer.groupId}' started — commit mode manual `
              + `(commit timeout ${commitTimeoutMs} ms)`
          : `KafkaActor: consumer group '${this.options.consumer.groupId}' started — commit mode auto, `
              + `acknowledgment ${acknowledgment}`
              + (acknowledgment === 'on-reply' ? ` (timeout ${acknowledgmentTimeoutMs} ms)` : ''),
      );

      // We deliberately don't await `run` — it's a long-running pump.
      void this.consumer.run({
        // kafkajs v2: `autoCommit: false` disables the auto-commit
        // path so eachMessage's resolution doesn't trigger a commit.
        // We drive commits from the actor via `commitOffsets` instead.
        autoCommit: !manualCommit,
        eachMessage: async ({ topic, partition, message, heartbeat }: KafkaConsumedMessage): Promise<void> => {
          if (!target) return;
          const key = pendingKey(topic, partition, message.offset);
          const record: KafkaRecord = {
            topic,
            partition,
            offset: message.offset,
            key: message.key,
            value: message.value,
            timestamp: message.timestamp,
            headers: message.headers ?? {},
            ...(policy === null ? {} : { deliveryAttempt: this.attempts.attemptOf(key) }),
          };

          if (!manualCommit) {
            // Resolving this handler is what lets kafkajs commit the offset,
            // so it resolves only when the record may be committed — on the
            // target's acknowledgment under `'on-reply'` (#975).  A rejection
            // leaves the offset uncommitted: kafkajs re-reads the record.
            try {
              await acknowledgments.deliver(target, record);
            } catch (error) {
              const cancelled = error instanceof BrokerDeliveryNotAcknowledgedError && error.cancelled;
              // The cap reached: resolving instead of rethrowing is what lets
              // kafkajs commit the offset and move on to the next record (#991).
              const exhausted = cancelled ? null : this.exhaustedPolicy(policy, key);
              if (exhausted !== null) {
                this.giveUpOnPoisonMessage('kafka', record, `record ${key}`, exhausted.maxAttempts, exhausted);
                return;
              }
              this.log.warn(
                `KafkaActor: ${key} not acknowledged — `
                  + `leaving the offset uncommitted for redelivery: ${(error as Error).message}`,
              );
              throw error;
            }
            this.attempts.forget(key);
            return;
          }

          target.tell(record);

          // Wait for an external `commit` / `nack` before resolving.
          // The promise rejects on `nack`, the timeout, or disconnect
          // cleanup — kafkajs treats a rejected eachMessage as a
          // partition failure → rebalance → re-delivery (#2).
          try {
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(() => {
                this.pendingCommits.delete(key);
                reject(new KafkaDeliveryFailure(`KafkaActor: no commit/nack received for ${key} within ${commitTimeoutMs}ms`));
              }, commitTimeoutMs);
              this.pendingCommits.set(key, {
                done: () => {
                  clearTimeout(timer);
                  resolve();
                },
                fail: (err) => {
                  clearTimeout(timer);
                  reject(err);
                },
                heartbeat,
                topic,
                partition,
                offset: message.offset,
              });
            });
          } catch (error) {
            // Only a nack or a timeout is a failed attempt — a disconnect or
            // a commit the broker refused says nothing about the record.  At
            // the cap the actor commits the offset itself, which is what a
            // target's `commit` would have done (#991).
            const exhausted = error instanceof KafkaDeliveryFailure ? this.exhaustedPolicy(policy, key) : null;
            if (exhausted === null) throw error;
            await this.commitPastPoisonRecord(topic, partition, message.offset);
            this.giveUpOnPoisonMessage('kafka', record, `record ${key}`, exhausted.maxAttempts, exhausted);
            return;
          }
          this.attempts.forget(key);
        },
      });
    }
  }

  protected async disconnectImplementation(): Promise<void> {
    // Give up on every reply still outstanding, for the reason the pending
    // commits below are rejected: kafkajs waits for in-flight handlers.
    this.acknowledgments?.cancelAll('KafkaActor: disconnecting before the target replied');
    this.acknowledgments = null;
    // Reject every still-pending commit so the kafkajs eachMessage
    // pump unwinds cleanly — otherwise consumer.disconnect would
    // hang waiting for the in-flight handler to resolve.
    if (this.pendingCommits.size > 0) {
      for (const pendingCommit of this.pendingCommits.values()) {
        pendingCommit.fail(new Error('KafkaActor: disconnecting before commit/nack arrived'));
      }
      this.pendingCommits.clear();
    }
    const errors: Error[] = [];
    if (this.consumer) {
      try {
        await this.consumer.disconnect();
      } catch (e) {
        errors.push(e as Error);
      }
      this.consumer = null;
    }
    if (this.producer) {
      try {
        await this.producer.disconnect();
      } catch (e) {
        errors.push(e as Error);
      }
      this.producer = null;
    }
    this.kafka = null;
    if (errors.length > 0) {
      this.log.warn(`KafkaActor disconnect: ${errors.map((e) => e.message).join('; ')}`);
    }
  }

  protected override initialSubscriptions(): Iterable<readonly [string, KafkaSubscription]> {
    const fromBeginning = this.options.consumer?.fromBeginning ?? false;
    return (this.options.topics ?? []).map((topic) => [topic, { fromBeginning }] as const);
  }

  /**
   * Subscribe one topic on the live consumer.  Re-subscribing a topic
   * kafkajs already holds is harmless (its subscription set is keyed by
   * topic), which is what lets the whole desired set be replayed on
   * every connect.  There is no counterpart `revokeSubscription`:
   * kafkajs cannot drop a single topic from a running consumer.
   */
  protected override async applySubscription(topic: string, subscription: KafkaSubscription): Promise<void> {
    if (!this.consumer) {
      this.log.warn(`KafkaActor: cannot subscribe to '${topic}' — no consumer configured ` + `(set consumer.groupId)`);
      return;
    }
    await this.consumer.subscribe({ topic, fromBeginning: subscription.fromBeginning });
  }

  protected async dispatchOutgoing(env: OutboundEnvelope<KafkaPublish>): Promise<void> {
    if (!this.producer) throw new Error('KafkaActor: producer not connected');
    const publish = env.payload;
    const value = typeof publish.value === 'string' ? Buffer.from(publish.value) : publish.value;
    const key = publish.key === undefined ? null : typeof publish.key === 'string' ? Buffer.from(publish.key) : publish.key;
    // Header coercion: our `KafkaPublish.headers` API accepts
    // `string | Uint8Array`, but kafkajs ≥ 2.0 only handles `string |
    // Buffer` cleanly — a plain Uint8Array trips `Buffer.byteLength`
    // internally and the produce silently never gets serialised.
    // Buffer IS a Uint8Array subclass, so coercing here preserves
    // the public contract while making the kafkajs path reliable.
    // Surfaced by the b4-headers live-integration scenario against
    // `redpandadata/redpanda:latest`.
    const headers = publish.headers
      ? Object.fromEntries(
          Object.entries(publish.headers).map(([headerKey, headerValue]) => [
            headerKey,
            headerValue instanceof Uint8Array && !Buffer.isBuffer(headerValue) ? Buffer.from(headerValue) : headerValue,
          ]),
        )
      : undefined;
    await this.producer.send({
      topic: publish.topic,
      messages: [{ value, key, partition: publish.partition, headers: headers as never }],
    });
  }

  protected override onCommand(command: KafkaCommand): void {
    // Compile-time exhaustiveness: adding a new KafkaCommand variant
    // forces this site to handle it explicitly.
    match(command)
      .with({ kind: 'publish' }, (m) => this.onPublish(m))
      .with({ kind: 'subscribe' }, (m) => this.onSubscribe(m))
      .with({ kind: 'commit' }, (c) => void this.onCommit(c))
      .with({ kind: 'negativeAcknowledgment' }, (c) => this.onNegativeAcknowledgment(c))
      .with({ kind: 'heartbeat' }, (c) => void this.onHeartbeat(c))
      .exhaustive();
  }

  /* ----------------------------- internals ------------------------------ */

  private onPublish(command: PublishCommand): void {
    this.enqueueOutbound(command.publish);
  }

  private onSubscribe(command: SubscribeCommand): void {
    // Recorded as desired first: applied now when the consumer is up,
    // and on the next connect otherwise — a topic added during an outage
    // is no longer dropped, and one added while connected is no longer
    // lost on the next reconnect.
    void this.rememberSubscription(command.topic, { fromBeginning: false });
  }

  private async onCommit(command: CommitCommand): Promise<void> {
    const key = pendingKey(command.topic, command.partition, command.offset);
    const pending = this.pendingCommits.get(key);
    if (!pending) {
      // Already committed, expired, or — most commonly — auto-mode
      // (where no pending entry was ever inserted).  Silent no-op
      // either way: handlers can be written to send `commit`
      // unconditionally without checking the configured mode.
      this.log.debug(`KafkaActor: commit for unknown ${key} — ignored (already committed, expired, or auto-mode)`);
      return;
    }
    if (!this.consumer || !this.consumer.commitOffsets) {
      pending.fail(new Error('KafkaActor: commit arrived but consumer is not connected or kafkajs lacks commitOffsets'));
      this.pendingCommits.delete(key);
      return;
    }
    try {
      // kafkajs `commitOffsets` takes the **next** offset to consume,
      // i.e., one past the message we just processed.  Offsets are
      // decimal strings; we use BigInt so very large values stay
      // exact (Kafka offsets are 64-bit).
      const next = String(BigInt(command.offset) + 1n);
      await this.consumer.commitOffsets([{ topic: command.topic, partition: command.partition, offset: next }]);
      pending.done();
    } catch (err) {
      pending.fail(err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.pendingCommits.delete(key);
    }
  }

  /**
   * Forward a `heartbeat` command to the captured kafkajs callback —
   * keeps the record's session-deadline alive without affecting the
   * offset.  Unknown record (auto-mode, already-committed, expired)
   * is a silent no-op so handlers can call this unconditionally
   * without checking `commitMode` or whether the record's commit has
   * already landed elsewhere.
   */
  private async onHeartbeat(command: HeartbeatCommand): Promise<void> {
    const key = pendingKey(command.topic, command.partition, command.offset);
    const pending = this.pendingCommits.get(key);
    if (!pending || !pending.heartbeat) {
      this.log.debug(`KafkaActor: heartbeat for unknown ${key} — ignored`);
      return;
    }
    try {
      await pending.heartbeat();
    } catch (err) {
      // A failing heartbeat shouldn't reject the in-flight commit —
      // the handler still has a chance to commit/nack normally.  We
      // just log and let the existing timeout / handler path run.
      this.log.warn(`KafkaActor: heartbeat call failed for ${key}: ${(err as Error).message}`);
    }
  }

  private onNegativeAcknowledgment(command: NegativeAcknowledgmentCommand): void {
    const key = pendingKey(command.topic, command.partition, command.offset);
    const pending = this.pendingCommits.get(key);
    if (!pending) return;
    this.log.warn(
      `KafkaActor: nack for ${key}${command.reason ? ` (${command.reason})` : ''} — `
        + `re-delivery will happen on next rebalance`,
    );
    pending.fail(new KafkaDeliveryFailure(command.reason ?? 'KafkaActor: nack from handler'));
    this.pendingCommits.delete(key);
  }

  /**
   * Book a failed delivery of `key` and return the policy when that failure
   * was the `maxAttempts`-th — the record is then given up on and its count
   * forgotten — or `null` when it may be redelivered (always, without a
   * policy).
   */
  private exhaustedPolicy(policy: BrokerPoisonMessagePolicy | null, key: string): BrokerPoisonMessagePolicy | null {
    if (policy === null) return null;
    if (this.attempts.recordFailure(key) < policy.maxAttempts) return null;
    this.attempts.forget(key);
    return policy;
  }

  /**
   * Commit past a manual-commit record the poison-message policy gave up on,
   * so the partition moves on.  A refused commit is rethrown: the record is
   * then redelivered, as any other, rather than dead-lettered while the
   * broker still holds it as unconsumed.
   */
  private async commitPastPoisonRecord(topic: string, partition: number, offset: string): Promise<void> {
    if (!this.consumer?.commitOffsets) {
      throw new Error('KafkaActor: cannot commit past a poison record — consumer is not connected');
    }
    await this.consumer.commitOffsets([{ topic, partition, offset: String(BigInt(offset) + 1n) }]);
  }
}

/**
 * A manual-commit record the target failed — a `negativeAcknowledgment`, or
 * no `commit` within `commitTimeoutMs`.  A class of its own so the
 * poison-message policy counts exactly these (#991): the other rejections of
 * the pump — a disconnect, a commit the broker refused — are not the record's
 * fault.
 */
class KafkaDeliveryFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KafkaDeliveryFailure';
  }
}

/* ----------------------------- HOCON reader ----------------------------- */

/**
 * The camelCase spellings Kafka's own leaves had before #1443, mapped to the
 * leaves that replaced them — see `BrokerActor.retiredLeaves`.  The consumer
 * group kept its name, so its renamed children are dotted entries under it.
 */
const RETIRED_KAFKA_LEAVES: RetiredLeaves = {
  clientId: 'client-id',
  'consumer.groupId': 'consumer.group-id',
  'consumer.fromBeginning': 'consumer.from-beginning',
  'consumer.commitMode': 'consumer.commit-mode',
  'consumer.commitTimeoutMs': 'consumer.commit-timeout',
};

/** The producer and consumer groups as the options carry them. */
type KafkaProducerOptions = NonNullable<KafkaOptionsType['producer']>;
type KafkaConsumerOptions = NonNullable<KafkaOptionsType['consumer']>;

/**
 * Read the `actor-ts.io.broker.kafka` block off the system config, at the full
 * paths `keys` holds; the reconnect / breaker / buffer leaves are
 * `BrokerActor`'s, the `acknowledgment` pair the shared
 * `readBrokerAcknowledgmentOptionsFromConfig`'s.  An unset leaf is omitted,
 * inside the groups too — the actor layers both groups leaf by leaf over the
 * built-in defaults and under the constructor's.
 * `consumer.commit-timeout` is a duration, so `5s` reads as 5000.  `sasl`
 * needs all three of its leaves once it is there.  `target` names an actor
 * and the certificate-material form of `ssl` is code-only.
 */
export function readKafkaOptionsFromConfig(
  config: Config,
  keys: typeof ConfigKeys.io.broker.kafka = ConfigKeys.io.broker.kafka,
): Partial<KafkaOptionsType> {
  const out: { -readonly [K in keyof KafkaOptionsType]?: KafkaOptionsType[K] } = {};
  if (config.hasPath(keys.brokers)) out.brokers = config.getStringList(keys.brokers);
  if (config.hasPath(keys.clientId)) out.clientId = config.getString(keys.clientId);
  if (config.hasPath(keys.ssl)) out.ssl = config.getBoolean(keys.ssl);
  if (config.hasPath(keys.sasl.root)) {
    out.sasl = {
      mechanism: config.getString(keys.sasl.mechanism) as 'plain' | 'scram-sha-256' | 'scram-sha-512',
      username: config.getString(keys.sasl.username),
      password: config.getString(keys.sasl.password),
    };
  }
  if (config.hasPath(keys.producer.root)) out.producer = readProducerFromConfig(config, keys.producer);
  if (config.hasPath(keys.consumer.root)) out.consumer = readConsumerFromConfig(config, keys.consumer);
  if (config.hasPath(keys.topics)) out.topics = config.getStringList(keys.topics);
  return {
    ...out,
    ...readBrokerAcknowledgmentOptionsFromConfig(config, keys),
    ...readBrokerDeadLetterOptionsFromConfig(config, keys.deadLetter),
  };
}

function readProducerFromConfig(config: Config, producerKeys: typeof ConfigKeys.io.broker.kafka.producer): KafkaProducerOptions {
  const producer: { -readonly [K in keyof KafkaProducerOptions]: KafkaProducerOptions[K] } = {};
  if (config.hasPath(producerKeys.idempotent)) producer.idempotent = config.getBoolean(producerKeys.idempotent);
  if (config.hasPath(producerKeys.allowAutoTopicCreation)) {
    producer.allowAutoTopicCreation = config.getBoolean(producerKeys.allowAutoTopicCreation);
  }
  return producer;
}

function readConsumerFromConfig(config: Config, consumerKeys: typeof ConfigKeys.io.broker.kafka.consumer): KafkaConsumerOptions {
  const consumer: { -readonly [K in keyof KafkaConsumerOptions]: KafkaConsumerOptions[K] } = {};
  if (config.hasPath(consumerKeys.groupId)) consumer.groupId = config.getString(consumerKeys.groupId);
  if (config.hasPath(consumerKeys.fromBeginning)) consumer.fromBeginning = config.getBoolean(consumerKeys.fromBeginning);
  if (config.hasPath(consumerKeys.commitMode)) {
    consumer.commitMode = config.getString(consumerKeys.commitMode) as KafkaCommitMode;
  }
  if (config.hasPath(consumerKeys.commitTimeout)) consumer.commitTimeoutMs = config.getDuration(consumerKeys.commitTimeout);
  return consumer;
}

/* ----------------------------- internals -------------------------------- */

type PendingCommit = {
  readonly topic: string;
  readonly partition: number;
  readonly offset: string;
  readonly done: () => void;
  readonly fail: (err: Error) => void;
  readonly heartbeat?: () => Promise<void>;
};

function pendingKey(topic: string, partition: number, offset: string): string {
  return `${topic}|${partition}|${offset}`;
}

export interface KafkaConstructor {
  new (config: {
    clientId?: string;
    brokers: string[];
    /** kafkajs's own union — `true` for the system trust store, or material. */
    ssl?: boolean | BrokerDriverTlsOptions;
    sasl?: { mechanism: string; username: string; password: string };
  }): KafkaInstanceLike;
}

/**
 * Minimal Kafka surface the actor depends on.  Exported so test seams
 * (subclasses overriding `createKafkaInstance`) can satisfy the same
 * shape without pulling kafkajs.
 */
export interface KafkaInstanceLike {
  producer(config?: { idempotent?: boolean; allowAutoTopicCreation?: boolean }): KafkaProducerLike;
  consumer(config: { groupId: string }): KafkaConsumerLike;
}

export interface KafkaProducerLike {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  send(args: {
    topic: string;
    messages: Array<{
      value: Uint8Array | null;
      key?: Uint8Array | null;
      partition?: number;
      headers?: Record<string, string | Uint8Array>;
    }>;
  }): Promise<unknown>;
}

type KafkaConsumedMessage = {
  topic: string;
  partition: number;
  message: {
    offset: string;
    key: Uint8Array | null;
    value: Uint8Array | null;
    timestamp: string;
    headers?: Record<string, Uint8Array | string | null>;
  };
  /** kafkajs callback for explicit heartbeats during long handler runs. */
  heartbeat?: () => Promise<void>;
};

export interface KafkaConsumerLike {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  subscribe(args: { topic: string; fromBeginning?: boolean }): Promise<void>;
  run(args: { autoCommit?: boolean; eachMessage: (m: KafkaConsumedMessage) => Promise<void> }): Promise<void>;
  /**
   * Manual offset commit (#2).  Each entry's `offset` is the **next**
   * message to consume — i.e., one past the message we just finished
   * processing.  Required for `commitMode: 'manual'`; older kafkajs
   * releases that lack it surface a clear error at commit time.
   */
  commitOffsets?(
    args: ReadonlyArray<{
      topic: string;
      partition: number;
      offset: string;
    }>,
  ): Promise<void>;
}

/** The `kafkajs` module surface we use.  Exported as a test seam. */
export type KafkajsModule = {
  Kafka?: KafkaConstructor;
};

const kafkaLazy: Lazy<Promise<KafkajsModule>> = Lazy.of(() =>
  lazyImportModule<KafkajsModule>('kafkajs', { context: 'KafkaActor' }),
);

/* ========================== heartbeat helper =========================== */

/**
 * Reference to a Kafka record for use with {@link withAutoHeartbeat} —
 * exactly the (topic, partition, offset) triple a `KafkaCommand.heartbeat`
 * command needs.  `KafkaRecord` itself satisfies this shape, so the
 * `eachMessage` payload from the consumer pump can be passed directly.
 */
export type KafkaRecordRef = {
  readonly topic: string;
  readonly partition: number;
  readonly offset: string;
};

/**
 * Run `body` while periodically telling `kafka` to heartbeat the
 * record.  Cancels the timer on success or failure; the body's
 * resolution / rejection is propagated.  Use this when a manual-commit
 * handler is likely to exceed the consumer's `sessionTimeoutMs / 3` —
 * the rule of thumb being three heartbeats per session window so a
 * single dropped tick doesn't trigger eviction.
 *
 * Default `everyMs` is 10 s, suitable for kafkajs's default 30 s
 * `sessionTimeout`.  If you tuned the consumer's session timeout up,
 * scale `everyMs` to match.
 *
 * @example
 * ```ts
 * await withAutoHeartbeat({ kafka, record: rec, everyMs: 5_000 }, async () => {
 *   await reallySlowDatabaseWork(rec.value);
 * });
 * kafka.tell({ kind: 'commit', ...rec });
 * ```
 */
export async function withAutoHeartbeat<T>(
  args: {
    readonly kafka: ActorRef<KafkaCommand>;
    readonly record: KafkaRecordRef;
    readonly everyMs?: number;
  },
  body: () => Promise<T>,
): Promise<T> {
  const intervalMs = args.everyMs ?? 10_000;
  const timer = setInterval(() => {
    args.kafka.tell({
      kind: 'heartbeat',
      topic: args.record.topic,
      partition: args.record.partition,
      offset: args.record.offset,
    });
  }, intervalMs);
  try {
    return await body();
  } finally {
    clearInterval(timer);
  }
}
