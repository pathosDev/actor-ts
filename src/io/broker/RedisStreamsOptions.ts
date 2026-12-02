/**
 * Fluent builder for {@link RedisStreamsOptionsType}.  Protocol-
 * specific methods only; the common broker fields (`withReconnect` /
 * `withCircuitBreaker` / `withOutboundBuffer`) come from
 * {@link BrokerOptionsBuilder}.  `build()` snapshots the accumulated partial
 * and feeds the same three-layer merge (constructor > HOCON under
 * `actor-ts.io.broker.redis-streams` > built-in defaults).
 */
import { BrokerOptionsBuilder, BrokerOptionsValidator } from './BrokerOptions.js';
import type {
  BrokerCommonOptionsType,
  BrokerDeadLetterOptionsType,
  BrokerDeadLetterSettings,
} from './BrokerOptions.js';
import { findBrokerTlsProblem } from './BrokerTls.js';
import type { TlsTransportOptionsType } from '../../runtime/tcp/TcpBackend.js';
import type { ActorRef } from '../../ActorRef.js';
import type { RedisStreamEntry } from './RedisStreamsActor.js';

/**
 * The built-in {@link RedisStreamsReclaimSettings.minIdleTimeMs}: an entry
 * read and left unacknowledged for a minute is taken to belong to a consumer
 * that died.  Long enough that a slow but live handler is not raced by a
 * second delivery, short enough that a crash costs a minute, not forever.
 */
export const DEFAULT_REDIS_STREAMS_RECLAIM_MIN_IDLE_TIME_MS = 60_000;

/**
 * The built-in {@link RedisStreamsReclaimSettings.intervalMs}: half the
 * default idle time, so an abandoned entry waits between one and one and a
 * half idle times before it comes back.
 */
export const DEFAULT_REDIS_STREAMS_RECLAIM_INTERVAL_MS = 30_000;

/**
 * The built-in {@link RedisStreamsReclaimSettings.count}: Redis's own
 * `XAUTOCLAIM` default, the number of pending entries one pass looks at per
 * stream.
 */
export const DEFAULT_REDIS_STREAMS_RECLAIM_COUNT = 100;

/**
 * The opt-in reclaim pass over the consumer group's pending-entries list
 * (#462).  Every `intervalMs` the actor runs `XAUTOCLAIM` per stream, takes
 * over the entries that have sat unacknowledged for at least `minIdleTimeMs`
 * — whichever consumer read them — and delivers them to the target again.
 */
export type RedisStreamsReclaimSettings = {
  /**
   * How long an entry must have been pending, in ms, before it is taken over.
   * Default {@link DEFAULT_REDIS_STREAMS_RECLAIM_MIN_IDLE_TIME_MS}.  It is
   * also the deadline a target has to acknowledge an entry before a second
   * copy is delivered, so set it above the slowest handler.
   */
  readonly minIdleTimeMs?: number;
  /** How often a pass runs, in ms.  Default {@link DEFAULT_REDIS_STREAMS_RECLAIM_INTERVAL_MS}. */
  readonly intervalMs?: number;
  /** Pending entries one `XAUTOCLAIM` looks at per stream.  Default {@link DEFAULT_REDIS_STREAMS_RECLAIM_COUNT}. */
  readonly count?: number;
};

export interface RedisStreamsOptionsType extends BrokerCommonOptionsType, BrokerDeadLetterOptionsType {
  /** Redis URL (`'redis://host:6379'`). */
  readonly url?: string;
  /** Streams to consume. */
  readonly streams?: ReadonlyArray<string>;
  /** Consumer-group options — required to consume.  When omitted only producing works. */
  readonly consumerGroup?: {
    readonly group: string;
    readonly consumer: string;
    /** Auto-create the group if missing.  Default: true. */
    readonly createIfMissing?: boolean;
  };
  /**
   * Block timeout per XREADGROUP call in ms.  Default: 5_000.  Must be
   * positive: `0` is Redis's "block indefinitely", which would hold the stop
   * path's `quit()` behind a read that never returns (#982).
   */
  readonly blockMs?: number;
  /**
   * Reclaim entries a dead or stalled consumer read and never acknowledged
   * (#462).  Absent: nothing reclaims them — an unacknowledged entry stays in
   * the group's pending-entries list until something outside the actor claims
   * it.  Present, even empty: the actor runs `XAUTOCLAIM` on a timer and
   * delivers what it took over like a fresh entry.  Needs Redis 6.2 or newer.
   * Readable from HOCON as `reclaim { min-idle-time, interval, count }`.
   */
  readonly reclaim?: RedisStreamsReclaimSettings;
  /**
   * Subscriber for inbound entries.  Required to consume.  No HOCON leaf: an
   * `ActorRef` names a live actor in this process, which a config file cannot
   * denote.
   */
  readonly target?: ActorRef<RedisStreamEntry>;
  /**
   * TLS material forwarded to ioredis as its `tls` option — a private CA to
   * trust, or a client certificate for mTLS.  Carries the material itself,
   * never a path to it.
   *
   * Setting it also *enables* TLS on the ioredis side, so it works with a
   * plain `redis://` URL; `rediss://` remains the clearer way to say the same
   * thing.  Deliberately has no HOCON leaf — a config file is the wrong place
   * for a private key.
   */
  readonly tls?: TlsTransportOptionsType;
}

export class RedisStreamsOptionsBuilder extends BrokerOptionsBuilder<RedisStreamsOptionsType> {
  /** Start a fresh builder.  Equivalent to `new RedisStreamsOptionsBuilder()`. */
  static create(): RedisStreamsOptionsBuilder {
    return new RedisStreamsOptionsBuilder();
  }

  /** Redis URL (`'redis://host:6379'`). */
  withUrl(url: string): this {
    return this.set('url', url);
  }

  /** Streams to consume. */
  withStreams(streams: ReadonlyArray<string>): this {
    return this.set('streams', streams);
  }

  /** Consumer-group options — required to consume. */
  withConsumerGroup(group: NonNullable<RedisStreamsOptionsType['consumerGroup']>): this {
    return this.set('consumerGroup', group);
  }

  /** Block timeout per XREADGROUP call in ms.  Default 5000. */
  withBlockMs(ms: number): this {
    return this.set('blockMs', ms);
  }

  /**
   * Switch on the reclaim pass (#462): entries pending longer than
   * `minIdleTimeMs` are taken over with `XAUTOCLAIM` every `intervalMs` and
   * delivered again.  `{}` takes every default.
   */
  withReclaim(reclaim: RedisStreamsReclaimSettings): this {
    return this.set('reclaim', reclaim);
  }

  /**
   * Switch on the poison-message policy (#991): a reclaimed entry Redis has
   * already delivered `maxAttempts` times (default 5) is acknowledged so it
   * leaves the pending list, then dead-lettered (default) or dropped.  Needs
   * {@link withReclaim} — on Redis the reclaim pass is what redelivers.
   */
  withDeadLetter(deadLetter: BrokerDeadLetterSettings): this {
    return this.set('deadLetter', deadLetter);
  }

  /** Subscriber for inbound entries.  Required to consume. */
  withTarget(target: ActorRef<RedisStreamEntry>): this {
    return this.set('target', target);
  }

  /** TLS material for the Redis dial.  Pass the material, not a file path. */
  withTls(tls: TlsTransportOptionsType): this {
    return this.set('tls', tls);
  }
}

/** Validates resolved {@link RedisStreamsOptionsType} settings. */
export class RedisStreamsOptionsValidator extends BrokerOptionsValidator<RedisStreamsOptionsType> {
  constructor() {
    super('RedisStreamsOptions');
  }
  protected rules(s: Partial<RedisStreamsOptionsType>): void {
    this.commonRules(s);
    this.url('url', ['redis', 'rediss']);
    // Positive, not merely non-negative: `BLOCK 0` blocks indefinitely on an
    // idle stream, and `quit()` on stop queues behind that read, so 0 would let
    // a stop wait forever for a reply nothing sends (#982).
    this.positiveInt('blockMs');
    this.reclaimRules(s.reclaim);
    this.deadLetterRules(s);
    // On Redis nothing but the reclaim pass delivers an entry a second time,
    // so without it a delivery count never passes one and the cap would be a
    // setting that silently does nothing.
    if (s.deadLetter !== undefined && s.reclaim === undefined) {
      this.fail(
        'deadLetter',
        'needs reclaim — on Redis Streams only the reclaim pass redelivers an unacknowledged entry, '
        + 'so without it no entry is ever delivered twice',
        s.deadLetter,
      );
    }
    const tlsProblem = findBrokerTlsProblem(s.tls);
    if (tlsProblem !== null) this.fail('tls', tlsProblem);
  }

  /**
   * The `reclaim` block.  `minIdleTimeMs` and `count` are whole numbers
   * because Redis parses them as integers; `intervalMs` arms a scheduler
   * timer, so it is held under the host-timer ceiling as well (#1764).
   */
  private reclaimRules(reclaim: RedisStreamsReclaimSettings | undefined): void {
    if (reclaim === undefined) return;
    if (typeof reclaim !== 'object' || reclaim === null) {
      this.fail('reclaim', 'must be an object { minIdleTimeMs?, intervalMs?, count? }', reclaim);
      return;
    }
    this.nestedPositiveInteger('reclaim.minIdleTimeMs', reclaim.minIdleTimeMs);
    this.nestedPositive('reclaim.intervalMs', reclaim.intervalMs);
    this.nestedTimerCeiling('reclaim.intervalMs', reclaim.intervalMs);
    this.nestedPositiveInteger('reclaim.count', reclaim.count);
  }

  private nestedPositiveInteger(field: string, v: number | undefined): void {
    if (v !== undefined && (typeof v !== 'number' || !Number.isInteger(v) || v < 1)) {
      this.fail(field, 'must be a positive integer', v);
    }
  }
}

/**
 * Accepted input for any Redis-Streams-configurable constructor: the fluent
 * {@link RedisStreamsOptionsBuilder} OR a plain {@link RedisStreamsOptionsType} object.
 */
export type RedisStreamsOptions = RedisStreamsOptionsBuilder | Partial<RedisStreamsOptionsType>;
/** Value alias so `RedisStreamsOptions.create()` / `new RedisStreamsOptions()` resolve to the builder. */
export const RedisStreamsOptions = RedisStreamsOptionsBuilder;
