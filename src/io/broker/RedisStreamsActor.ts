import { match } from 'ts-pattern';
import type { Config } from '../../config/Config.js';
import { ConfigKeys } from '../../config/ConfigKeys.js';
import type { RetiredLeaves } from '../../config/RetiredKeys.js';
import { Lazy } from '../../util/Lazy.js';
import { lazyImportModule } from '../../util/LazyImport.js';
import { REDIS_STREAMS_COMMAND_RETRY_DELAY_MS, REDIS_STREAMS_WARN_DEDUPLICATION_WINDOW_MS } from '../Constants.js';
import type { Cancellable } from '../../Scheduler.js';
import { BrokerActor, type OutboundEnvelope } from './BrokerActor.js';
import { readBrokerDeadLetterOptionsFromConfig } from './BrokerOptions.js';
import { resolveBrokerPoisonMessagePolicy, type BrokerPoisonMessagePolicy } from './BrokerPoisonMessages.js';
import { toBrokerDriverTls } from './BrokerTls.js';
import type { BrokerDriverTlsOptions } from './BrokerTls.js';
import {
  DEFAULT_REDIS_STREAMS_RECLAIM_COUNT,
  DEFAULT_REDIS_STREAMS_RECLAIM_INTERVAL_MS,
  DEFAULT_REDIS_STREAMS_RECLAIM_MIN_IDLE_TIME_MS,
  RedisStreamsOptionsValidator,
} from './RedisStreamsOptions.js';
import type { RedisStreamsOptions, RedisStreamsOptionsType, RedisStreamsReclaimSettings } from './RedisStreamsOptions.js';

/** Inbound entry from a Redis stream. */
export type RedisStreamEntry = {
  readonly stream: string;
  readonly id: string; // e.g. '1689000000000-0'
  readonly fields: Readonly<Record<string, string>>;
  /**
   * Which delivery of the entry this is, 1-based — Redis's own count from the
   * group's pending-entries list, never an actor-local guess.  Set only when
   * the `reclaim` pass is on (#462): a fresh `XREADGROUP` entry is then `1`,
   * a reclaimed one carries the count `XAUTOCLAIM` raised.  The count a
   * `deadLetter` policy compares with (#991).
   */
  readonly deliveryAttempt?: number;
};

/** Outbound publish — adds an entry to a Redis stream via XADD. */
export type RedisStreamPublish = {
  readonly stream: string;
  readonly fields: Readonly<Record<string, string>>;
  /** Optional `MAXLEN ~ N` cap.  Drops oldest when set. */
  readonly maxLenApprox?: number;
};

type PublishCommand = { readonly kind: 'publish'; readonly publish: RedisStreamPublish };
type AcknowledgmentCommand = {
  readonly kind: 'acknowledgment';
  readonly stream: string;
  readonly id: string;
};

export type RedisStreamsCommand = PublishCommand | AcknowledgmentCommand;

/**
 * Redis-Streams actor.  Wraps `ioredis` (already a peer-dep used by
 * the cache layer).  Producer + optional consumer in one actor.
 *
 * Consumer mode uses `XREADGROUP` with a stable consumer name; entries
 * are delivered to `target` and are NOT auto-acked — the caller must
 * `tell({ kind: 'acknowledgment', stream, id })` after processing for at-least-
 * once semantics with crash-recovery.  For at-most-once, ack
 * immediately on delivery.
 *
 * An entry read and never acknowledged stays in the group's pending-entries
 * list.  With a `reclaim` block (#462) the actor takes such entries over with
 * `XAUTOCLAIM` once they have been idle for `minIdleTimeMs` and delivers them
 * again; with a `deadLetter` block as well (#991), an entry Redis has already
 * delivered `maxAttempts` times is acknowledged and dead-lettered or dropped
 * instead.  Without `reclaim` nothing redelivers an entry, and `deadLetter`
 * is refused.
 */
export class RedisStreamsActor extends BrokerActor<RedisStreamsOptionsType, RedisStreamsCommand, RedisStreamPublish> {
  private redis: IoredisClientLike | null = null;
  private redisProducer: IoredisClientLike | null = null;
  private consumerLoopRunning = false;
  /**
   * The clients whose failure signals are allowed to escalate (#742).
   *
   * A client is added only once the whole connect handshake has succeeded,
   * and the set is emptied the instant one of them fails or the transport is
   * torn down.  Both halves matter, and neither is defensive coding:
   *
   * - **Before** the handshake finishes, an `error`/`close` emit is already
   *   reported — `connect()` or the bootstrap command rejects with it, and
   *   `_tryConnect` turns that into a backoff *and* circuit-breaker step.
   *   Escalating here as well would schedule a second, independent reconnect
   *   for the same failure, and the two would then race each other for the
   *   rest of the actor's life.
   * - **After** a failure, the listeners of the dead generation stay attached
   *   until ioredis releases them, and `handleConnectionLost`'s own guard
   *   admits state `'connecting'` — so a straggler emit from the old client
   *   would abort the reconnect it is being replaced by.
   */
  private readonly escalatingClients = new Set<IoredisClientLike>();
  /** Message of the last consumer-loop failure that was actually logged. */
  private lastLoggedLoopFailure = '';
  /** When that log was written, for {@link REDIS_STREAMS_WARN_DEDUPLICATION_WINDOW_MS}. */
  private lastLoggedLoopFailureAtMs = 0;
  /** Identical failures swallowed since then — reported with the next one. */
  private suppressedLoopFailures = 0;
  /** The armed timer of the next reclaim pass, or `null` between passes and when reclaim is off (#462). */
  private reclaimTimer: Cancellable | null = null;
  /**
   * Where each stream's `XAUTOCLAIM` walk continues on the next pass.  A walk
   * that reached the end (`0-0`) starts again from the beginning, and a new
   * connection starts every walk afresh.
   */
  private readonly reclaimCursors = new Map<string, string>();
  /** Last reclaim failure logged, so a stuck pass warns once rather than once per tick. */
  private lastLoggedReclaimFailure = '';

  constructor(options: RedisStreamsOptions = {}) {
    super(options);
  }

  protected configKey(): string {
    return ConfigKeys.io.broker.redisStreams.root;
  }
  protected builtInDefaultOptions(): Partial<RedisStreamsOptionsType> {
    return { blockMs: 5_000 };
  }
  protected readOptionsFromConfig(config: Config): Partial<RedisStreamsOptionsType> {
    return readRedisStreamsOptionsFromConfig(config);
  }
  protected override retiredLeaves(): RetiredLeaves {
    return RETIRED_REDIS_STREAMS_LEAVES;
  }
  protected requiredOptions(): ReadonlyArray<keyof RedisStreamsOptionsType> {
    return ['url'];
  }
  protected override optionsValidator(): RedisStreamsOptionsValidator {
    return new RedisStreamsOptionsValidator();
  }
  protected endpointLabel(): string {
    return this.options.url ?? '<unknown>';
  }

  /** @internal Test seam — override to inject a fake ioredis module. */
  protected ioredisModule(): Promise<IoredisModuleLike> {
    return ioredisLazy.get();
  }

  /**
   * Build one ioredis client.  Override in a test subclass to inject a fake —
   * mirrors `NatsActor.createNatsConnection`, and keeps the `ioredis`
   * peer-dependency out of the unit tests entirely.
   *
   * `lazyConnect` is what makes {@link connectImplementation} able to *fail*
   * (#742).  Without it the constructor returns a client that is merely
   * "connecting", every command is queued behind the offline queue, and the
   * handshake reports success against a Redis nobody has reached — so the base
   * class publishes `BrokerConnected` for a dead broker and only discovers
   * otherwise if the application happens to publish something.  With it, the
   * awaited `connect()` below is the handshake, and a refused connection
   * reaches `_tryConnect`'s catch like every other broker's does.
   *
   * Overriding this replaces the constructor options, TLS included — override
   * {@link ioredisModule} instead when a test wants to *observe* them.
   */
  protected async createClient(url: string): Promise<IoredisClientLike> {
    const ioredis = await this.ioredisModule();
    const Constructor = ioredis.default ?? (ioredis as unknown as IoredisConstructor);
    const driverTls = toBrokerDriverTls(this.options.tls);
    return new Constructor(url, driverTls === undefined ? { lazyConnect: true } : { lazyConnect: true, tls: driverTls });
  }

  protected async connectImplementation(): Promise<void> {
    // A fresh generation deserves a fresh warn budget: suppressing the first
    // failure after a reconnect because it matches one from before the outage
    // would hide the most informative record there is.
    this.resetLoopFailureLog();
    const producer = await this.openClient();
    this.redisProducer = producer;
    const { consumerGroup, streams, target } = this.options;
    let consumer: IoredisClientLike | null = null;
    if (consumerGroup && streams && target) {
      consumer = await this.openClient();
      this.redis = consumer;
      await this.createConsumerGroups(consumer, consumerGroup);
    }
    // Arm the failure listeners only now — see {@link escalatingClients}.
    this.escalatingClients.add(producer);
    if (consumer) {
      this.escalatingClients.add(consumer);
      this.consumerLoopRunning = true;
      void this.consumerLoop(consumer);
      if (this.options.reclaim !== undefined) {
        this.reclaimCursors.clear();
        this.lastLoggedReclaimFailure = '';
        this.scheduleReclaimPass(producer);
      }
    }
  }

  protected async disconnectImplementation(): Promise<void> {
    this.consumerLoopRunning = false;
    // Disarm *before* awaiting `quit()`, which makes both clients emit `end`
    // and `close`.  Nothing observable depends on the order today — every
    // caller of this method has already put the base class into a state
    // (`_stopped`, or `'disconnected'`) that `handleConnectionLost` refuses —
    // so this is deliberately not relying on that.  Which of the base class's
    // guards happens to be standing is not this method's business, and the
    // failure it would let through is a teardown reported as an outage.
    this.escalatingClients.clear();
    this.reclaimTimer?.cancel();
    this.reclaimTimer = null;
    const producer = this.redisProducer;
    const consumer = this.redis;
    this.redisProducer = null;
    this.redis = null;
    try {
      await producer?.quit();
    } catch {
      /* ignore */
    }
    try {
      await consumer?.quit();
    } catch {
      /* ignore */
    }
  }

  protected async dispatchOutgoing(env: OutboundEnvelope<RedisStreamPublish>): Promise<void> {
    if (!this.redisProducer) throw new Error('RedisStreamsActor: producer not connected');
    const publish = env.payload;
    const args: string[] = [publish.stream];
    if (publish.maxLenApprox !== undefined) {
      args.push('MAXLEN', '~', String(publish.maxLenApprox));
    }
    args.push('*'); // auto-id
    for (const [fieldName, fieldValue] of Object.entries(publish.fields)) {
      args.push(fieldName, fieldValue);
    }
    await this.redisProducer.xadd(...args);
  }

  protected override onCommand(command: RedisStreamsCommand): void {
    match(command)
      .with({ kind: 'publish' }, (c) => this.onPublish(c))
      .with({ kind: 'acknowledgment' }, (c) => this.onAcknowledgment(c))
      .exhaustive();
  }

  /* ----------------------------- internals ----------------------------- */

  private onPublish(command: PublishCommand): void {
    this.enqueueOutbound(command.publish);
  }

  /**
   * Fire-and-forget — awaiting the `XACK` would stall the mailbox behind a
   * broker round-trip.  A failure is logged and the entry stays in the
   * group's pending list, where only a `reclaim` pass picks it up again
   * (#462).
   */
  private onAcknowledgment(command: AcknowledgmentCommand): void {
    if (this.redis && this.options.consumerGroup) {
      void this.redis
        .xack(command.stream, this.options.consumerGroup.group, command.id)
        .catch((e: Error) => this.log.warn(`xack failed: ${e.message}`));
    }
  }

  /**
   * Create a client, wire its failure signals, and complete its handshake.
   *
   * The listeners go on before `connect()` rather than after, for a reason
   * that has nothing to do with this actor's state machine: an ioredis client
   * with no `error` listener routes the emit to Node's unhandled-`error`
   * path, which prints `[ioredis] Unhandled error event` at best and takes
   * the process down at worst.  The window being closed is the handshake
   * itself, which is exactly when a refused connection emits.
   */
  private async openClient(): Promise<IoredisClientLike> {
    const client = await this.createClient(this.options.url!);
    client.on('error', (error) => this.onClientFailure(client, error ?? new Error('redis client error')));
    client.on('close', () => this.onClientFailure(client, new Error('redis connection closed')));
    client.on('end', () => this.onClientFailure(client, new Error('redis connection ended')));
    try {
      await client.connect();
    } catch (e) {
      // Nothing has adopted this client, so `disconnectImplementation` will
      // not find it — release its socket here or the failed attempt keeps a
      // handle (and ioredis's own retry timer) alive for the actor's lifetime.
      try {
        await client.quit();
      } catch {
        /* already dead */
      }
      throw e;
    }
    return client;
  }

  /**
   * Bootstrap the consumer group on `client`.
   *
   * Runs on every connect, not just the first, and that is the point: the
   * group lives in Redis, so a restart that lost the dataset takes it with
   * it, and `XREADGROUP` then fails `NOGROUP` forever.  Re-creating it here
   * is what makes {@link consumerLoop} routing a `NOGROUP` through the
   * reconnect path self-healing rather than a slower spin (#742).
   */
  private async createConsumerGroups(
    client: IoredisClientLike,
    consumerGroup: NonNullable<RedisStreamsOptionsType['consumerGroup']>,
  ): Promise<void> {
    if (!(consumerGroup.createIfMissing ?? true)) return;
    for (const stream of this.options.streams ?? []) {
      try {
        await client.xgroup('CREATE', stream, consumerGroup.group, '$', 'MKSTREAM');
      } catch (e) {
        // BUSYGROUP = group already exists; ignore.  Anything else → log.
        if (!(e as Error).message.includes('BUSYGROUP')) {
          this.log.warn(`xgroup CREATE failed for '${stream}/${consumerGroup.group}': ${(e as Error).message}`);
        }
      }
    }
  }

  /**
   * A driver-level failure signal from one of the live clients (#742).
   *
   * Repeats collapse in `handleConnectionLost`, whose state guard admits only
   * `'connected'`/`'connecting'` — so ioredis emitting `error` once per
   * internal retry for the length of an outage still produces exactly one
   * reconnect cycle, and the framework's backoff (rather than ioredis's) is
   * what paces it.
   */
  private onClientFailure(client: IoredisClientLike, cause: Error): void {
    if (!this.escalatingClients.has(client)) return;
    // The whole generation is going, not just the client that spoke first:
    // `handleConnectionLost` tears down the transport as a unit.
    this.escalatingClients.clear();
    this.handleConnectionLost(cause);
  }

  /**
   * Read this connection's share of the group until the connection is gone.
   *
   * The live client is a parameter, and every guard tests it by identity
   * rather than reading `this.redis` — that is what binds the loop to the
   * generation that started it.  `consumerLoopRunning` alone cannot: a
   * reconnect clears it in `disconnectImplementation` and sets it again in
   * `connectImplementation`, so a loop suspended in `xreadgroup` across that
   * window re-reads it as `true` and carries on beside the new loop, two
   * readers sharing one consumer name (#982).  Under the old code that window
   * was rare because nothing on this path ever triggered a reconnect; now
   * that a lost connection does, closing it is part of the same change.
   */
  private async consumerLoop(client: IoredisClientLike): Promise<void> {
    const consumerGroup = this.options.consumerGroup!;
    const blockMs = this.options.blockMs ?? 5_000;
    while (this.consumerLoopRunning && this.redis === client) {
      try {
        const args: string[] = [
          'GROUP',
          consumerGroup.group,
          consumerGroup.consumer,
          'BLOCK',
          String(blockMs),
          'COUNT',
          '32',
          'STREAMS',
          ...(this.options.streams ?? []),
          ...(this.options.streams ?? []).map(() => '>'),
        ];
        const result = (await client.xreadgroup(...args)) as XReadResult | null;
        if (!result) continue;
        // `>` reads only entries never delivered to the group, so every one of
        // them is Redis's first delivery.  Said only when reclaim is on, which
        // keeps the entry exactly as it was for an actor that never asked.
        const firstDelivery = this.options.reclaim === undefined ? {} : { deliveryAttempt: 1 };
        for (const [stream, entries] of result) {
          for (const [id, fields] of entries) {
            this.options.target?.tell({ stream, id, fields: fieldsOf(fields), ...firstDelivery });
          }
        }
      } catch (e) {
        if (!this.consumerLoopRunning || this.redis !== client) return;
        const error = e instanceof Error ? e : new Error(String(e));
        // The classification is the whole fix (#742).  Retrying a
        // connection-level rejection on the same dead client is what kept
        // `_state` at `'connected'` through an arbitrarily long outage, so
        // the configured `reconnect` policy, the circuit breaker and the
        // `BrokerDisconnected` health signal never saw it.
        if (isConnectionLevelRedisError(error)) {
          this.handleConnectionLost(error);
          // Leaving is not optional: `handleConnectionLost` re-enters
          // `connectImplementation`, which starts a *new* loop on a new
          // client.  Staying would leave two loops sharing one consumer name.
          return;
        }
        this.warnLoopFailure(error);
        await new Promise((resolve) => setTimeout(resolve, REDIS_STREAMS_COMMAND_RETRY_DELAY_MS));
      }
    }
  }

  /**
   * Log a command-level consumer-loop failure, at most once per
   * {@link REDIS_STREAMS_WARN_DEDUPLICATION_WINDOW_MS} per distinct message.
   *
   * A changed message is logged immediately and resets the window — the
   * failure mode being dampened is one stuck command repeating, and treating
   * a *new* failure as more of the same is how a rate limit starts hiding the
   * thing it was added to make readable.
   */
  private warnLoopFailure(error: Error): void {
    const now = Date.now();
    const repeated = error.message === this.lastLoggedLoopFailure;
    if (repeated && now - this.lastLoggedLoopFailureAtMs < REDIS_STREAMS_WARN_DEDUPLICATION_WINDOW_MS) {
      this.suppressedLoopFailures++;
      return;
    }
    const suppressed = this.suppressedLoopFailures > 0 ? ` (${this.suppressedLoopFailures} identical failure(s) suppressed)` : '';
    this.log.warn(`RedisStreams consumer loop error: ${error.message}${suppressed}`);
    this.lastLoggedLoopFailure = error.message;
    this.lastLoggedLoopFailureAtMs = now;
    this.suppressedLoopFailures = 0;
  }

  private resetLoopFailureLog(): void {
    this.lastLoggedLoopFailure = '';
    this.lastLoggedLoopFailureAtMs = 0;
    this.suppressedLoopFailures = 0;
  }

  /* ------------------------------- reclaim ------------------------------- */

  /**
   * Arm the next reclaim pass on the system scheduler (#462).
   *
   * One-shot and re-armed when a pass finishes, rather than a fixed rate, so a
   * pass that outlasts the interval — a slow Redis, a long pending list — is
   * never overlapped by the next one claiming the same entries.
   *
   * The passes run on the **producer** client.  The consumer client spends its
   * life inside a blocking `XREADGROUP`, and ioredis serialises commands on a
   * connection, so an `XAUTOCLAIM` sent there would wait out the block first.
   * Which connection claims does not matter to Redis: the consumer name is an
   * argument.  `client` binds the pass to the generation that armed it, the
   * way {@link consumerLoop} is bound to its client.
   */
  private scheduleReclaimPass(client: IoredisClientLike): void {
    const settings = resolveReclaimSettings(this.options.reclaim);
    if (settings === null) return;
    this.reclaimTimer = this.system.scheduler.scheduleOnceFunction(settings.intervalMs, () => {
      this.reclaimTimer = null;
      void this.runReclaimPass(client, settings);
    });
  }

  /** One pass: every stream once, then the next pass is armed. */
  private async runReclaimPass(client: IoredisClientLike, settings: ResolvedReclaimSettings): Promise<void> {
    for (const stream of this.options.streams ?? []) {
      if (this.redisProducer !== client) return;
      try {
        await this.reclaimStream(client, stream, settings);
        this.lastLoggedReclaimFailure = '';
      } catch (e) {
        if (this.redisProducer !== client) return;
        // A connection-level failure is the consumer loop's to report — it
        // shares the outage and owns the reconnect.  A command-level one
        // (an `XAUTOCLAIM` on a Redis older than 6.2, say) repeats every tick,
        // so it is logged when it changes rather than each time.
        const message = e instanceof Error ? e.message : String(e);
        if (message !== this.lastLoggedReclaimFailure) {
          this.log.warn(`RedisStreams reclaim of '${stream}' failed: ${message}`);
          this.lastLoggedReclaimFailure = message;
        }
      }
    }
    if (this.redisProducer === client && this.reclaimTimer === null) this.scheduleReclaimPass(client);
  }

  /**
   * One `XAUTOCLAIM` step of `stream`'s walk: take over what has been idle long
   * enough, settle what no longer exists, and deliver — or give up on — the
   * rest.
   */
  private async reclaimStream(client: IoredisClientLike, stream: string, settings: ResolvedReclaimSettings): Promise<void> {
    const { group, consumer } = this.options.consumerGroup!;
    const start = this.reclaimCursors.get(stream) ?? REDIS_STREAM_WALK_START;
    const reply = parseAutoClaimReply(
      await client.xautoclaim(stream, group, consumer, String(settings.minIdleTimeMs), start, 'COUNT', String(settings.count)),
    );
    // `0-0` is Redis's "the walk reached the end"; storing it restarts the
    // walk from the beginning on the next pass, which is what is wanted.
    this.reclaimCursors.set(stream, reply.nextCursor);
    // Entries that were deleted from the stream while pending can never be
    // delivered.  Redis 7 already drops them from the pending list and only
    // reports them; Redis 6.2 claims them with no fields and leaves them
    // there, so they are acknowledged — harmless on 7, necessary on 6.2.
    if (reply.deletedIds.length > 0) await client.xack(stream, group, ...reply.deletedIds);
    if (reply.entries.length === 0) return;

    const attempts = await this.deliveryCountsOf(
      client,
      stream,
      reply.entries.map((entry) => entry.id),
    );
    const policy = resolveBrokerPoisonMessagePolicy(this.options);
    for (const { id, fields } of reply.entries) {
      const attempt = attempts.get(id);
      const entry: RedisStreamEntry =
        attempt === undefined ? { stream, id, fields } : { stream, id, fields, deliveryAttempt: attempt };
      if (policy !== null && attempt !== undefined && attempt > policy.maxAttempts) {
        await this.giveUpOnEntry(client, entry, attempt, policy);
        continue;
      }
      this.options.target?.tell(entry);
    }
  }

  /**
   * The `deadLetter` policy gave up on `entry` (#991).  `attempt` is the
   * delivery `XAUTOCLAIM` just counted, so the deliveries that failed are one
   * fewer — the `maxAttempts`-th of them is the one being given up on, the
   * same reading the other brokers use.  The `XACK` comes first: it is what
   * takes the entry out of the pending list, so a failing one leaves it there
   * for the next pass to try again rather than dead-lettering it twice.
   */
  private async giveUpOnEntry(
    client: IoredisClientLike,
    entry: RedisStreamEntry,
    attempt: number,
    policy: BrokerPoisonMessagePolicy,
  ): Promise<void> {
    await client.xack(entry.stream, this.options.consumerGroup!.group, entry.id);
    this.giveUpOnPoisonMessage('redis-streams', entry, `entry ${entry.stream}/${entry.id}`, attempt - 1, policy);
  }

  /**
   * Redis's own delivery count of each of `ids` — the `times-delivered` column
   * of the extended `XPENDING` form, read after `XAUTOCLAIM` has counted the
   * delivery it is about to make.  `XAUTOCLAIM` reports no count itself.
   *
   * The range `[first, last]` of the claimed ids can hold other entries this
   * consumer has pending, so it is paged — Redis 6.2 takes an exclusive `(`
   * start — until every claimed id is found or the range runs out.  An id not
   * found (acknowledged in between) simply has no count.
   */
  private async deliveryCountsOf(
    client: IoredisClientLike,
    stream: string,
    ids: ReadonlyArray<string>,
  ): Promise<Map<string, number>> {
    const { group, consumer } = this.options.consumerGroup!;
    const wanted = new Set(ids);
    const counts = new Map<string, number>();
    const pageSize = ids.length;
    const end = ids[ids.length - 1]!;
    let start = ids[0]!;
    for (;;) {
      const rows = await client.xpending(stream, group, start, end, String(pageSize), consumer);
      if (!Array.isArray(rows) || rows.length === 0) break;
      for (const row of rows as PendingEntryRow[]) {
        const id = String(row[0]);
        if (wanted.has(id)) counts.set(id, Number(row[3]));
      }
      if (counts.size === wanted.size || rows.length < pageSize) break;
      start = `(${String((rows as PendingEntryRow[])[rows.length - 1]![0])}`;
    }
    return counts;
  }
}

/** The start of a stream's `XAUTOCLAIM` walk, and the cursor Redis returns when the walk is done. */
const REDIS_STREAM_WALK_START = '0-0';

/** A `reclaim` block with its defaults filled in. */
type ResolvedReclaimSettings = {
  readonly minIdleTimeMs: number;
  readonly intervalMs: number;
  readonly count: number;
};

/** The reclaim settings `reclaim` asks for, or `null` when it is absent — reclaim off. */
function resolveReclaimSettings(reclaim: RedisStreamsReclaimSettings | undefined): ResolvedReclaimSettings | null {
  if (reclaim === undefined) return null;
  return {
    minIdleTimeMs: reclaim.minIdleTimeMs ?? DEFAULT_REDIS_STREAMS_RECLAIM_MIN_IDLE_TIME_MS,
    intervalMs: reclaim.intervalMs ?? DEFAULT_REDIS_STREAMS_RECLAIM_INTERVAL_MS,
    count: reclaim.count ?? DEFAULT_REDIS_STREAMS_RECLAIM_COUNT,
  };
}

/** A stream entry's flat `[name, value, name, value, …]` field list as a record. */
function fieldsOf(flat: ReadonlyArray<string>): Record<string, string> {
  const fields: Record<string, string> = {};
  for (let i = 0; i + 1 < flat.length; i += 2) {
    fields[flat[i]!] = flat[i + 1]!;
  }
  return fields;
}

/** One row of the extended `XPENDING` form: id, consumer, idle ms, times delivered. */
type PendingEntryRow = [string, string, number | string, number | string];

/** An `XAUTOCLAIM` reply, decoded. */
type AutoClaimReply = {
  readonly nextCursor: string;
  readonly entries: ReadonlyArray<{ readonly id: string; readonly fields: Record<string, string> }>;
  /** Claimed ids whose entry no longer exists in the stream. */
  readonly deletedIds: ReadonlyArray<string>;
};

/**
 * Decode both shapes `XAUTOCLAIM` replies in.  Redis 6.2 answers
 * `[cursor, entries]` and lists an entry deleted from the stream as
 * `[id, nil]`; Redis 7 answers `[cursor, entries, deletedIds]` and leaves the
 * deleted ones out of `entries`.  Both kinds of deleted entry end up in
 * `deletedIds`.
 */
function parseAutoClaimReply(reply: unknown): AutoClaimReply {
  if (!Array.isArray(reply) || reply.length < 2) {
    throw new Error(`unexpected XAUTOCLAIM reply: ${JSON.stringify(reply)}`);
  }
  const [cursor, rawEntries, rawDeleted] = reply as [unknown, unknown, unknown];
  const entries: Array<{ id: string; fields: Record<string, string> }> = [];
  const deletedIds: string[] = Array.isArray(rawDeleted) ? rawDeleted.map(String) : [];
  for (const rawEntry of Array.isArray(rawEntries) ? rawEntries : []) {
    if (!Array.isArray(rawEntry)) continue;
    const [id, fields] = rawEntry as [unknown, unknown];
    if (Array.isArray(fields)) entries.push({ id: String(id), fields: fieldsOf(fields.map(String)) });
    else deletedIds.push(String(id));
  }
  return { nextCursor: String(cursor), entries, deletedIds };
}

/* ----------------------------- HOCON reader ----------------------------- */

/**
 * The camelCase spellings Redis Streams' own leaves had before #1443, mapped
 * to the leaves that replaced them — see `BrokerActor.retiredLeaves`.  The
 * renamed group takes two kinds of entry: `consumerGroup` refuses the old
 * group whatever it holds, and `consumer-group.createIfMissing` the old child
 * written under the new group, which that entry cannot see.
 */
const RETIRED_REDIS_STREAMS_LEAVES: RetiredLeaves = {
  blockMs: 'block',
  consumerGroup: 'consumer-group',
  'consumer-group.createIfMissing': 'consumer-group.create-if-missing',
};

/** The consumer group as the options carry it. */
type ConsumerGroupOptions = NonNullable<RedisStreamsOptionsType['consumerGroup']>;

/**
 * Read the `actor-ts.io.broker.redis-streams` block's own leaves off the
 * system config, at the full paths `keys` holds, the `dead-letter` block
 * (#991) included; the reconnect / breaker / buffer leaves are `BrokerActor`'s.  An unset leaf is omitted.  `block` is a
 * duration, so `5s` and a bare millisecond count read alike.  `target` names
 * an actor and `tls` is certificate material, so neither has a leaf.
 */
export function readRedisStreamsOptionsFromConfig(
  config: Config,
  keys: typeof ConfigKeys.io.broker.redisStreams = ConfigKeys.io.broker.redisStreams,
): Partial<RedisStreamsOptionsType> {
  const out: { -readonly [K in keyof RedisStreamsOptionsType]?: RedisStreamsOptionsType[K] } = {};
  if (config.hasPath(keys.url)) out.url = config.getString(keys.url);
  if (config.hasPath(keys.streams)) out.streams = config.getStringList(keys.streams);
  if (config.hasPath(keys.block)) out.blockMs = config.getDuration(keys.block);
  if (config.hasPath(keys.consumerGroup.root)) out.consumerGroup = readConsumerGroupFromConfig(config, keys.consumerGroup);
  if (config.hasPath(keys.reclaim.root)) out.reclaim = readReclaimFromConfig(config, keys.reclaim);
  return { ...out, ...readBrokerDeadLetterOptionsFromConfig(config, keys.deadLetter) };
}

/**
 * Read `reclaim { … }` as a whole (#462).  A present block reads as an object
 * even when empty, because its presence is what switches the pass on; an
 * unset leaf is omitted so its built-in default applies.  `min-idle-time` and
 * `interval` are durations.
 */
function readReclaimFromConfig(
  config: Config,
  reclaimKeys: typeof ConfigKeys.io.broker.redisStreams.reclaim,
): RedisStreamsReclaimSettings {
  const reclaim: { -readonly [K in keyof RedisStreamsReclaimSettings]: RedisStreamsReclaimSettings[K] } = {};
  if (config.hasPath(reclaimKeys.minIdleTime)) reclaim.minIdleTimeMs = config.getDuration(reclaimKeys.minIdleTime);
  if (config.hasPath(reclaimKeys.interval)) reclaim.intervalMs = config.getDuration(reclaimKeys.interval);
  if (config.hasPath(reclaimKeys.count)) reclaim.count = config.getInt(reclaimKeys.count);
  return reclaim;
}

/**
 * Read `consumer-group { … }` as a whole: `group` and `consumer` are required
 * once the block is there, and an unset `create-if-missing` is omitted so the
 * built-in default applies.
 */
function readConsumerGroupFromConfig(
  config: Config,
  groupKeys: typeof ConfigKeys.io.broker.redisStreams.consumerGroup,
): ConsumerGroupOptions {
  const group: { -readonly [K in keyof ConsumerGroupOptions]: ConsumerGroupOptions[K] } = {
    group: config.getString(groupKeys.group),
    consumer: config.getString(groupKeys.consumer),
  };
  if (config.hasPath(groupKeys.createIfMissing)) group.createIfMissing = config.getBoolean(groupKeys.createIfMissing);
  return group;
}

/* ----------------------------- internals -------------------------------- */

type XReadResult = Array<[string, Array<[string, string[]]>]>;

/**
 * Message fragments that mark a rejected Redis command as one only a new
 * connection can clear (#742).
 *
 * Matching on text is a concession to the driver, not a preference: ioredis
 * reports a lost socket as a plain `Error` whose message carries the reason,
 * and Redis's own error replies are a bare `-CODE message` line — neither
 * side exposes a stable discriminant to match on instead.  The entries are
 * compared case-insensitively because the two sources disagree on case
 * (`Connection is closed.` from the driver, `NOGROUP …` from the server).
 *
 * The table is the classifier, so it stays beside it rather than moving to
 * `src/io/Constants.ts` — it is driver and protocol vocabulary, not a tuned
 * value anyone would re-tune.
 *
 * `NOGROUP` earns its place for a reason the others do not share: the
 * connection is healthy and the command is well-formed, but the consumer
 * group it names is gone, and {@link RedisStreamsActor.createConsumerGroups}
 * — the only thing that re-creates it — runs on connect.  Routing it here is
 * what turns an indefinite `NOGROUP` spin into a recovery.
 */
const CONNECTION_LEVEL_ERROR_MARKERS: readonly string[] = [
  'connection is closed',
  'connection is already closed',
  "stream isn't writeable",
  'max retries per request',
  'econnrefused',
  'econnreset',
  'epipe',
  'etimedout',
  'ehostunreach',
  'enetunreach',
  'enotfound',
  'nogroup',
  'clusterdown',
];

/** True when `error` needs a fresh connection rather than another attempt. */
function isConnectionLevelRedisError(error: Error): boolean {
  const message = error.message.toLowerCase();
  return CONNECTION_LEVEL_ERROR_MARKERS.some((marker) => message.includes(marker));
}

/** The ioredis lifecycle signals the actor listens for. */
export type IoredisClientEvent = 'error' | 'close' | 'end';

/**
 * Minimal ioredis surface the actor depends on.  Exported so a test seam (a
 * subclass overriding {@link RedisStreamsActor.createClient}) can satisfy the
 * shape without the `ioredis` peer-dependency.
 */
export interface IoredisClientLike {
  connect(): Promise<void>;
  on(event: IoredisClientEvent, listener: (error?: Error) => void): void;
  xadd(...args: string[]): Promise<string>;
  xack(stream: string, group: string, ...ids: string[]): Promise<number>;
  xgroup(...args: string[]): Promise<unknown>;
  xreadgroup(...args: string[]): Promise<unknown>;
  /** `XAUTOCLAIM` — used only by the `reclaim` pass (#462). */
  xautoclaim(...args: string[]): Promise<unknown>;
  /** The extended `XPENDING` form — the delivery counts of reclaimed entries (#462, #991). */
  xpending(...args: string[]): Promise<unknown>;
  quit(): Promise<unknown>;
}

/** The ioredis constructor options the actor sets; see {@link RedisStreamsActor.createClient}. */
export type IoredisClientOptionsLike = {
  readonly lazyConnect: boolean;
  /**
   * Certificate material for the dial (#743).  Present only when configured:
   * ioredis reads this option as "negotiate TLS", so an unconditional key
   * would turn a `redis://` dial into a TLS one against a server not serving
   * it.
   */
  readonly tls?: BrokerDriverTlsOptions;
};

export interface IoredisConstructor {
  new (url: string, options: IoredisClientOptionsLike): IoredisClientLike;
}

/** The `ioredis` module surface we use.  Exported as a test seam. */
export type IoredisModuleLike = { default?: IoredisConstructor };

const ioredisLazy: Lazy<Promise<IoredisModuleLike>> = Lazy.of(() =>
  lazyImportModule<IoredisModuleLike>('ioredis', { context: 'RedisStreamsActor' }),
);
