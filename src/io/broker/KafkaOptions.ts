/**
 * Fluent builder for {@link KafkaOptionsType}.  Protocol-specific
 * methods only; the common broker fields (`withReconnect` /
 * `withCircuitBreaker` / `withOutboundBuffer`) come from
 * {@link BrokerOptionsBuilder}.  `build()` snapshots the accumulated partial
 * and feeds the same three-layer merge (constructor > HOCON under
 * `actor-ts.io.broker.kafka` > built-in defaults).
 */
import { AcknowledgingBrokerOptionsBuilder, BrokerOptionsValidator } from './BrokerOptions.js';
import type {
  BrokerAcknowledgmentOptionsType,
  BrokerCommonOptionsType,
  BrokerDeadLetterOptionsType,
  BrokerDeadLetterSettings,
} from './BrokerOptions.js';
import { findBrokerTlsProblem } from './BrokerTls.js';
import type { TlsTransportOptionsType } from '../../runtime/tcp/TcpBackend.js';
import type { ActorRef } from '../../ActorRef.js';
import type { KafkaCommitMode, KafkaRecord } from './KafkaActor.js';

export interface KafkaOptionsType
  extends BrokerCommonOptionsType, BrokerAcknowledgmentOptionsType, BrokerDeadLetterOptionsType {
  /** Bootstrap servers (`'kafka-1:9092,kafka-2:9092'` or array). */
  readonly brokers?: ReadonlyArray<string> | string;
  /** Stable client id reported to the broker. */
  readonly clientId?: string;
  /** Optional SASL credentials. */
  readonly sasl?: {
    readonly mechanism: 'plain' | 'scram-sha-256' | 'scram-sha-512';
    readonly username: string;
    readonly password: string;
  };
  /**
   * TLS: `true` for the system trust store, or the certificate **material**
   * itself — a private CA to trust, or a client certificate for mTLS (#743).
   *
   * One field rather than a separate `tls` one because that is kafkajs's own
   * shape: it takes `ssl: boolean | tls.ConnectionOptions` and this is the
   * same union, spelled in the project's TLS vocabulary.
   *
   * The HOCON leaf stays **boolean-only** — a config file is the wrong place
   * for a private key, the same call `TcpServerOptionsType.tls` makes, so the
   * material form is reachable from code only.
   */
  readonly ssl?: boolean | TlsTransportOptionsType;
  /**
   * Producer options.  Readable from HOCON as
   * `producer { idempotent, allow-auto-topic-creation }`; a block that names
   * only one of the two keeps the built-in default for the other.
   */
  readonly producer?: {
    readonly idempotent?: boolean;
    readonly allowAutoTopicCreation?: boolean;
  };
  /**
   * Consumer options.  `groupId` is required to start a consumer.  Merged
   * leaf by leaf across code, HOCON and the defaults, so a block set in code
   * keeps the leaves it does not name from the config file (#975).
   */
  readonly consumer?: {
    readonly groupId?: string;
    readonly fromBeginning?: boolean;
    /**
     * Offset-commit policy.  Default `'auto'` — the actor resolves kafkajs's
     * handler per {@link KafkaOptionsType.acknowledgment}, and kafkajs
     * commits what resolved.  See {@link KafkaCommitMode} for `'manual'`,
     * where the target drives the commit with explicit commands.
     */
    readonly commitMode?: KafkaCommitMode;
    /**
     * Max time in ms the manual-commit pump waits for an external
     * `commit` / `nack` before giving up on a message and letting
     * kafkajs reject it (which triggers a rebalance and re-delivery).
     * Only used when `commitMode === 'manual'`.  Default 30s.
     */
    readonly commitTimeoutMs?: number;
  };
  /**
   * Subscriber that receives every consumed record.  No HOCON leaf: an
   * `ActorRef` names a live actor in this process, which a config file has no
   * way to denote.
   */
  readonly target?: ActorRef<KafkaRecord>;
  /** Topics the consumer subscribes to at connect time. */
  readonly topics?: ReadonlyArray<string>;
}

export class KafkaOptionsBuilder extends AcknowledgingBrokerOptionsBuilder<KafkaOptionsType> {
  /** Start a fresh builder.  Equivalent to `new KafkaOptionsBuilder()`. */
  static create(): KafkaOptionsBuilder {
    return new KafkaOptionsBuilder();
  }

  /** Bootstrap servers (`'kafka-1:9092,kafka-2:9092'` or array). */
  withBrokers(brokers: ReadonlyArray<string> | string): this {
    return this.set('brokers', brokers);
  }

  /** Stable client id reported to the broker. */
  withClientId(clientId: string): this {
    return this.set('clientId', clientId);
  }

  /** SASL credentials. */
  withSasl(sasl: NonNullable<KafkaOptionsType['sasl']>): this {
    return this.set('sasl', sasl);
  }

  /**
   * Enable TLS.  Default `false`.  Pass certificate material instead of
   * `true` for a private CA or mTLS — the material itself, not a file path.
   */
  withSsl(on: boolean | TlsTransportOptionsType = true): this {
    return this.set('ssl', on);
  }

  /** Producer options (idempotence / auto-topic-creation). */
  withProducer(producer: NonNullable<KafkaOptionsType['producer']>): this {
    return this.set('producer', producer);
  }

  /**
   * Consumer options.  `groupId` is required to start a consumer.  Leaves
   * not named here keep their HOCON / default value.
   */
  withConsumer(consumer: NonNullable<KafkaOptionsType['consumer']>): this {
    return this.set('consumer', consumer);
  }

  /** Subscriber that receives every consumed record. */
  withTarget(target: ActorRef<KafkaRecord>): this {
    return this.set('target', target);
  }

  /** Topics the consumer subscribes to at connect time. */
  withTopics(topics: ReadonlyArray<string>): this {
    return this.set('topics', topics);
  }

  /**
   * Switch on the poison-message policy (#991): a delivery that fails
   * `maxAttempts` times (default 5) is settled so the consumer stops redelivering
   * it, then dead-lettered (default) or dropped.  `{}` takes both defaults.
   */
  withDeadLetter(deadLetter: BrokerDeadLetterSettings): this {
    return this.set('deadLetter', deadLetter);
  }
}

/** Validates resolved {@link KafkaOptionsType} settings. */
export class KafkaOptionsValidator extends BrokerOptionsValidator<KafkaOptionsType> {
  constructor() {
    super('KafkaOptions');
  }
  protected rules(s: Partial<KafkaOptionsType>): void {
    this.commonRules(s);
    this.acknowledgmentRules(s);
    this.deadLetterRules(s);
    this.nonEmptyStringOrArray('brokers', s.brokers);
    this.nestedPositive('consumer.commitTimeoutMs', s.consumer?.commitTimeoutMs);
    this.nestedTimerCeiling('consumer.commitTimeoutMs', s.consumer?.commitTimeoutMs);
    const tlsProblem = findBrokerTlsProblem(typeof s.ssl === 'object' ? s.ssl : undefined);
    if (tlsProblem !== null) this.fail('ssl', tlsProblem);
  }
}

/**
 * Accepted input for any Kafka-configurable constructor: the fluent
 * {@link KafkaOptionsBuilder} OR a plain {@link KafkaOptionsType} object.
 */
export type KafkaOptions = KafkaOptionsBuilder | Partial<KafkaOptionsType>;
/** Value alias so `KafkaOptions.create()` / `new KafkaOptions()` resolve to the builder. */
export const KafkaOptions = KafkaOptionsBuilder;
