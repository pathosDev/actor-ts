import { match } from 'ts-pattern';
import { ConfigError } from '../../config/Config.js';
import type { Config } from '../../config/Config.js';
import { ConfigKeys } from '../../config/ConfigKeys.js';
import { Lazy } from '../../util/Lazy.js';
import { lazyImportModule } from '../../util/LazyImport.js';
import { safeStringify } from '../../util/SafeStringify.js';
import { JETSTREAM_FETCH_DEFAULT_EXPIRES_MS, JETSTREAM_FETCH_MINIMUM_EXPIRES_MS } from '../Constants.js';
import { BrokerActor, type OutboundEnvelope } from './BrokerActor.js';
import { readBrokerDeadLetterOptionsFromConfig } from './BrokerOptions.js';
import { resolveBrokerPoisonMessagePolicy, type BrokerPoisonMessagePolicy } from './BrokerPoisonMessages.js';
import { toBrokerDriverTls } from './BrokerTls.js';
import type { BrokerDriverTlsOptions } from './BrokerTls.js';
import { JetStreamOptionsValidator, RETIRED_DELIVER_POLICY_KINDS } from './JetStreamOptions.js';
import type { JetStreamOptions, JetStreamOptionsType } from './JetStreamOptions.js';

/**
 * JetStream durable-streaming actor (#3).  Sister to {@link NatsActor}
 * — same NATS connection, same broker scaffold, but the consumer
 * binds a **push consumer** to a durable JetStream subscription so
 * recovery, replay, and explicit acks all work.  Where NatsActor is
 * fire-and-forget pub/sub, JetStreamActor is durable streaming with
 * Kafka-style "exactly-once-with-processing" semantics via the
 * `ack` / `nak` / `term` command handshake.
 *
 * **What this actor does (v1).**
 *
 *   - Connects to NATS, opens a JetStream context.
 *   - Optionally **creates or updates** a stream (`stream.name`,
 *     `subjects`, retention, etc.) at connect time.
 *   - Optionally **creates or updates** a durable consumer
 *     (`consumer.durable`) and binds a push subscription delivering
 *     to `target`.
 *   - Forwards every consumed message to `target` and waits for an
 *     explicit `ack` / `nak` / `term` command before the consumer's
 *     ack-window expires (`ackWaitMs`).  Same shape as KafkaActor's
 *     `commitMode: 'manual'` (#2).
 *   - Publishing supports JetStream idempotent publish via the
 *     `messageId` field (sent as the `Nats-Msg-Id` header — server
 *     dedupes a message-id within the stream's deduplication window).
 *
 * **Out of scope for v1.**
 *
 *   - **KV / Object Store**.  Different JetStream sub-APIs; warrant
 *     their own actors.
 *   - **Stream / consumer deletion**.  Actor only ever creates or
 *     updates — destroying a stream is an operator concern, not a
 *     runtime one.
 *
 * **Example.**
 *
 *   const js = system.spawnAnonymous(() => new JetStreamActor(
 *     JetStreamOptions.create()
 *       .withServers(['nats://localhost:4222'])
 *       .withStream({ name: 'ORDERS', subjects: ['orders.*'] })
 *       .withConsumer({ durable: 'order-processor', ackWaitMs: 30_000 })
 *       .withTarget(orderProcessor),
 *   )));
 *
 *   class OrderProcessor extends Actor<JetStreamMessage> {
 *     constructor(private readonly js: ActorRef<JetStreamCommand>) { super(); }
 *     async onReceive(message: JetStreamMessage) {
 *       try {
 *         await db.insertOrder(JSON.parse(new TextDecoder().decode(message.payload)));
 *         this.js.tell({ kind: 'acknowledgment', ackToken: message.ackToken });
 *       } catch (e) {
 *         this.js.tell({ kind: 'negativeAcknowledgment', ackToken: message.ackToken, delayMs: 5_000 });
 *       }
 *     }
 *   }
 */

/** Inbound JetStream message handed to subscribers. */
export type JetStreamMessage = {
  readonly subject: string;
  readonly payload: Uint8Array;
  /** Reply subject (for request/reply patterns); empty when not set. */
  readonly replyTo: string;
  /** Stream sequence — unique within the stream, monotonic per stream. */
  readonly streamSequence: number;
  /** Consumer delivery sequence — bumps on every (re-)delivery. */
  readonly consumerSequence: number;
  /**
   * Number of times this message has been delivered (1 = first try) — the
   * server's own count, and the one a `deadLetter` policy compares with
   * `maxAttempts` (#991).
   */
  readonly deliveries: number;
  /**
   * Acknowledgment token — forward it as
   * `{ kind: 'acknowledgment', ackToken }` (or `negativeAcknowledgment` /
   * `terminate` / `inProgress`) to settle **this** delivery.
   *
   * Opaque and actor-local, the same shape `AmqpDelivery.ackToken` uses: it
   * names one *delivery*, where `streamSequence` names a *message*.
   * JetStream reuses `streamSequence` verbatim on every redelivery and bumps
   * only `consumerSequence` / `deliveries`, so two in-flight deliveries of one
   * message — which pull mode reaches routinely, since fetch batches overlap —
   * are indistinguishable by `streamSequence` and the second would evict the
   * first from the pending-ack map (#710).  Never send it back to the broker;
   * it means nothing outside this actor instance and does not survive a
   * reconnect.
   *
   * **Inert under `ackPolicy: 'none'`.**  The token is still minted and
   * shipped in that mode, because the field is not optional and the delivery
   * is otherwise identical — but nothing is registered against it, so it
   * names no delivery and every settle command carrying it is ignored.  The
   * drop is reported at `debug` there rather than at `warn`, since in that
   * mode it is the documented behaviour and not a lost acknowledgment
   * (#1510).
   */
  readonly ackToken: number;
  /** Server-assigned timestamp in ms since epoch. */
  readonly timestamp: number;
  /** Optional per-message headers (e.g. `Nats-Msg-Id`). */
  readonly headers: Readonly<Record<string, string>>;
};

/** Outbound JetStream publish — payload + optional dedupe headers. */
export type JetStreamPublish = {
  readonly subject: string;
  readonly payload: Uint8Array | string;
  /**
   * Optional dedupe id — sent as `Nats-Msg-Id` header so a re-publish
   * within the stream's deduplication window is idempotent.
   */
  readonly messageId?: string;
  /**
   * Optional expected last sequence — server rejects the publish if
   * the stream's last seq doesn't match (optimistic concurrency).
   */
  readonly expectedLastSequence?: number;
  /** Extra headers (free-form). */
  readonly headers?: Readonly<Record<string, string>>;
};

/** Stream lifecycle policy at connect time. */
export type JetStreamStreamConfig = {
  readonly name: string;
  readonly subjects: ReadonlyArray<string>;
  readonly retention?: 'limits' | 'interest' | 'workqueue';
  readonly storage?: 'memory' | 'file';
  readonly maxMessages?: number;
  readonly maxBytes?: number;
  readonly maxAge?: number; // ns; pass through verbatim
  /** Auto-create or update at connect time.  Default true. */
  readonly create?: boolean;
};

/** Start a new consumer at one stream sequence. */
type ByStartSequenceDeliverPolicy = { readonly kind: 'by-start-sequence'; readonly startSeq: number };

/** Start a new consumer at the first message stored at or after an instant, in epoch milliseconds. */
type ByStartTimeDeliverPolicy = { readonly kind: 'by-start-time'; readonly startTimeMs: number };

/** Push or pull consumer config (#62). */
export type JetStreamConsumerConfig = {
  /** Durable name — required so the consumer survives restarts. */
  readonly durable: string;
  /**
   * Consumer mode (#62).  `'push'` *(default)* — server pushes
   * messages; the actor's internal pump iterates the subscription
   * and waits per-message for ack/nak/term.  `'pull'` — caller
   * drives fetches with `{ kind: 'fetch', batch, expiresMs }`
   * commands; messages within a fetch still go through the same
   * ack handshake.  Pull mode lets the application self-pace,
   * which fits slow/bursty consumers better than push fan-out.
   */
  readonly mode?: 'push' | 'pull';
  /**
   * Where in the stream to start the new consumer.  Default `'all'`.
   *
   * The object kinds spell their words out, as nats.js's own
   * `by_start_sequence` does; `startSeq` stays short because it mirrors the
   * driver's `opt_start_seq`, the name its value is handed on as.
   */
  readonly deliverPolicy?: 'all' | 'last' | 'new' | ByStartSequenceDeliverPolicy | ByStartTimeDeliverPolicy;
  /** `'explicit'` (default — ack/nak/term required), `'none'`, or `'all'`. */
  readonly ackPolicy?: 'explicit' | 'none' | 'all';
  /** Max time before the consumer redelivers without an ack.  Default 30s. */
  readonly ackWaitMs?: number;
  /** Subject filter — defaults to all subjects in the stream. */
  readonly filterSubject?: string;
  /** Max in-flight unacked messages.  Default 1024 (server default). */
  readonly maxAcknowledgmentPending?: number;
  /** Auto-create or update at connect time.  Default true. */
  readonly create?: boolean;
};

/** Publish a message via the actor's JetStream client. */
type PublishCommand = { readonly kind: 'publish'; readonly publish: JetStreamPublish };

/*
 * The four settle commands are keyed by `ackToken` — the delivery-scoped
 * token carried on the `JetStreamMessage` they answer — and never by
 * `streamSequence`.  See {@link JetStreamMessage.ackToken} for why (#710).
 */

/** Acknowledge a delivered message — server marks consumed. */
type AcknowledgmentCommand = { readonly kind: 'acknowledgment'; readonly ackToken: number };

/** Negative-ack — server redelivers (after optional `delayMs`). */
type NegativeAcknowledgmentCommand = {
  readonly kind: 'negativeAcknowledgment';
  readonly ackToken: number;
  readonly delayMs?: number;
};

/** Terminal failure — server drops the message permanently. */
type TerminateCommand = { readonly kind: 'terminate'; readonly ackToken: number; readonly reason?: string };

/** Heartbeat — extend the ack-wait window for a long-running handler. */
type InProgressCommand = { readonly kind: 'inProgress'; readonly ackToken: number };

/**
 * Pull-mode (#62) — fetch up to `batch` messages, returning early
 * after `expiresMs` (default 5 s) if fewer are available.  Each
 * fetched message still goes through the same ack/nak/term
 * handshake as push-mode.  Sending `fetch` to a push-mode
 * consumer is a silent no-op with a warn log.
 */
type FetchCommand = { readonly kind: 'fetch'; readonly batch: number; readonly expiresMs?: number };

export type JetStreamCommand =
  | PublishCommand
  | AcknowledgmentCommand
  | NegativeAcknowledgmentCommand
  | TerminateCommand
  | InProgressCommand
  | FetchCommand;

/**
 * The four commands that settle one delivery, by the `kind` they carry.
 *
 * It is the `kind` rather than a prose verb because the log line built from
 * it is read next to the call site that sent the command: an operator
 * correlating a drop against their own `tell` wants the word they wrote.
 */
type SettleCommandKind =
  | AcknowledgmentCommand['kind']
  | NegativeAcknowledgmentCommand['kind']
  | TerminateCommand['kind']
  | InProgressCommand['kind'];

export class JetStreamActor extends BrokerActor<JetStreamOptionsType, JetStreamCommand, JetStreamPublish> {
  private nc: NatsConnectionLike | null = null;
  private js: JetStreamClientLike | null = null;
  private subscription: JetStreamMessageStreamLike | null = null;
  /** Pull-consumer handle (#62).  Non-null when consumer.mode === 'pull'. */
  private pullConsumer: PullConsumerLike | null = null;
  /**
   * Map of `ackToken` → in-flight ack handle for the manual-ack pump.
   *
   * Keyed on the **delivery**, not on the message: `streamSequence` is reused
   * verbatim on every redelivery, and this map is shared by every delivery
   * path, so keying it on `streamSequence` made two in-flight deliveries of one
   * message collide — the later `set` evicted the earlier entry, whose
   * ack-timeout then deleted the *live* one and dropped its acknowledgment
   * (#710).  Push mode reaches that only across a reconnect; pull mode
   * reaches it in steady state, because fetch batches overlap by design (see
   * {@link onFetch}).
   */
  private readonly pending = new Map<number, PendingAcknowledgment>();
  /**
   * Source of {@link JetStreamMessage.ackToken}.  Monotonic per actor
   * instance and never reset — a token minted before a reconnect must not
   * collide with one minted after it, or a settle command that raced the
   * disconnect would land on an unrelated delivery.
   */
  private nextAcknowledgmentToken = 1;

  constructor(options: JetStreamOptions = {}) {
    super(options);
  }

  protected configKey(): string {
    return ConfigKeys.io.broker.jetstream.root;
  }
  protected builtInDefaultOptions(): Partial<JetStreamOptionsType> {
    return {};
  }
  protected readOptionsFromConfig(config: Config): Partial<JetStreamOptionsType> {
    return readJetStreamOptionsFromConfig(config);
  }
  protected requiredOptions(): ReadonlyArray<keyof JetStreamOptionsType> {
    return ['servers'];
  }
  protected override optionsValidator(): JetStreamOptionsValidator {
    return new JetStreamOptionsValidator();
  }
  protected endpointLabel(): string {
    const servers = this.options.servers;
    if (Array.isArray(servers)) return servers.join(',');
    return typeof servers === 'string' ? servers : '';
  }

  /** @internal Test seam — override to inject a fake transport module. */
  protected natsModule(): Promise<NatsModuleLike> {
    return natsLazy.get();
  }

  /**
   * @internal Test seam — override to inject a fake JetStream module.
   *
   * Separate from {@link natsModule} because nats.js v3 split the package:
   * `connect()` lives in the transport, `jetstream()` and
   * `jetstreamManager()` are free functions in `@nats-io/jetstream` that take
   * the connection.  A fake connection therefore no longer carries the
   * JetStream entry points, and a test that wants them has to say so here.
   */
  protected jetStreamModule(): Promise<JetStreamModuleLike> {
    return jetStreamLazy.get();
  }

  /**
   * Build a `NatsConnectionLike`.  Override in a test subclass to
   * inject a mock connection (the transport peer-dep is heavy and not
   * necessary for unit tests).
   *
   * Overriding this replaces the connect options, TLS included — override
   * {@link natsModule} instead when a test wants to *observe* them.
   */
  protected async createNatsConnection(): Promise<NatsConnectionLike> {
    const nats = await this.natsModule();
    const servers = Array.isArray(this.options.servers) ? [...this.options.servers] : [this.options.servers as string];
    return nats.connect({
      servers,
      token: this.options.token,
      user: this.options.user,
      pass: this.options.password,
      name: this.options.name,
      tls: toBrokerDriverTls(this.options.tls),
    });
  }

  protected async connectImplementation(): Promise<void> {
    this.nc = await this.createNatsConnection();
    const jetStream = await this.jetStreamModule();
    this.js = jetStream.jetstream(this.nc);

    // Stream lifecycle: create-or-update if asked.
    if (this.options.stream && (this.options.stream.create ?? true)) {
      const jsm = await jetStream.jetstreamManager(this.nc);
      await upsertStream(jsm, this.options.stream);
    }

    // Consumer + subscription (push) or pull handle.
    if (this.options.consumer) {
      const mode = this.options.consumer.mode ?? 'push';
      if (this.options.consumer.create ?? true) {
        if (!this.options.stream?.name) {
          throw new Error('JetStreamActor: consumer.create requires stream.name');
        }
        const jsm = await jetStream.jetstreamManager(this.nc);
        await upsertConsumer(
          jsm,
          this.options.stream.name,
          this.options.consumer,
          mode === 'push' ? pushDeliverSubject(this.options.stream.name, this.options.consumer.durable) : undefined,
          resolveBrokerPoisonMessagePolicy(this.options)?.maxAttempts,
        );
      }
      if (!this.options.stream?.name) {
        throw new Error('JetStreamActor: consumer requires stream.name');
      }
      if (mode === 'push') {
        // A push consumer is one the *server* delivers to, which it only
        // does when the consumer carries a `deliver_subject`.  v3 enforces
        // that split at the accessor: `consumers.get` refuses a push
        // consumer and `getPushConsumer` refuses a pull one, so the mode
        // chosen here and the config written above have to agree.
        const pushConsumer = await this.js.consumers.getPushConsumer(this.options.stream.name, this.options.consumer.durable);
        this.subscription = await pushConsumer.consume();
        void this.runPump();
      } else {
        // Pull mode (#62) — grab the consumer handle but DON'T start
        // a pump.  Messages flow only when the caller sends `fetch`.
        this.pullConsumer = await this.js.consumers.get(this.options.stream.name, this.options.consumer.durable);
      }
    }

    void this.nc.closed().then((err) => {
      this.handleConnectionLost(err ?? new Error('nats connection closed'));
    });
  }

  protected async disconnectImplementation(): Promise<void> {
    // *Settle* every still-pending ack, rather than naking the handle and
    // clearing the map.  Clearing alone dropped the entry but left its
    // ack-timeout armed and its promise pending: the timer then fired long
    // after the reconnect had installed fresh entries, and its delete —
    // unconditional, and keyed on `streamSequence` before #710 — evicted the live
    // entry for the very message the server had just redelivered.  Every
    // reconnect that completed inside `ackTimeoutMs` reached that, push mode
    // included.  `fail` clears the timer and rejects the awaiting
    // `deliverAndAwaitAcknowledgment`, whose catch does the same best-effort
    // `handle.nak()` this used to do inline — so the wire behaviour is
    // unchanged and the orphan is gone (#710).
    if (this.pending.size > 0) {
      // Snapshot and clear first: `fail` rejects synchronously and the
      // rejection handler runs off this loop, so iterating the live map
      // while it settles would be iterating a map that is being mutated.
      const inFlight = [...this.pending.values()];
      this.pending.clear();
      // One line per disconnect, not one per delivery.  Every entry reaches
      // the shared catch in `deliverAndAwaitAcknowledgment` separately, and a
      // push consumer with `maxAcknowledgmentPending` in the hundreds turns a
      // flapping connection into hundreds of warn lines per flap.  The count
      // is what an operator acts on; the individual sequences are detail, and
      // `PendingSettleFailure` is what routes them to `debug` (#1510).
      this.log.warn(
        `JetStreamActor: connection lost with ${inFlight.length} `
          + `${inFlight.length === 1 ? 'delivery' : 'deliveries'} in flight `
          + `— letting the consumer redeliver`,
      );
      for (const pendingAck of inFlight) {
        pendingAck.fail(
          new PendingSettleFailure(
            'connectionLost',
            `connection lost before ack/nak/term for `
              + `streamSequence=${pendingAck.streamSequence} (ackToken=${pendingAck.ackToken})`,
          ),
        );
      }
    }
    if (this.subscription) {
      try {
        this.subscription.stop();
      } catch {
        /* */
      }
      this.subscription = null;
    }
    // Pull consumer doesn't own a long-lived subscription — drop the
    // reference and the underlying nats client cleans up on drain.
    this.pullConsumer = null;
    if (this.nc) {
      try {
        await this.nc.drain();
      } catch {
        /* */
      }
      this.nc = null;
    }
    this.js = null;
  }

  protected async dispatchOutgoing(env: OutboundEnvelope<JetStreamPublish>): Promise<void> {
    if (!this.js) throw new Error('JetStreamActor: not connected');
    const publish = env.payload;
    const bytes = typeof publish.payload === 'string' ? new TextEncoder().encode(publish.payload) : publish.payload;
    await this.js.publish(publish.subject, bytes, {
      msgID: publish.messageId,
      expect: publish.expectedLastSequence !== undefined ? { lastSequence: publish.expectedLastSequence } : undefined,
      headers: publish.headers,
    });
  }

  protected override onCommand(command: JetStreamCommand): void {
    // Compile-time exhaustiveness: adding a new JetStreamCommand variant
    // forces this site to handle it explicitly (TS error otherwise).
    match(command)
      .with({ kind: 'publish' }, (m) => this.onPublish(m))
      .with({ kind: 'acknowledgment' }, (m) => this.onAcknowledgment(m))
      .with({ kind: 'negativeAcknowledgment' }, (m) => this.onNegativeAcknowledgment(m))
      .with({ kind: 'terminate' }, (m) => this.onTerminate(m))
      .with({ kind: 'inProgress' }, (m) => this.onInProgress(m))
      .with({ kind: 'fetch' }, (m) => void this.onFetch(m))
      .exhaustive();
  }

  /* ----------------------------- internals ----------------------------- */

  private onPublish(command: PublishCommand): void {
    this.enqueueOutbound(command.publish);
  }

  private async runPump(): Promise<void> {
    if (!this.subscription) return;
    for await (const message of this.subscription) {
      await this.deliverAndAwaitAcknowledgment(message);
    }
  }

  /**
   * Pull-mode fetch (#62) — request up to `batch` messages, fan them
   * to `target`, and wait per-message for ack/nak/term using the same
   * `deliverAndAwaitAcknowledgment` helper as the push pump.  Returns once every
   * message in the batch has been acked or its ack-timeout has fired.
   *
   * **Fetches overlap, and must.**  The `fetch` arm of {@link onCommand}
   * dispatches this with `void`, so the mailbox turn ends immediately and a
   * second `fetch` runs while the first batch's acks are still outstanding.
   * That is not an oversight to be tightened up later: the acks this call
   * waits for arrive *as mailbox messages*, so a `fetch` arm that returned
   * the promise would hold the turn open on a handshake only a later turn
   * can complete — a deadlock, not a serialisation.  Overlapping batches are
   * therefore a supported steady state, and they are what makes two
   * deliveries of one `streamSequence` concurrent; the pending map is keyed per
   * delivery so that stays harmless (#710).
   */
  private async onFetch(command: FetchCommand): Promise<void> {
    const { batch, expiresMs } = command;
    if (!this.pullConsumer) {
      this.log.warn('JetStreamActor: fetch on push-mode (or disconnected) consumer — ignored');
      return;
    }
    if (!Number.isInteger(batch) || batch <= 0) {
      this.log.warn(`JetStreamActor: fetch batch must be a positive integer, got ${batch} — ignored`);
      return;
    }
    let messages: AsyncIterable<JetStreamMessageHandleLike>;
    try {
      messages = await this.pullConsumer.fetch({
        max_messages: batch,
        // nats.js rejects anything under a second client-side, before the
        // request reaches the server ("'expires' must be at least 1000ms"),
        // so a caller asking for less would get a thrown fetch rather than a
        // short one.  Clamp instead: a fetch is a batching hint, and the
        // caller's intent — "do not wait long" — is served by the floor.
        expires: Math.max(expiresMs ?? JETSTREAM_FETCH_DEFAULT_EXPIRES_MS, JETSTREAM_FETCH_MINIMUM_EXPIRES_MS),
      });
    } catch (err) {
      this.log.warn(`JetStreamActor: fetch failed: ${(err as Error).message}`);
      return;
    }
    // Drain the fetch result.  The iterator completes either when the
    // batch is full or when `expires` ms elapses — empty-batch is
    // therefore a normal end condition, NOT an error.
    const handles: JetStreamMessageHandleLike[] = [];
    for await (const message of messages) handles.push(message);
    // Deliver everything to target first (typical pull-consumer
    // semantics: the application sees the whole batch at once), then
    // wait in parallel for the per-message acks.  Serial-await within
    // a batch would deadlock if the target processes them out of
    // order, which is the natural actor pattern.
    await Promise.all(handles.map((handle) => this.deliverAndAwaitAcknowledgment(handle)));
  }

  /**
   * Shared per-message delivery path used by both the push pump and
   * `onFetch`.  Tells the message to `target`, then awaits an
   * external ack / nak / term (unless `ackPolicy === 'none'`).
   */
  private async deliverAndAwaitAcknowledgment(messageHandle: JetStreamMessageHandleLike): Promise<void> {
    const target = this.options.target;
    const ackTimeoutMs = this.options.acknowledgmentTimeout ?? this.options.consumer?.ackWaitMs ?? 30_000;
    const handle: JetStreamMessageHandleLike = messageHandle;
    const info = handle.info;
    // Minted per delivery, before the tell: the token the application sends
    // back is the only thing that distinguishes this delivery from the next
    // redelivery of the same message.
    const ackToken = this.nextAcknowledgmentToken++;
    const streamSequence = info.streamSequence;
    const message: JetStreamMessage = {
      subject: handle.subject,
      payload: handle.data,
      replyTo: handle.reply ?? '',
      streamSequence,
      consumerSequence: info.deliverySequence,
      deliveries: info.deliveryCount,
      ackToken,
      timestamp: info.timestampNanos !== undefined ? Math.floor(info.timestampNanos / 1_000_000) : Date.now(),
      headers: extractHeaders(handle.headers),
    };
    if (target) target.tell(message);

    // No pending entry in this mode — the token above was minted and shipped
    // anyway, and {@link findPendingAcknowledgment} is where that is accounted
    // for: a settle command naming it is ignored at `debug` rather than at
    // `warn`, because here the miss is the mode rather than a lost ack.
    if (this.options.consumer?.ackPolicy === 'none') return;

    try {
      await new Promise<void>((resolve, reject) => {
        let entry: PendingAcknowledgment | undefined;
        const timer = setTimeout(() => {
          // Identity-checked, not a bare `delete(ackToken)`.  A per-delivery
          // key already makes a collision impossible, so today this can only
          // ever be true — but the delete is the one unconditional mutation
          // on a path that runs long after its own entry may have been
          // settled and replaced, and an unconditional one is exactly how
          // #710 turned a superseded entry into an evictor of the live one.
          // Cheap, and it keeps this correct under any future re-keying.
          if (this.pending.get(ackToken) === entry) this.pending.delete(ackToken);
          reject(
            new PendingSettleFailure(
              'acknowledgmentTimeout',
              `no ack/nak/term for streamSequence=${streamSequence} ` + `(ackToken=${ackToken}) within ${ackTimeoutMs}ms`,
            ),
          );
        }, ackTimeoutMs);
        entry = {
          ackToken,
          streamSequence,
          message,
          handle,
          done: () => {
            clearTimeout(timer);
            resolve();
          },
          fail: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        };
        this.pending.set(ackToken, entry);
      });
    } catch (err) {
      // One prefix, not two.  Both messages above used to carry
      // `JetStreamActor: ` themselves, so every line this wrote read
      // `JetStreamActor: pump JetStreamActor: …` — inherited from the
      // ack-timeout message and then copied by the connection-lost one
      // (#1510).  The prefix belongs to the site that logs, not to the site
      // that builds the reason.
      const line = `JetStreamActor: pump ${(err as Error).message} — letting consumer redeliver`;
      // The level is read off the failure's tag, never off its text: a
      // connection loss is already summarised by the one aggregate line
      // `disconnectImplementation` wrote, and this is the detail behind it.
      // An ack-timeout names one handler that did not answer and stays WARN.
      const timedOut = err instanceof PendingSettleFailure && err.failureKind === 'acknowledgmentTimeout';
      // A timeout is a failed attempt; a connection loss is not the message's
      // fault, and a nak or term sent on the way out is a guess anyway.
      if (timedOut && this.terminateIfExhausted(message, handle)) return;
      if (err instanceof PendingSettleFailure && err.failureKind === 'connectionLost') {
        this.log.debug(line);
      } else {
        this.log.warn(line);
      }
      try {
        handle.nak();
      } catch {
        /* best-effort */
      }
    }
  }

  /**
   * Give up on a delivery that failed for the `maxAttempts`-th time (#991):
   * `term()` it, so the server neither redelivers it nor counts it as pending,
   * and hand it to {@link giveUpOnPoisonMessage}.  Returns whether it did —
   * `false` without a policy or below the cap, leaving the caller to `nak()`.
   *
   * The server's own `deliveryCount` is the count, so it survives this actor;
   * the consumer's `max_deliver`, set from the same `maxAttempts`, stops a
   * redelivery the server would otherwise make after an ack wait expired with
   * no actor left to see it.
   */
  private terminateIfExhausted(message: JetStreamMessage, handle: JetStreamMessageHandleLike): boolean {
    const policy: BrokerPoisonMessagePolicy | null = resolveBrokerPoisonMessagePolicy(this.options);
    if (policy === null || message.deliveries < policy.maxAttempts) return false;
    try {
      handle.term();
    } catch {
      /* best-effort — max_deliver stops it either way */
    }
    this.giveUpOnPoisonMessage(
      'jetstream',
      message,
      `message streamSequence=${message.streamSequence}`,
      message.deliveries,
      policy,
    );
    return true;
  }

  /**
   * The pending entry a settle command names, or `undefined` with the miss
   * already reported — the one door all four settle handlers go through.
   *
   * `warn`, not `debug`: a miss means a settle command for a delivery that is
   * genuinely no longer in flight, so the message will be redelivered and
   * reprocessed — an at-least-once contract the operator wants to see.  At
   * `debug` (below the `LogLevel.Info` default) the drop was invisible in
   * every default deployment, which is what let #710 run silently.
   *
   * Only `onAcknowledgment` had that line; the other three were a bare
   * `if (!pendingAck) return;` and dropped the command with no signal at any
   * level.  The characteristic bug of the #710 migration is a caller who
   * converts three of its four settle call sites to the delivery-scoped token
   * and misses one, and three of the four gave that caller nothing — worst of
   * them a dropped `terminate`, where the caller asked for a permanent drop
   * and instead gets the ack-timeout's `nak()` and endless redelivery, which
   * is the silent-reprocessing outcome #710 was filed about, reached through
   * a door the fix left open (#1510).
   *
   * Under `ackPolicy: 'none'` the miss is the *normal* case rather than a
   * symptom, so it goes to `debug` there: nothing is ever registered in that
   * mode (see {@link deliverAndAwaitAcknowledgment}), so a consumer that
   * settles defensively would take the warn once per message at full delivery
   * rate — carrying an explanation that is false in that mode, since no
   * delivery timed out, was settled, or predates anything.
   */
  private findPendingAcknowledgment(settleKind: SettleCommandKind, ackToken: number): PendingAcknowledgment | undefined {
    const pendingAck = this.pending.get(ackToken);
    if (pendingAck) return pendingAck;
    if (this.options.consumer?.ackPolicy === 'none') {
      this.log.debug(
        `JetStreamActor: ackPolicy none: ${settleKind} for ackToken=${ackToken} — ignored; `
          + `the token is minted per delivery but names nothing in this mode`,
      );
      return undefined;
    }
    this.log.warn(
      `JetStreamActor: ${settleKind} for unknown ackToken=${ackToken} — ignored; `
        + `the delivery it names already timed out, was settled, or predates a reconnect`,
    );
    return undefined;
  }

  private onAcknowledgment(command: AcknowledgmentCommand): void {
    const { ackToken } = command;
    const pendingAck = this.findPendingAcknowledgment(command.kind, ackToken);
    if (!pendingAck) return;
    try {
      pendingAck.handle.ack();
    } catch (err) {
      pendingAck.fail(err instanceof Error ? err : new Error(String(err)));
      this.pending.delete(ackToken);
      return;
    }
    pendingAck.done();
    this.pending.delete(ackToken);
  }

  private onNegativeAcknowledgment(command: NegativeAcknowledgmentCommand): void {
    const { ackToken, delayMs } = command;
    const pendingAck = this.findPendingAcknowledgment(command.kind, ackToken);
    if (!pendingAck) return;
    if (this.terminateIfExhausted(pendingAck.message, pendingAck.handle)) {
      pendingAck.done();
      this.pending.delete(ackToken);
      return;
    }
    try {
      if (typeof delayMs === 'number' && delayMs > 0) {
        pendingAck.handle.nak(delayMs);
      } else {
        pendingAck.handle.nak();
      }
    } catch {
      /* best-effort — nakWithDelay may be missing on older clients */
    }
    pendingAck.done();
    this.pending.delete(ackToken);
  }

  private onTerminate(command: TerminateCommand): void {
    const { ackToken, reason } = command;
    const pendingAck = this.findPendingAcknowledgment(command.kind, ackToken);
    if (!pendingAck) return;
    this.log.warn(
      `JetStreamActor: term for streamSequence=${pendingAck.streamSequence}`
        + `${reason ? ` (${reason})` : ''} — message dropped permanently`,
    );
    try {
      pendingAck.handle.term();
    } catch {
      /* */
    }
    pendingAck.done();
    this.pending.delete(ackToken);
  }

  private onInProgress(command: InProgressCommand): void {
    const { ackToken } = command;
    const pendingAck = this.findPendingAcknowledgment(command.kind, ackToken);
    if (!pendingAck) return;
    try {
      pendingAck.handle.working();
    } catch {
      /* */
    }
  }
}

/* ---------------------------- HOCON readers ----------------------------- */

/**
 * Read the `actor-ts.io.broker.jetstream` block off the system config, at the
 * full paths `keys` holds; the reconnect / breaker / buffer leaves are
 * `BrokerActor`'s.  An unset leaf is omitted.  Every leaf here was kebab-case
 * or a single word before #1443, so the block has no retired spelling of its
 * own.  `target` names an actor and `tls` is certificate material, so neither
 * has a leaf.
 */
export function readJetStreamOptionsFromConfig(
  config: Config,
  keys: typeof ConfigKeys.io.broker.jetstream = ConfigKeys.io.broker.jetstream,
): Partial<JetStreamOptionsType> {
  const out: { -readonly [K in keyof JetStreamOptionsType]?: JetStreamOptionsType[K] } = {};
  if (config.hasPath(keys.servers)) out.servers = config.getStringList(keys.servers);
  if (config.hasPath(keys.token)) out.token = config.getString(keys.token);
  if (config.hasPath(keys.user)) out.user = config.getString(keys.user);
  if (config.hasPath(keys.password)) out.password = config.getString(keys.password);
  if (config.hasPath(keys.name)) out.name = config.getString(keys.name);
  if (config.hasPath(keys.stream.root)) out.stream = readStreamFromConfig(config, keys.stream);
  if (config.hasPath(keys.consumer.root)) out.consumer = readConsumerFromConfig(config, keys.consumer);
  if (config.hasPath(keys.acknowledgmentTimeout)) {
    out.acknowledgmentTimeout = config.getDuration(keys.acknowledgmentTimeout);
  }
  return { ...out, ...readBrokerDeadLetterOptionsFromConfig(config, keys.deadLetter) };
}

/**
 * Read a `stream { … }` block.
 *
 * Free functions rather than inline blocks in the reader, for the reason
 * {@link readFramingFromConfig} is one: what comes back is a whole nested
 * value, not a leaf, and `mergeOptions` is a shallow spread — so this
 * *reconstructs* the object rather than layering onto whatever sits below.
 * `name` and `subjects` are required by {@link JetStreamStreamConfig}, so an
 * absent one becomes the empty value here and {@link JetStreamOptionsValidator}
 * rejects it at start, naming the leaf.  That is the failure an operator can
 * act on; passing an unnamed stream to `jsm.streams.add` is not.  Every other
 * unset leaf is omitted.
 *
 * `max-age` is read with `getInt`, not `getDuration`: the field is
 * **nanoseconds**, passed through to nats.js verbatim, and a duration string
 * would be parsed as milliseconds and silently mean a million times less.  And
 * not `getNumber`, which takes `7.5`: a fraction of a nanosecond is no span a
 * stream can have, and passed through it would surface at connect, from the
 * server, if at all — rather than at the start, on the key.
 */
function readStreamFromConfig(config: Config, streamKeys: typeof ConfigKeys.io.broker.jetstream.stream): JetStreamStreamConfig {
  const stream: { -readonly [K in keyof JetStreamStreamConfig]: JetStreamStreamConfig[K] } = {
    name: config.hasPath(streamKeys.name) ? config.getString(streamKeys.name) : '',
    subjects: config.hasPath(streamKeys.subjects) ? config.getStringList(streamKeys.subjects) : [],
  };
  if (config.hasPath(streamKeys.retention)) {
    stream.retention = config.getString(streamKeys.retention) as JetStreamStreamConfig['retention'];
  }
  if (config.hasPath(streamKeys.storage)) {
    stream.storage = config.getString(streamKeys.storage) as JetStreamStreamConfig['storage'];
  }
  if (config.hasPath(streamKeys.maxMessages)) stream.maxMessages = config.getInt(streamKeys.maxMessages);
  if (config.hasPath(streamKeys.maxBytes)) stream.maxBytes = config.getBytes(streamKeys.maxBytes);
  if (config.hasPath(streamKeys.maxAge)) stream.maxAge = config.getInt(streamKeys.maxAge);
  if (config.hasPath(streamKeys.create)) stream.create = config.getBoolean(streamKeys.create);
  return stream;
}

/**
 * Read a `consumer { … }` block.  Same reconstruct-the-whole-object contract
 * as {@link readStreamFromConfig}; `durable` is the required leaf the
 * validator checks.
 */
function readConsumerFromConfig(
  config: Config,
  consumerKeys: typeof ConfigKeys.io.broker.jetstream.consumer,
): JetStreamConsumerConfig {
  const consumer: { -readonly [K in keyof JetStreamConsumerConfig]: JetStreamConsumerConfig[K] } = {
    durable: config.hasPath(consumerKeys.durable) ? config.getString(consumerKeys.durable) : '',
  };
  if (config.hasPath(consumerKeys.mode)) {
    consumer.mode = config.getString(consumerKeys.mode) as JetStreamConsumerConfig['mode'];
  }
  const deliverPolicy = readDeliverPolicyFromConfig(config, consumerKeys.deliverPolicy);
  if (deliverPolicy !== undefined) consumer.deliverPolicy = deliverPolicy;
  if (config.hasPath(consumerKeys.ackPolicy)) {
    consumer.ackPolicy = config.getString(consumerKeys.ackPolicy) as JetStreamConsumerConfig['ackPolicy'];
  }
  if (config.hasPath(consumerKeys.ackWait)) consumer.ackWaitMs = config.getDuration(consumerKeys.ackWait);
  if (config.hasPath(consumerKeys.filterSubject)) consumer.filterSubject = config.getString(consumerKeys.filterSubject);
  if (config.hasPath(consumerKeys.maxAcknowledgmentPending)) {
    consumer.maxAcknowledgmentPending = config.getInt(consumerKeys.maxAcknowledgmentPending);
  }
  if (config.hasPath(consumerKeys.create)) consumer.create = config.getBoolean(consumerKeys.create);
  return consumer;
}

/**
 * Read `consumer.deliver-policy`, whose three simple arms are strings and
 * whose two parameterised arms are `kind`-tagged objects.
 *
 * The presence of a nested `kind` is what tells the two apart — the same
 * discrimination {@link readFramingFromConfig} makes, and the reason the
 * object arms keep their TypeScript `kind` spelling (`by-start-sequence`)
 * verbatim as a HOCON *value*: a value round-trips into the union unchanged,
 * where a second spelling would need a translation table nothing else in this
 * file has.  That spelling is kebab-case, like every value a HOCON key takes,
 * and the camelCase one it replaced is refused by name rather than read.
 *
 * `start-time` is epoch **milliseconds**, so it is read with `getInt` rather
 * than `getDuration` — it names an instant, not a span.  `start-seq` is a
 * stream sequence.  Both are whole numbers: `getNumber` would take `7.5` and
 * pass it on to the consumer provisioning at connect, where `getInt` fails the
 * start naming the key.
 *
 * An unrecognised `kind` is a `ConfigError` here rather than something the
 * validator sorts out later, because it has no representation in the union at
 * all — and because the alternative that {@link readFramingFromConfig} takes
 * for its own unknown kind, falling back to the default, would mean replaying
 * a whole stream from the start on a typo.  The string arms *are* left to the
 * validator: they are representable, so they reach it.  So does an object
 * built in code, whose unknown or retired `kind`
 * {@link JetStreamOptionsValidator} refuses, naming the same replacement from
 * the same table.
 */
function readDeliverPolicyFromConfig(
  config: Config,
  policyKeys: typeof ConfigKeys.io.broker.jetstream.consumer.deliverPolicy,
): JetStreamConsumerConfig['deliverPolicy'] {
  if (config.hasPath(policyKeys.kind)) {
    const kind = config.getString(policyKeys.kind);
    if (kind === 'by-start-sequence') {
      return { kind: 'by-start-sequence', startSeq: config.getInt(policyKeys.startSeq) };
    }
    if (kind === 'by-start-time') {
      return { kind: 'by-start-time', startTimeMs: config.getInt(policyKeys.startTime) };
    }
    const replacement = RETIRED_DELIVER_POLICY_KINDS.get(kind);
    if (replacement !== undefined) {
      throw new ConfigError(
        `${policyKeys.kind} = '${kind}' has been renamed to '${replacement}' — every `
          + 'value a HOCON key takes is kebab-case now, and the retired spelling is read by '
          + 'nothing.  Change the value in your application.conf; code that builds the object '
          + 'arm changes the same way, since the TypeScript union was renamed with it.',
      );
    }
    throw new ConfigError(
      `${policyKeys.kind} = '${kind}' is not a delivery policy — the `
        + 'object form is { kind = "by-start-sequence", start-seq = N } or '
        + '{ kind = "by-start-time", start-time = <epoch ms> }.  For the simple '
        + 'policies write the string form: deliver-policy = "all" | "last" | "new".',
    );
  }
  if (!config.hasPath(policyKeys.root)) return undefined;
  return config.getString(policyKeys.root) as JetStreamConsumerConfig['deliverPolicy'];
}

/* ----------------------------- internals -------------------------------- */

type PendingAcknowledgment = {
  /** The map key this entry is stored under — one delivery, not one message. */
  readonly ackToken: number;
  /** The delivery's stream sequence.  For log lines only; never a key (#710). */
  readonly streamSequence: number;
  /** The delivery as the target saw it — what a `deadLetter` policy dead-letters (#991). */
  readonly message: JetStreamMessage;
  readonly handle: JetStreamMessageHandleLike;
  readonly done: () => void;
  readonly fail: (err: Error) => void;
};

/** The two ways a delivery's ack wait ends without a settle command. */
type PendingSettleFailureKind = 'connectionLost' | 'acknowledgmentTimeout';

/**
 * The rejection `deliverAndAwaitAcknowledgment` catches, carrying which of
 * the two ways the wait ended.
 *
 * The tag is what keeps the two log levels apart, and it is a field rather
 * than a substring match on the message because a level read off prose makes
 * the wording of a log line load-bearing.  An ack-timeout names one handler
 * that did not answer in time and stays WARN; a connection loss fails every
 * in-flight entry at once and is summarised by the single aggregate line
 * `disconnectImplementation` writes, so its per-delivery detail is `debug`
 * (#1510).
 */
class PendingSettleFailure extends Error {
  readonly failureKind: PendingSettleFailureKind;

  constructor(failureKind: PendingSettleFailureKind, message: string) {
    super(message);
    this.name = 'PendingSettleFailure';
    this.failureKind = failureKind;
  }
}

/**
 * JetStream API error codes, as the server reports them.
 *
 * Driver and protocol vocabulary rather than tuned values, so they stay
 * beside the code that interprets them — the same call
 * `RedisStreamsActor` makes for its error table. Both mean "the thing you
 * asked me to create is already there", which is the one rejection these
 * upserts treat as benign.
 */
const STREAM_NAME_IN_USE_CODE = 10058;
const CONSUMER_ALREADY_EXISTS_CODE = 10148;

/**
 * Prefix for the subject a push consumer's deliveries are published to.
 *
 * Protocol vocabulary: it exists to stay clear of the application subject
 * space a stream is configured with, because a deliver subject the stream
 * itself captures is refused by the server as a cycle.
 */
const PUSH_DELIVER_SUBJECT_PREFIX = '_deliver';

async function upsertStream(jsm: JetStreamManagerLike, config: JetStreamStreamConfig): Promise<void> {
  try {
    await jsm.streams.add({
      name: config.name,
      subjects: [...config.subjects],
      retention: config.retention,
      storage: config.storage,
      max_msgs: config.maxMessages,
      max_bytes: config.maxBytes,
      max_age: config.maxAge,
    });
  } catch (e) {
    // If the stream exists, update it.  v3 raises a typed `JetStreamApiError`
    // carrying the JetStream API code, so the code is the check and the
    // message match is the fallback for anything that reports only prose.
    if (!isJetStreamApiCode(e, STREAM_NAME_IN_USE_CODE, /in use|already exists/i)) throw e;
    await jsm.streams.update(config.name, {
      subjects: [...config.subjects],
      retention: config.retention,
      storage: config.storage,
      max_msgs: config.maxMessages,
      max_bytes: config.maxBytes,
      max_age: config.maxAge,
    });
  }
}

/**
 * The subject the server publishes a push consumer's deliveries to.
 *
 * It must sit **outside** the stream's own subjects, or the server refuses
 * the consumer with "deliver subject forms a cycle" — the stream would
 * capture its own deliveries.  The `_deliver.` prefix keeps it clear of the
 * application subject space a stream is configured with.
 */
function pushDeliverSubject(streamName: string, durable: string): string {
  return `${PUSH_DELIVER_SUBJECT_PREFIX}.${streamName}.${durable}`;
}

async function upsertConsumer(
  jsm: JetStreamManagerLike,
  streamName: string,
  config: JetStreamConsumerConfig,
  deliverSubject?: string,
  maxDeliver?: number,
): Promise<void> {
  const ackWaitNs = (config.ackWaitMs ?? 30_000) * 1_000_000;
  const consumerConfig: ConsumerAddConfig = {
    durable_name: config.durable,
    ack_policy: config.ackPolicy ?? 'explicit',
    ack_wait: ackWaitNs,
    filter_subject: config.filterSubject,
    max_ack_pending: config.maxAcknowledgmentPending,
    // Present only in push mode.  Its presence is what makes the consumer a
    // push consumer server-side; omitting it yields a pull consumer, which
    // is what the pull path then asks for.
    deliver_subject: deliverSubject,
  };
  // The server-side half of a `deadLetter` policy (#991): the server stops
  // redelivering after this many deliveries even when no actor is there to
  // `term()` the last one.  Absent without a policy — unlimited, the default.
  if (maxDeliver !== undefined) consumerConfig.max_deliver = maxDeliver;
  // Each arm is spelled out and nothing defaults to `all`, because a default
  // turns every value this chain does not know into a consumer that replays
  // the stream from its first message.  The final branch is the compiler's:
  // an arm added to the union without a branch here does not build.  At run
  // time the validator has refused every other value in preStart, so one
  // arrives here only past it — a subclass that skips it, a getter that
  // answers it differently — and then no consumer is provisioned.
  const deliverPolicy = config.deliverPolicy;
  if (deliverPolicy === undefined || deliverPolicy === 'all') consumerConfig.deliver_policy = 'all';
  else if (deliverPolicy === 'last') consumerConfig.deliver_policy = 'last';
  else if (deliverPolicy === 'new') consumerConfig.deliver_policy = 'new';
  else if (deliverPolicy.kind === 'by-start-sequence') {
    consumerConfig.deliver_policy = 'by_start_sequence';
    consumerConfig.opt_start_seq = deliverPolicy.startSeq;
  } else if (deliverPolicy.kind === 'by-start-time') {
    consumerConfig.deliver_policy = 'by_start_time';
    consumerConfig.opt_start_time = new Date(deliverPolicy.startTimeMs).toISOString();
  } else {
    const unknownPolicy: never = deliverPolicy;
    throw new Error(
      `JetStreamActor: consumer.deliverPolicy ${safeStringify(unknownPolicy)} is not a delivery `
        + "policy — the consumer is left unprovisioned rather than started at 'all'",
    );
  }

  try {
    await jsm.consumers.add(streamName, consumerConfig);
  } catch (e) {
    if (!isJetStreamApiCode(e, CONSUMER_ALREADY_EXISTS_CODE, /already exists|in use/i)) throw e;
    await jsm.consumers.update(streamName, config.durable, consumerConfig);
  }
}

/**
 * Does this rejection mean "the thing is already there"?
 *
 * v3 throws `JetStreamApiError` with the JetStream API code on `.code`, which
 * is the precise signal.  The message pattern stays as a fallback rather than
 * as the primary check: it is what an older driver, a proxy, or a wrapped
 * error reports, and the cost of keeping it is one regex on a path that has
 * already failed.
 */
function isJetStreamApiCode(cause: unknown, code: number, fallback: RegExp): boolean {
  if (typeof (cause as { code?: unknown })?.code === 'number') {
    return (cause as { code: number }).code === code;
  }
  return fallback.test(cause instanceof Error ? cause.message : String(cause));
}

function extractHeaders(headers: HeadersLike | undefined): Record<string, string> {
  if (!headers) return {};
  const out: Record<string, string> = {};
  for (const key of headers.keys()) out[key] = headers.get(key) ?? '';
  return out;
}

/* -------------------- nats peer-dep type stubs --------------------- */
/*
 * Hand-written on purpose — not a placeholder for the real nats.js types.
 * The `@nats-io/*` packages are declared only in
 * `tests/integration/brokers/package.json`, which
 * the root install deliberately does not materialise, so the build compile
 * cannot resolve it; and these types are exported through `src/io/index.ts`,
 * so importing the module here would emit that specifier into a published
 * `.d.ts` a consumer who took the "optional" peer at its word cannot resolve
 * either. Widen the stub instead. The drift a real import would have caught
 * is covered by the live broker under `tests/integration/brokers/nats/`, and
 * `tests/unit/ci/OptionalPeerDeclarations.test.ts` asserts the boundary. #676.
 */

/**
 * Minimal `NatsConnection` surface the actor depends on.  Exported so
 * test seams (subclasses of `JetStreamActor` overriding
 * `createNatsConnection`) can satisfy the same shape without pulling
 * the real transport peer-dep.
 *
 * The JetStream entry points are **not** here any more: nats.js v3 turned
 * `nc.jetstream()` and `nc.jetstreamManager()` into free functions that take
 * the connection, so a connection is once again just a connection.  They live
 * on {@link JetStreamModuleLike}.
 */
export interface NatsConnectionLike {
  drain(): Promise<void>;
  closed(): Promise<Error | undefined>;
}

export interface JetStreamClientLike {
  publish(
    subject: string,
    payload: Uint8Array,
    options?: {
      msgID?: string;
      expect?: { lastSequence?: number };
      headers?: Readonly<Record<string, string>>;
    },
  ): Promise<unknown>;
  /**
   * Consumer accessors.  The two are **not** interchangeable: v3 refuses
   * `get` on a consumer that has a `deliver_subject` and `getPushConsumer` on
   * one that has not, so the accessor the actor reaches for has to match the
   * consumer its own `upsertConsumer` wrote.
   */
  readonly consumers: {
    /** Pull consumer (#62) — batched, on-demand delivery through `fetch`. */
    get(stream: string, durable: string): Promise<PullConsumerLike>;
    /** Push consumer — continuous delivery, iterated through `consume`. */
    getPushConsumer(stream: string, durable: string): Promise<PushConsumerLike>;
  };
}

/**
 * A push consumer handle.  `consume()` opens the delivery stream; it replaces
 * v2's `JetStreamClient.subscribe`, which is gone.
 */
export interface PushConsumerLike {
  consume(): Promise<JetStreamMessageStreamLike>;
}

/**
 * An open delivery stream.  Async-iterable, and stopped rather than
 * destroyed — `stop()` ends the iteration and releases the consumer's
 * client-side resources.
 */
export interface JetStreamMessageStreamLike extends AsyncIterable<JetStreamMessageHandleLike> {
  stop(): void;
}

/**
 * Pull-consumer handle returned by `JetStreamClient.consumers.get`.
 * `fetch` returns an async iterable that yields up to `max_messages`
 * messages before resolving (the iterator completes after `expires`
 * ms even if the batch isn't full).  Per-message ack semantics are
 * identical to push-mode.
 */
export interface PullConsumerLike {
  fetch(options: { max_messages: number; expires: number }): Promise<AsyncIterable<JetStreamMessageHandleLike>>;
}

interface HeadersLike {
  keys(): Iterable<string>;
  get(key: string): string | null;
}

export type JetStreamMessageInfoLike = {
  readonly streamSequence: number;
  readonly deliverySequence: number;
  readonly deliveryCount: number;
  readonly timestampNanos?: number;
};

export interface JetStreamMessageHandleLike {
  readonly subject: string;
  readonly data: Uint8Array;
  readonly reply?: string;
  readonly headers?: HeadersLike;
  readonly info: JetStreamMessageInfoLike;
  ack(): void;
  nak(delayMs?: number): void;
  term(): void;
  working(): void;
}

type ConsumerAddConfig = {
  durable_name: string;
  deliver_subject?: string;
  ack_policy?: 'explicit' | 'none' | 'all';
  ack_wait?: number;
  filter_subject?: string;
  max_ack_pending?: number;
  max_deliver?: number;
  deliver_policy?: 'all' | 'last' | 'new' | 'by_start_sequence' | 'by_start_time';
  opt_start_seq?: number;
  opt_start_time?: string;
};

export type JetStreamManagerLike = {
  readonly streams: {
    add(config: {
      name: string;
      subjects: string[];
      retention?: string;
      storage?: string;
      max_msgs?: number;
      max_bytes?: number;
      max_age?: number;
    }): Promise<unknown>;
    update(
      name: string,
      config: {
        subjects: string[];
        retention?: string;
        storage?: string;
        max_msgs?: number;
        max_bytes?: number;
        max_age?: number;
      },
    ): Promise<unknown>;
  };
  readonly consumers: {
    add(stream: string, config: ConsumerAddConfig): Promise<unknown>;
    update(stream: string, durable: string, config: ConsumerAddConfig): Promise<unknown>;
  };
};

/**
 * The `@nats-io/transport-node` surface we use.  Exported as a test seam.
 */
export interface NatsModuleLike {
  connect(options: {
    servers: string[];
    token?: string;
    user?: string;
    pass?: string;
    name?: string;
    /**
     * Certificate material.  nats.js reads the option object's *presence* as
     * "negotiate TLS", so this stays `undefined` when nothing was configured
     * rather than being an empty object (#743).
     */
    tls?: BrokerDriverTlsOptions;
  }): Promise<NatsConnectionLike>;
}

/**
 * The `@nats-io/jetstream` surface we use.  Exported as a test seam.
 *
 * `jetstream` and `jetstreamManager` take the connection because v3 made them
 * free functions — the same objects v2 hung off the connection itself.
 */
export interface JetStreamModuleLike {
  jetstream(connection: NatsConnectionLike): JetStreamClientLike;
  jetstreamManager(connection: NatsConnectionLike): Promise<JetStreamManagerLike>;
}

const natsLazy: Lazy<Promise<NatsModuleLike>> = Lazy.of(() =>
  lazyImportModule<NatsModuleLike>('@nats-io/transport-node', { context: 'JetStreamActor' }),
);

const jetStreamLazy: Lazy<Promise<JetStreamModuleLike>> = Lazy.of(() =>
  lazyImportModule<JetStreamModuleLike>('@nats-io/jetstream', { context: 'JetStreamActor' }),
);
