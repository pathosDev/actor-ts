import { match } from 'ts-pattern';
import { Actor } from '../../Actor.js';
import type { ActorRef } from '../../ActorRef.js';
import { ConfigError } from '../../config/Config.js';
import type { Config } from '../../config/Config.js';
import { rejectRetiredLeaves } from '../../config/RetiredKeys.js';
import type { RetiredLeaves } from '../../config/RetiredKeys.js';
import { CoordinatedShutdownId, Phases } from '../../CoordinatedShutdown.js';
import {
  CircuitBreakerOpenError,
  CircuitBreakerTimeoutError,
  type CircuitBreaker,
  type CircuitState,
} from '../../pattern/CircuitBreaker.js';
import { CircuitBreakerExtensionId } from '../../pattern/CircuitBreakerExtension.js';
import { metricsOf } from '../../metrics/MetricsExtension.js';
import { DeadLetter, Terminated } from '../../SystemMessages.js';
import { BidirectionalMultiMap } from '../../util/BidirectionalMultiMap.js';
import type { OptionsBuilder } from '../../util/OptionsBuilder.js';
import type { OptionsValidator } from '../../util/OptionsValidator.js';
import {
  BrokerAcknowledgmentFailed,
  BrokerBufferOverflow,
  BrokerCircuitBreakerStateChanged,
  BrokerConnected,
  BrokerDisconnected,
  BrokerNotConnected,
  BrokerReconnectAttempt,
  BrokerReconnectFailed,
} from './BrokerEvents.js';
import {
  brokerCommonKeysUnder,
  BrokerOptionsError,
  DEFAULT_OUTBOUND_BUFFER,
  DEFAULT_RECONNECT,
  readBrokerCommonOptionsFromConfig,
  rejectRetiredBrokerCommonLeaves,
  type BrokerCommonOptionsType,
} from './BrokerOptions.js';
import type { BrokerPoisonMessagePolicy } from './BrokerPoisonMessages.js';
import { mergeOptions } from '../../util/OptionsMerge.js';
import { redactErrorCredentials, redactedUrlLabel } from '../../util/RedactUrlCredentials.js';

/**
 * Connection-lifecycle state machine.  Transitions are linear:
 *   disconnected → connecting → connected → disconnecting → disconnected
 *
 * Reconnect after failure goes `connected → disconnected → connecting → …`
 * with backoff between attempts.  Aktor-Stop terminates from any state
 * via `disconnecting → disconnected`.
 */
export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'disconnecting';

/**
 * Outbound envelope queued by the base class.  Subclass `dispatchOutgoing`
 * receives one of these when the connection is up.  The `payload` is
 * intentionally `unknown` — broker-specific outbound types are layered
 * on top by the subclass (e.g. MQTT publishes carry topic+QoS+retain).
 */
export type OutboundEnvelope<P = unknown> = {
  readonly payload: P;
  /** Wall-clock when the message was enqueued.  Useful for TTL evictions. */
  readonly enqueuedAt: number;
};

/**
 * Base class for actors that bridge external messaging systems
 * (MQTT, WebSocket, Kafka, …) into the actor system.  Subclasses
 * implement three protocol hooks (`connectImplementation`, `disconnectImplementation`,
 * `dispatchOutgoing`) plus `onCommand`; the base class owns the lifecycle,
 * reconnect-backoff, outbound buffer, subscriber fan-out, and lifecycle-event
 * publishing.
 *
 * **`onReceive` is sealed here** — a subclass implements {@link onCommand}
 * instead, and gets `Terminated` interception for free.  See {@link onReceive}
 * for what that buys and why the rename was worth a breaking change.
 *
 * **Options precedence (highest first):**
 *   1. Constructor argument (per-instance overrides).
 *   2. HOCON config under `configKey()` (system-wide defaults).
 *   3. Built-in defaults from `builtInDefaultOptions()`.
 *
 * Subclasses pass their constructor options via `super(options)` and
 * implement `configKey()`, `builtInDefaultOptions()`, `readOptionsFromConfig()`,
 * and `requiredOptions()` so the base class can resolve and validate
 * the effective options before `connectImplementation()` runs.
 *
 * **Desired subscriptions.**  A protocol whose consumers are named at
 * runtime (`{ kind: 'subscribe', … }`) records them with
 * {@link rememberSubscription} and re-establishes them from
 * {@link applyDesiredSubscriptions} inside its `connectImplementation`.
 * The desired set is connection-independent, which is what makes a
 * runtime subscription survive a reconnect and a subscribe issued
 * during an outage land on the next connect.  `Subscription` is the
 * subclass's per-key restore payload (defaults to `never` for
 * protocols that have no such concept).
 */
export abstract class BrokerActor<
  S extends BrokerCommonOptionsType,
  Command = unknown,
  P = unknown,
  Subscription = never,
> extends Actor<Command> {
  /** Constructor options — partial; merged with HOCON + defaults in preStart. */
  private readonly _ctorOptions: Partial<S>;
  /** Final, fully resolved options.  `null` until preStart() ran. */
  private _options: S | null = null;

  private _state: ConnectionState = 'disconnected';
  private _outboundBuffer: OutboundEnvelope<P>[] = [];
  /**
   * Dispatches that have started and not yet settled, in the order they
   * started (#987).  Several may be in flight at once — a broker that confirms
   * each message would otherwise publish one per round trip — so when one
   * fails, every unconfirmed one goes back to the buffer, oldest first.
   * Re-parking only the one that failed put it ahead of an older message
   * still in flight, and lost that one if its own call never settled.
   */
  private readonly _inFlight: InFlightDispatch<P>[] = [];
  /** True while {@link _drainBuffer} runs, so a publish arriving then queues behind it (#987). */
  private _draining = false;

  /**
   * Which subscribers each topic has, and which topics each subscriber holds
   * — one object owning both directions (#1037).  The reverse direction is
   * what {@link pruneTerminatedSubscriber} needs: `Terminated` carries only a
   * ref, and finding its topics by scanning every one would be O(topics).
   *
   * Keyed by **path string**, not by ref identity.  The reverse leg used to be
   * a `WeakMap` keyed on the ref object, which could not have worked on the
   * death-watch path it was written for: `Terminated` carries the cell's own
   * `self` ref, which need not be the object that subscribed.  Nor was it
   * weak in any useful sense — its keys were the same refs `_subscribers`
   * held strongly, so nothing was ever collectable while it mattered.
   *
   * A path is shared by every incarnation spawned under one name, so the two
   * entry points that can see a successor — {@link subscribeRef} and
   * {@link pruneTerminatedSubscriber} — compare the uid of the ref they hold
   * (#1238).
   */
  private readonly _subscriptions = new BidirectionalMultiMap<string, string>(); // topic ↔ subscriber path
  /** The ref behind each subscriber path — the fan-out target and the unwatch handle. */
  private readonly _subscriberRefs = new Map<string, ActorRef<unknown>>();

  /**
   * Subscriptions the actor *wants*, keyed by protocol identifier
   * (subject / topic / stream).  Independent of any one connection —
   * see {@link rememberSubscription}.
   */
  private readonly _desiredSubscriptions = new Map<string, Subscription>();
  /**
   * Whether {@link initialSubscriptions} has been folded in.  Seeding is
   * once-only: a runtime `unsubscribe` of a configured subscription must
   * not be resurrected by the next reconnect.
   */
  private _subscriptionsSeeded = false;
  /**
   * Whether {@link applyDesiredSubscriptions} has run for the *current*
   * connection — i.e. whether the subclass has something to apply a new
   * subscription to.  Reset on teardown.
   */
  private _subscriptionsApplied = false;

  /**
   * True between entering `connectImplementation` and completing
   * `disconnectImplementation`.  Tracked separately from `_state`
   * because a dropped connection leaves transport state behind while
   * the state machine already reads `disconnected`.
   */
  private _transportOpened = false;
  /** Name of this actor's `service-stop` task; `null` when none is registered. */
  private _shutdownTaskName: string | null = null;

  /**
   * Whether this instance has lost the right to hold a connection — set by
   * whichever comes first of `postStop` and the CoordinatedShutdown
   * `service-stop` task (#1223).  Never cleared: after either, the actor is on
   * its way out and no path may connect it again.
   *
   * A reconnect attempt runs on the *system* scheduler, detached from the
   * mailbox (see {@link _scheduleReconnect}), so it can resume from its own
   * `await` after the actor has terminated.  `postStop`'s cancel cannot stop
   * one that has already begun: `Scheduler` settles a one-shot handle
   * *before* invoking it, so `cancel()` is a no-op by then.  Without this
   * flag the resumed attempt adopted the connection it had just opened —
   * `_state = 'connected'` and a live driver handle on an actor whose
   * `postStop` had returned — or, on the failure path, re-armed the backoff
   * timer and kept reconnecting forever, since `maxAttempts` defaults to
   * `Number.POSITIVE_INFINITY` (#708).
   */
  private _stopped = false;

  /** Reconnect bookkeeping for the current cycle (since the last successful connect). */
  private _reconnectAttempt = 0;

  /**
   * Read-idle bookkeeping for the current connection (#753).
   *
   * `_idleTimeoutMs` is `0` whenever no deadline is armed, which makes it the
   * single flag the timer callback checks — a stale wake-up that outran its
   * cancel cannot then take a live connection down.  `_lastInboundAt` is
   * refreshed by {@link noteInboundActivity} and read only when the timer
   * fires; see there for why the hot path writes a timestamp instead of
   * re-arming.
   */
  private _idleTimeoutCancel: (() => void) | null = null;
  private _idleTimeoutMs = 0;
  private _lastInboundAt = 0;

  /**
   * The breaker {@link BrokerCommonOptionsType.circuitBreaker} names, resolved
   * through `CircuitBreakerExtension` in `preStart`; `null` when it names none,
   * which costs a connect attempt one comparison.
   *
   * Not this actor's: the extension owns the instance, every actor naming the
   * same id holds the same one, and it outlives them all — which is what lets
   * one verdict hold a whole fleet off a dead broker, and why the listener
   * below has to be detached rather than dropped with the actor (#1478).
   */
  private _circuitBreaker: CircuitBreaker | null = null;
  /** Detaches this actor's state listener from {@link _circuitBreaker}. */
  private _circuitBreakerUnsubscribe: (() => void) | null = null;

  protected constructor(options: OptionsBuilder<S> | Partial<S> = {}) {
    super();
    // A builder instance carries its set fields as own enumerable props, so
    // spreading normalizes builder OR plain object to a `Partial<S>` snapshot.
    this._ctorOptions = { ...(options as Partial<S>) };
  }

  /* ------------------------------- Options ------------------------------- */

  /** Final resolved options — only valid after `preStart`. */
  protected get options(): S {
    if (!this._options) {
      throw new Error(`BrokerActor.options accessed before preStart`);
    }
    return this._options;
  }

  /** Subclass: HOCON config path, e.g. `'actor-ts.io.broker.mqtt'`. */
  protected abstract configKey(): string;

  /** Subclass: defaults for everything not provided elsewhere. */
  protected abstract builtInDefaultOptions(): Partial<S>;

  /**
   * Subclass: read this broker's own leaves into a partial options object.
   *
   * `config` is the **system** config, and the leaves are read at their full
   * dotted paths under {@link configKey} — `${configKey()}.endpoint`, or a
   * `ConfigKeys` constant holding that path — the way every other reader in
   * the framework addresses its keys.  Called only when the block exists.
   *
   * The view refuses any path outside `configKey()` with a `ConfigError`
   * naming it.  That is what makes an override written for the old contract,
   * which was handed the block itself and read relative names (`'endpoint'`),
   * fail at start instead of finding nothing and starting on the built-in
   * defaults with the operator's settings ignored.
   */
  protected abstract readOptionsFromConfig(config: Config): Partial<S>;

  /**
   * Subclass: the spellings this broker's own leaves had before a rename, each
   * mapped to the leaf that replaced it — paths relative to {@link configKey},
   * dotted for a leaf inside a group.  Checked before anything is read, beside
   * the tables of the leaves every broker shares, so a retired spelling fails
   * `preStart` with a `ConfigError` naming both paths rather than being
   * ignored.  See `rejectRetiredLeaves` in `config/RetiredKeys.ts`.  Default:
   * none.
   */
  protected retiredLeaves(): RetiredLeaves {
    return {};
  }

  /**
   * Subclass: the option fields that are **groups** of leaves and are layered
   * leaf by leaf across the three sources instead of replaced whole.
   * Default: none.
   *
   * `mergeOptions` is a shallow spread — the right rule for the framework at
   * large, where a nested field is usually one value (a TLS bundle, a
   * credentials pair, a reconnect policy `false` can stand in for) — so a group
   * set in code replaced the configured one outright.  For a group whose leaves
   * are independent settings that loses the operator's file without a word:
   * `withConsumer({ groupId: 'orders' })` erased a HOCON
   * `consumer.commit-mode = manual` beneath it (#975).  Naming the field here
   * merges it per leaf, under the same precedence and with the same rule that
   * an `undefined` leaf means "not set".  Kept per broker rather than changing
   * `mergeOptions` for every subsystem that relies on its shallowness.
   */
  protected leafMergedOptionGroups(): ReadonlyArray<keyof S> {
    return [];
  }

  /**
   * Report a broker that refused an acknowledgment: a warn line naming the
   * source, and a {@link BrokerAcknowledgmentFailed} event so it can be
   * counted (#976).  The delivery stays unacknowledged, so it is coming back.
   */
  protected reportAcknowledgmentFailure(source: string, cause: Error): void {
    this.log.warn(
      `${this.constructor.name}: acknowledging a delivery from '${source}' failed — `
        + `the broker will redeliver it: ${redactErrorCredentials(cause).message}`,
    );
    this.system.eventStream.publish(
      new BrokerAcknowledgmentFailed(
        this.self.path.toString(),
        this.redactedEndpointLabel(),
        source,
        redactErrorCredentials(cause),
      ),
    );
  }

  /**
   * The poison-message policy gave up on `delivery` (#991): say so, count it,
   * and — for `'dead-letter'` — publish it to `system.deadLetters`.  The
   * subclass has already settled it with the broker, which is the part that
   * stops the redelivery; this is the part an operator sees.
   *
   * `broker` is a closed word per subclass rather than the class name, so the
   * metric's series stay four however the actors are subclassed.
   */
  protected giveUpOnPoisonMessage(
    broker: 'kafka' | 'amqp' | 'jetstream' | 'redis-streams',
    delivery: unknown,
    description: string,
    attempt: number,
    policy: BrokerPoisonMessagePolicy,
  ): void {
    const action = policy.action;
    this.log.warn(
      `${this.constructor.name}: ${description} failed delivery attempt ${attempt} of ${policy.maxAttempts} — `
        + (action === 'dead-letter'
          ? 'settled so the broker stops redelivering it, and sent to dead letters'
          : 'settled so the broker stops redelivering it, and dropped'),
    );
    metricsOf(this.system)
      .counter(
        'broker_messages_dead_lettered_total',
        { broker, action },
        { help: "Deliveries a broker actor's poison-message policy gave up on after maxAttempts failures." },
      )
      .inc();
    if (action === 'dead-letter') {
      this.system.deadLetters.tell(new DeadLetter(delivery, null, this.self));
    }
  }

  /** Subclass: list of fields that MUST be present in the resolved options. */
  protected abstract requiredOptions(): ReadonlyArray<keyof S>;

  /**
   * Subclass: validator for the resolved settings, run once at `preStart`
   * (after the required-field check).  Default: no value validation.  Return
   * a `new XOptionsValidator()` to enforce field/cross-field rules on the
   * merged settings, regardless of whether they came from the builder, a
   * plain object, or HOCON.
   */
  protected optionsValidator(): OptionsValidator<S> | undefined {
    return undefined;
  }

  /**
   * Subclass: human-readable label for the connection, used in lifecycle
   * events and log lines.
   *
   * **Return the connection string as configured — do not redact it here.**
   * Every use of it inside `BrokerActor` goes through
   * {@link redactedEndpointLabel}, so a subclass that redacted as well would
   * only make the label harder to read, and a subclass that forgot would be
   * the leak.  Which is also why the redaction lives here and not in the
   * fifteen implementations: an out-of-tree subclass following this recipe is
   * covered without knowing the rule exists (#741).
   */
  protected abstract endpointLabel(): string;

  /**
   * {@link endpointLabel} with the secret parts removed — what actually
   * reaches an event, a log line or an error message.
   *
   * A broker connection string is the one configuration value that routinely
   * carries a credential inline; `AmqpOptionsType.url` documents its own shape
   * as `amqp://user:pass@host:5672/vhost`, and the primary AMQP doc example is
   * a URL with a password in it.  The audience for this label is wider than a
   * log file: `BrokerConnected`, `BrokerDisconnected`, `BrokerReconnectFailed`
   * and `BrokerReconnectAttempt` all carry it on the system-wide
   * `EventStream`, which has no authorization concept — so any actor in the
   * system can read it — and a reconnect loop republishes it every backoff
   * tick for as long as an outage lasts (#741).
   *
   * `redactedUrlLabel` is the helper #590 added and #592 already uses, and it
   * is the right shape for the *composite* labels here too — measured rather
   * than assumed.  A comma-joined server list (`nats://…,nats://…`) or an
   * `imap://… + smtp://…` pair never reaches the URL parser: the helper
   * parses only a value that is unambiguously one URL, and splits anything
   * else at its commas and masks each entry by scan, a scheme-less
   * `user:password@host` included (#1458).  A label that never carried a
   * credential (`tcp://host:port`, `<unknown>`) comes back unchanged only
   * when it holds no `?`, `#` or `@`: nothing behind the first `?` or `#` is
   * kept, and an `@` past a host cannot be told from a password holding a
   * `/`, so `amqp://rabbit:5671/orders@eu` comes back as `amqp://***`.  A URL
   * with a web scheme (`http`, `https`, `ws`, `wss`) comes back as its parse
   * normalises it — `ws://Broker.Example:80/feed` as
   * `ws://broker.example/feed`.
   */
  protected redactedEndpointLabel(): string {
    return redactedUrlLabel(this.endpointLabel());
  }

  /* ----------------------------- Protocol hooks --------------------------- */

  /**
   * Open the underlying connection.  Throw on failure to trigger
   * reconnect; throwing during steady-state operation is also fine
   * (the base class will start a reconnect cycle).
   */
  protected abstract connectImplementation(): Promise<void>;

  /**
   * Close it and drop every handle the connection owned.  Best-effort —
   * exceptions are logged and swallowed.
   *
   * Called on stop **and before every re-connect attempt**, so it must
   * be idempotent and must survive being called on an already-dead
   * connection.  Do *not* discard desired subscriptions here (only the
   * live handles): the base class restores them on the next connect.
   */
  protected abstract disconnectImplementation(): Promise<void>;

  /**
   * Send a single outbound envelope.  Only invoked when state is
   * `connected`.  Throwing here is treated as a connection failure
   * and triggers a reconnect cycle.
   */
  protected abstract dispatchOutgoing(envelope: OutboundEnvelope<P>): Promise<void>;

  /* --------------------------- Sealed dispatch ---------------------------- */

  /**
   * @internal Sealed — implement {@link onCommand} instead.
   *
   * {@link subscribeRef} death-watches its subscribers, and `ActorCell` delivers
   * the resulting `Terminated` straight into `onReceive`.  For as long as that
   * method belonged to the subclass, the signal landed in a dispatch table
   * written for commands: the documented `match(…).exhaustive()` recipe threw
   * `NonExhaustiveError`, the default supervisor restarted the actor,
   * `preRestart` → `postStop` tore the transport down, and eleven subscriber
   * deaths inside a minute stopped the bridge for good.  A subclass using
   * `.otherwise()` survived and leaked instead — the dead ref stayed in every
   * topic it held and was told on each fan-out, one dead letter per inbound
   * message (#709).
   *
   * Sealing makes the correct handling unconditional instead of something every
   * subclass, in this repository and outside it, has to remember.  It does not
   * take the dispatch table away: the table moves to {@link onCommand} unchanged
   * and gets *narrower*, because `Terminated` is no longer something a command
   * union has to admit.
   *
   * An `if` rather than a `match`: `Command` is an open type parameter, and
   * ts-pattern cannot build a `Pattern<>` for a union that still contains one.
   */
  override onReceive(message: Command | Terminated): void | Promise<void> {
    return this.onCommand(message as Command);
  }

  /**
   * Prune first, then pass the signal on.  A subclass that watches refs of its
   * own — `MqttActor` watches per-pattern delivery targets — still has to see
   * the death, and pruning first means {@link onWatchedTerminated} observes a
   * registry that has already forgotten the dead subscriber rather than one
   * mid-update.  The cell calls this hook directly since #662, so a subclass
   * overrides {@link onWatchedTerminated} rather than this, which would skip
   * the prune.
   */
  override onTerminated(signal: Terminated): void | Promise<void> {
    this.pruneTerminatedSubscriber(signal.actor);
    return this.onWatchedTerminated(signal);
  }

  /**
   * Subclass: handle one command from the mailbox.  This is the hook `onReceive`
   * used to be; the base class owns `onReceive` now (see there for why).
   *
   * `Terminated` never reaches it, so a `match(command).…exhaustive()` over the
   * subclass's own command union is exactly right — which is what makes the
   * seal worth its breaking rename.
   */
  protected abstract onCommand(command: Command): void | Promise<void>;

  /**
   * A watched actor stopped.  Everything {@link subscribeRef} registered for it
   * is already gone by the time this runs, so override it only for watches the
   * subclass installed itself.  Default: no-op — a broker watches its
   * subscribers itself, so their deaths are expected and never a death pact.
   */
  protected onWatchedTerminated(_signal: Terminated): void | Promise<void> {
    /* subclasses with their own `context.watch` calls override this */
  }

  /* ------------------------------ Liveness -------------------------------- */

  /**
   * How long the connection may stay **silent inbound** before it is declared
   * lost.  `undefined` / `0` — the default — arms nothing.
   *
   * A subclass overrides this to surface its own `idleTimeoutMs` option.  It
   * exists as a hook rather than a common option because the deadline is only
   * honest for a transport that also calls {@link noteInboundActivity}: an
   * option every broker advertised but only three reset would be a knob that
   * silently severs healthy connections on the other eleven (#753).
   */
  protected idleTimeoutMs(): number | undefined {
    return undefined;
  }

  /**
   * How long one `connectImplementation` may take before the attempt is
   * aborted.  `undefined` / `0` — the default — arms nothing.
   *
   * Overriding this without also overriding {@link abortConnectAttempt} buys
   * nothing, which is why the default of that hook warns rather than doing
   * nothing quietly.
   */
  protected connectTimeoutMs(): number | undefined {
    return undefined;
  }

  /**
   * Abort an in-flight `connectImplementation` so its own promise rejects.
   *
   * Called from two places: the connect-deadline timer, for a subclass that
   * returned a deadline from {@link connectTimeoutMs}, and the circuit
   * breaker, when its `call-timeout` gives up on an attempt — the `cause` is a
   * `CircuitBreakerTimeoutError` then — for any subclass that names a breaker.
   * Rejecting the original promise — rather than racing it and walking away —
   * is what keeps the handles accounted for: a `Promise.race` the deadline wins
   * leaves the subclass's connect still running, free to assign `this.socket`
   * on top of whatever the reconnect cycle has opened since.  Here the failure
   * travels the path a refused connect already takes, and the subclass drops
   * its own half-open handle on the way out.
   *
   * Of the built-in brokers, `WebsocketClientActor`, `SseActor` and
   * `TcpSocketActor` implement it.  Every other one keeps this default, so on
   * those a breaker's `call-timeout` counts the attempt as a failure and can
   * open the breaker, but the connect runs until it settles on its own and the
   * cycle waits for it.  The default says so, naming what elapsed — a broker
   * with no connect deadline must not be told one passed.
   */
  protected abortConnectAttempt(cause: Error): void {
    const elapsed =
      cause instanceof CircuitBreakerTimeoutError ? "the circuit breaker's call-timeout elapsed" : 'connect deadline elapsed';
    this.log.warn(
      `${this.constructor.name}: ${elapsed}, but this actor cannot abort an in-flight connect — `
        + `the attempt to ${this.redactedEndpointLabel()} keeps running`,
    );
  }

  /**
   * Record that something arrived from the peer, refreshing the read-idle
   * deadline.  A subclass calls this from every inbound path — a TCP chunk, an
   * SSE read, a WebSocket frame — including the ones it goes on to reject:
   * an oversize frame is still proof the peer is alive.
   *
   * Deliberately a field read and a field write, with no timer work: this runs
   * once per inbound chunk, and re-arming a scheduler handle per chunk would
   * put a cancel + allocation on the hottest path the transport has.  The
   * deadline timer reads the timestamp when it fires and re-arms for the
   * remainder if the connection turned out to be busy — so a live connection
   * costs one wake-up per `idleTimeoutMs`, no matter its throughput.  With no
   * deadline armed — the default, and every broker that has no such option —
   * it costs one comparison and not even the clock read.
   */
  protected noteInboundActivity(): void {
    if (this._idleTimeoutMs === 0) return;
    this._lastInboundAt = Date.now();
  }

  /**
   * The read-idle deadline elapsed.  Default: report it as an ordinary lost
   * connection, which is what starts the reconnect cycle.
   *
   * A subclass overrides this when its transport is still *holding* something
   * — and after an idle timeout it always is.  This is the one loss the base
   * class detects rather than the transport: nothing has closed the socket,
   * so `handleConnectionLost` alone would flip the state machine and leave a
   * live handle with live listeners attached for the whole backoff window, or
   * for good under `reconnect: false`.  Each override routes into the
   * teardown its transport already has for a connection it must abandon
   * mid-flight.
   */
  protected handleIdleTimeout(cause: Error): void {
    this.handleConnectionLost(cause);
  }

  /* ------------------------- Desired subscriptions ------------------------ */

  /**
   * Subscriptions declared in the options, folded into the desired set
   * once, before the first connect.  Default: none.
   */
  protected initialSubscriptions(): Iterable<readonly [string, Subscription]> {
    return [];
  }

  /**
   * Establish one subscription on the live connection.  Invoked for
   * every desired entry on each (re)connect, and immediately when
   * {@link rememberSubscription} is called while connected.  Must be
   * safe to call for a key that is already live (treat as a no-op or
   * re-issue it).  Throwing is logged as a warning and does not fail
   * the connection.  Default: no-op.
   */
  protected applySubscription(_key: string, _subscription: Subscription): void | Promise<void> {
    /* protocols without runtime subscriptions don't implement this */
  }

  /**
   * Tear one subscription down on the live connection.  Invoked by
   * {@link forgetSubscription} while connected, and before re-applying a
   * key whose payload changed.  Default: no-op — several protocols can
   * only drop a subscription by dropping the whole consumer.
   */
  protected revokeSubscription(_key: string): void | Promise<void> {
    /* see applySubscription */
  }

  /**
   * Record `key` as a desired subscription and — when connected —
   * establish it right away.  Safe to call while disconnected: the entry
   * is applied on the next connect rather than dropped, so a `subscribe`
   * that arrives during an outage is not lost.
   *
   * Re-remembering a live key revokes it first, so the new payload
   * (e.g. a different target actor) actually takes effect.
   */
  protected async rememberSubscription(key: string, subscription: Subscription): Promise<void> {
    const wasDesired = this._desiredSubscriptions.has(key);
    this._desiredSubscriptions.set(key, subscription);
    if (!this._canApplySubscriptionNow()) return;
    if (wasDesired) await this._revokeSubscriptionSafely(key);
    await this._applySubscriptionSafely(key, subscription);
  }

  /** Drop `key` from the desired set and, when connected, from the connection. */
  protected async forgetSubscription(key: string): Promise<void> {
    if (!this._desiredSubscriptions.delete(key)) return;
    if (this._canApplySubscriptionNow()) await this._revokeSubscriptionSafely(key);
  }

  /**
   * Whether the subclass currently has a connection to act on.
   *
   * `connected` is the obvious case.  The `_subscriptionsApplied` half
   * covers the sliver of `connecting` *after* the replay pass ran — the
   * reconnect cycle runs on the scheduler, detached from the mailbox, so
   * a `subscribe` can be processed between `applyDesiredSubscriptions()`
   * returning and `_state` flipping to `connected`.  Without this the
   * entry would sit in the desired set until the *next* reconnect, which
   * is precisely the silent-loss class of bug this mechanism exists to
   * kill.  Before the replay pass it stays false: the subclass may not
   * have a connection yet, and the pass will pick the entry up anyway
   * (a `Map` iteration sees entries added while it runs).
   */
  private _canApplySubscriptionNow(): boolean {
    return this._state === 'connected' || (this._state === 'connecting' && this._subscriptionsApplied);
  }

  /**
   * (Re)establish every desired subscription on the current connection.
   *
   * Subclasses call this from `connectImplementation` rather than having
   * the base class drive it after the fact, because the correct point in
   * the handshake is protocol-specific — kafkajs, for one, wants every
   * `subscribe` in before `consumer.run`.
   */
  protected async applyDesiredSubscriptions(): Promise<void> {
    if (!this._subscriptionsSeeded) {
      this._subscriptionsSeeded = true;
      for (const [key, subscription] of this.initialSubscriptions()) {
        if (!this._desiredSubscriptions.has(key)) this._desiredSubscriptions.set(key, subscription);
      }
    }
    for (const [key, subscription] of this._desiredSubscriptions) {
      await this._applySubscriptionSafely(key, subscription);
    }
    this._subscriptionsApplied = true;
  }

  /** Number of desired subscriptions — exposed for tests / health probes. */
  protected get desiredSubscriptionCount(): number {
    return this._desiredSubscriptions.size;
  }

  /**
   * One failed subscription must not take the connection down with it —
   * the rest of the desired set is still worth having, and a reconnect
   * would not fix a subject the broker rejects.  But it must not be
   * silent either: a connected-yet-deaf actor is the failure mode this
   * whole mechanism exists to prevent, so it is a warning, not a debug.
   */
  private async _applySubscriptionSafely(key: string, subscription: Subscription): Promise<void> {
    try {
      await this.applySubscription(key, subscription);
    } catch (e) {
      this.log.warn(`${this.constructor.name}: could not establish subscription '${key}': ${(e as Error).message}`);
    }
  }

  private async _revokeSubscriptionSafely(key: string): Promise<void> {
    try {
      await this.revokeSubscription(key);
    } catch (e) {
      this.log.warn(`${this.constructor.name}: could not revoke subscription '${key}': ${(e as Error).message}`);
    }
  }

  /* ------------------------------- Subscribers ---------------------------- */

  /**
   * Subscribe `ref` to `topic`, and start watching it if this is its first
   * subscription.
   *
   * **Removal on death is automatic and needs nothing from the subclass.**  The
   * base class owns `onReceive` and routes `Terminated` into
   * {@link pruneTerminatedSubscriber} itself (#709), so a stopped subscriber
   * leaves every topic it held before the next fan-out reaches it.  It used to
   * be the subclass's job, and the doc claimed otherwise while `onReceive` was
   * abstract — the dead ref stayed registered and was told on each fan-out,
   * into dead letters (#1111).
   *
   * **Local refs only.**  `context.watch` installs a watcher for a
   * `LocalActorRef` and is otherwise a silent no-op, so a remote subscriber
   * never produces a `Terminated` and stays registered until `postStop`
   * (#918) — no `Terminated`-based cleanup, here or in a subclass, can reach
   * that case.
   */
  protected subscribeRef(topic: string, ref: ActorRef<unknown>): void {
    const path = ref.path.toString();
    const known = this._subscriberRefs.get(path);
    if (known !== undefined && !isSameIncarnation(known, ref)) {
      // A successor at the predecessor's address, ahead of the predecessor's
      // `Terminated` — a priority mailbox can order them that way (#1238).
      // The dead incarnation's topics are not the successor's: drop them, and
      // let the late signal find nothing it may remove.
      this._subscriptions.deleteRight(path);
      this._subscriberRefs.delete(path);
      this.context.unwatch(known);
    }
    if (!this._subscriptions.hasRight(path)) {
      this._subscriberRefs.set(path, ref);
      // First subscription for this ref → start watching.
      this.context.watch(ref);
    }
    this._subscriptions.add(topic, path);
  }

  /**
   * Remove `ref` from `topic`.  No-op if not subscribed.
   *
   * Matches on the ref's **path**, so a caller holding a different ref object
   * for the same actor still unsubscribes — identity matching quietly did
   * nothing there.
   */
  protected unsubscribeRef(topic: string, ref: ActorRef<unknown>): void {
    const path = ref.path.toString();
    if (!this._subscriptions.delete(topic, path)) return;
    if (this._subscriptions.hasRight(path)) return;
    // Last subscription gone → drop the watch.
    this._subscriberRefs.delete(path);
    this.context.unwatch(ref);
  }

  /**
   * Drop a stopped subscriber from every topic it held.  The sealed
   * {@link onReceive} calls this for every `Terminated`; it stays `protected`
   * so a subclass that stops a subscriber deliberately — rather than waiting
   * for the watch — can drop it on the spot.  Returns whether anything was
   * removed, so a caller can tell a subscriber's death from any other watched
   * actor's.
   *
   * Deliberately does **not** `unwatch`: the cell already dropped the watch
   * when it delivered `Terminated`, so asking again would only be a second
   * lookup.  `MqttActor.removeTerminatedTarget` makes the same call for the
   * same reason.
   */
  protected pruneTerminatedSubscriber(ref: ActorRef<unknown>): boolean {
    const path = ref.path.toString();
    const known = this._subscriberRefs.get(path);
    // A `Terminated` for an incarnation the registry no longer holds — its
    // successor already subscribed at the same address (#1238).
    if (known !== undefined && !isSameIncarnation(known, ref)) return false;
    if (!this._subscriptions.deleteRight(path)) return false;
    this._subscriberRefs.delete(path);
    return true;
  }

  /** Fan-out a received message to every subscriber of `topic`. */
  protected fanOutToTopic(topic: string, message: unknown): void {
    for (const path of this._subscriptions.get(topic)) {
      this._subscriberRefs.get(path)?.tell(message as never);
    }
  }

  /** Number of distinct topic subscriptions — useful for tests / metrics. */
  protected subscriberCountForTopic(topic: string): number {
    return this._subscriptions.get(topic).size;
  }

  /* ------------------------------- Outbound ------------------------------- */

  /**
   * Enqueue an outbound message.  When connected, it is dispatched
   * immediately (in the order they were enqueued); when disconnected
   * or connecting, it is buffered.  Returns true if buffered or sent,
   * false if the message was dropped (overflow / not-connected with
   * `outboundBuffer: 0`).
   */
  protected enqueueOutbound(payload: P): boolean {
    const env: OutboundEnvelope<P> = { payload, enqueuedAt: Date.now() };

    // Dispatch on connection state with compile-time exhaustiveness:
    // adding a new state to `ConnectionState` forces every site that
    // matches on it (including this one) to handle the new variant.
    return match(this._state)
      .with('connected', () => this.dispatchWhenConnected(env))
      .with('connecting', 'disconnected', 'disconnecting', () => this.bufferWhileOffline(env))
      .exhaustive();
  }

  /**
   * Connected path: dispatch the envelope now, or — while a drain is running
   * or anything is still buffered — append at the tail, so it starts after
   * everything ahead of it.
   *
   * The test is the drain flag, not the buffer's length (#987).  The drain
   * takes each envelope off the buffer before awaiting it, so while it waits
   * on the last one the buffer is empty, and a publish arriving then used to
   * start at once, beside that last one, and could reach the wire first.
   */
  private dispatchWhenConnected(env: OutboundEnvelope<P>): boolean {
    if (this._draining || this._outboundBuffer.length > 0) {
      this._outboundBuffer.push(env);
      return true;
    }
    void this._dispatchTracked(env);
    return true;
  }

  /**
   * Not-connected path (connecting / disconnected / disconnecting): buffer
   * the envelope, evicting the oldest on overflow (FIFO), or drop it when
   * buffering is disabled (`outboundBuffer: 0`).
   */
  private bufferWhileOffline(env: OutboundEnvelope<P>): boolean {
    const limit = this.options.outboundBuffer ?? DEFAULT_OUTBOUND_BUFFER;
    if (limit === 0) {
      this.system.eventStream.publish(new BrokerNotConnected(this.self.path.toString()));
      return false;
    }
    if (this._outboundBuffer.length >= limit) {
      this._outboundBuffer.shift(); // drop oldest (FIFO eviction)
      this.system.eventStream.publish(new BrokerBufferOverflow(this.self.path.toString(), limit));
    }
    this._outboundBuffer.push(env);
    return true;
  }

  /** Current connection state — exposed for tests / health probes. */
  protected get connectionState(): ConnectionState {
    return this._state;
  }

  /** Buffer size — exposed for tests. */
  protected get outboundBufferSize(): number {
    return this._outboundBuffer.length;
  }

  /* ------------------------------- Lifecycle ------------------------------ */

  override async preStart(): Promise<void> {
    this._options = this._resolveOptions();
    await this._validateRequired();
    // Value validation runs after the required-field check so a missing
    // field still surfaces as BrokerSettingsError, not a rule failure.
    this.optionsValidator()?.validate(this._options!);
    this._resolveCircuitBreaker();
    this._registerShutdownTask();
    await this._beginConnect();
  }

  override async postStop(): Promise<void> {
    // First statement, before anything that awaits: a detached reconnect
    // attempt reads this to decide whether it may still open — or keep — a
    // connection, and the window this closes is exactly the one an `await`
    // here would widen (#708).
    this._stopped = true;
    // The breaker outlives the actor, so its listener is detached rather than
    // left to publish transitions under the path of an actor that is gone.
    this._circuitBreakerUnsubscribe?.();
    this._circuitBreakerUnsubscribe = null;
    if (this._shutdownTaskName !== null) {
      this.system.extension(CoordinatedShutdownId).removeTask(Phases.ServiceStop, this._shutdownTaskName);
      this._shutdownTaskName = null;
    }
    this._scheduledReconnectCancel?.();
    this._scheduledReconnectCancel = null;
    // No `_clearIdleTimeout()` here: a deadline is only ever armed on a
    // connection, so `_transportOpened` is true whenever one exists and the
    // `_closeTransport` below always reaches the disarm.  A third clear would
    // be unreachable, which is worse than absent — nothing could ever fail if
    // it stopped working.
    // Gate on transport state, not on `_state`: after a dropped
    // connection the state machine reads `disconnected` while the
    // subclass still holds sockets, clients and pending acks — the
    // old `_state !== 'disconnected'` guard skipped teardown for
    // exactly the actors that needed it most.
    if (this._transportOpened) this._state = 'disconnecting';
    await this._closeTransport();
    this._state = 'disconnected';
    // What is still buffered was accepted while the broker was unreachable,
    // and the caller was told `true`.  It goes to dead letters rather than
    // with the array (#989): every other loss path in the framework produces
    // one, and an operator asking what an outage cost can then see it.
    for (const env of this._outboundBuffer) {
      this.system.deadLetters.tell(new DeadLetter(env.payload, null, this.self));
    }
    this._outboundBuffer = [];
    this._subscriptions.clear();
    // Cleared alongside the relation.  The old pair left its reverse leg
    // behind here, which only went unnoticed because the actor is on its way
    // out anyway.
    this._subscriberRefs.clear();
  }

  /* ----------------------------- Internal flow ---------------------------- */

  /**
   * Close the connection in `service-stop`, alongside everything else that
   * talks to the outside world.
   *
   * `postStop` already tears the transport down, and the `/user` stop cascade
   * in `actor-system-terminate` already reaches it — so this is about
   * **ordering**, not absence (#549).  Last-phase teardown meant a broker
   * kept publishing while the HTTP server was unbinding and while the node
   * was leaving the cluster; the whole point of the phase list is that
   * outbound connections go before the membership does, so a message is
   * never emitted by a node its peers have already written off.
   *
   * The task is idempotent by way of `_closeTransport`, which returns
   * immediately once the transport is closed, so the `postStop` that follows
   * costs nothing.  It is named after the actor's path because one system can
   * hold many brokers and phase-task names must be unique.
   */
  private _registerShutdownTask(): void {
    const name = `broker-stop-${this.self.path.toString()}`;
    const registered = this.system.extension(CoordinatedShutdownId).addFrameworkTask(Phases.ServiceStop, name, async () => {
      // First, for the reason `postStop` sets it first: a reconnect attempt
      // already past its entry check is parked in the subclass's connect,
      // and when it resumes it must abandon what it opened.  Without the
      // flag it adopted the connection after the teardown below had cleared
      // the transport gate, so `postStop`'s own `_closeTransport()` later
      // returned at its first line and the handle was never closed (#1223).
      this._stopped = true;
      // Stop the reconnect loop: reconnecting mid-shutdown would re-open the
      // very transport this task exists to close.
      this._scheduledReconnectCancel?.();
      this._scheduledReconnectCancel = null;
      if (this._transportOpened) this._state = 'disconnecting';
      await this._closeTransport();
      this._state = 'disconnected';
    });
    this._shutdownTaskName = registered ? name : null;
  }

  /**
   * Layer the three option sources.  Both halves of the block are read from
   * the system config at full paths under `configKey()`: the shared leaves
   * here, so every subclass gets them without reading them itself, and the
   * protocol's own leaves by the subclass, through a view that refuses any
   * path outside that root (see {@link readOptionsFromConfig}).
   *
   * A retired spelling — of a shared leaf, or of one the subclass lists in
   * {@link retiredLeaves} — is refused before anything is read, for the
   * fifteen brokers in this package and for any subclass written outside it,
   * since the check keys on nothing but `configKey()`.  Ignoring it instead
   * would start the actor on built-in defaults while the operator's file says
   * otherwise.  Thrown here, it surfaces from `preStart`, where a missing
   * required option already does.
   */
  private _resolveOptions(): S {
    const defaults = this.builtInDefaultOptions();
    const root = this.configKey();
    const config = this.system.config;
    if (!config.hasPath(root)) return this._mergeLayers(defaults, {});

    rejectRetiredBrokerCommonLeaves(config, root);
    rejectRetiredLeaves(config, root, this.retiredLeaves());
    const fromConfig = {
      ...readBrokerCommonOptionsFromConfig(config, brokerCommonKeysUnder(root)),
      ...this.readOptionsFromConfig(systemConfigUnder(config, root, this.constructor.name)),
    } as Partial<S>;
    return this._mergeLayers(defaults, fromConfig);
  }

  /**
   * `mergeOptions` over the three layers, then each group
   * {@link leafMergedOptionGroups} names merged again leaf by leaf — with the
   * same precedence and the same "`undefined` is not set" rule — so a group set
   * in code keeps the leaves it did not name from HOCON and the defaults.
   */
  private _mergeLayers(defaults: Partial<S>, fromConfig: Partial<S>): S {
    const merged = mergeOptions<S>(defaults, fromConfig, this._ctorOptions);
    for (const group of this.leafMergedOptionGroups()) {
      const layers = [defaults[group], fromConfig[group], this._ctorOptions[group]].filter(
        (layer): layer is NonNullable<typeof layer> => typeof layer === 'object' && layer !== null,
      );
      if (layers.length < 2) continue;
      (merged as Record<keyof S, unknown>)[group] = mergeOptions<object>(
        layers[0] as object,
        layers[1] as object,
        (layers[2] ?? {}) as object,
      );
    }
    return merged;
  }

  private async _validateRequired(): Promise<void> {
    const required = this.requiredOptions();
    const missing: string[] = [];
    for (const key of required) {
      if (this._options![key] === undefined || this._options![key] === null) {
        missing.push(String(key));
      }
    }
    if (missing.length > 0) {
      throw new BrokerOptionsError(
        `${this.constructor.name} missing required options: ${missing.join(', ')}.  `
          + `Pass them in the constructor or under HOCON path '${this.configKey()}'.`,
        this.configKey(),
      );
    }
  }

  /** Begin (or restart after a disconnect) the connect cycle. */
  private async _beginConnect(): Promise<void> {
    this._reconnectAttempt = 0;
    await this._tryConnect();
  }

  private async _tryConnect(): Promise<void> {
    // Nothing below may run on a terminated actor — see {@link _stopped}.
    // This entry check is the cheap half; the two after the awaits below are
    // the ones that catch a stop landing mid-attempt (#708).
    if (this._stopped) return;

    // Never re-enter connectImplementation on top of the previous
    // attempt's state.  A drop (or a connect that failed half-way)
    // leaves the subclass holding a dead client, its subscription
    // handles and its pending acks; building the new connection on top
    // of that leaks them and — because the subclass still sees its own
    // stale handles — can silently skip re-subscribing (#504).
    await this._closeTransport();

    // The teardown above awaits the subclass, so a stop can land inside it.
    // Re-check before opening anything: past this point the attempt has a
    // connection to lose, and starting one for an actor that has already
    // terminated is the worst case of all — the whole handshake happens
    // post-mortem (#708).
    if (this._stopped) return;

    // The attempt itself, as the breaker runs it — or not, when it refuses.
    // `attempt` stays `null` exactly when it never ran, which is what tells a
    // refusal apart from a subclass that throws a breaker error of its own.
    let attempt: Promise<void> | null = null;
    const connect = (): Promise<void> => {
      this._state = 'connecting';
      // Set before the call, not after: a connectImplementation that
      // throws part-way through has still opened transport state.
      this._transportOpened = true;
      attempt = this._connectWithinDeadline();
      return attempt;
    };
    try {
      await this._connectThroughBreaker(connect, () => attempt);
      // The subclass finished its handshake while the actor was being
      // stopped, so it is now holding live handles nobody owns: `postStop`
      // has returned and its CoordinatedShutdown task is deregistered, so
      // no framework path will ever close them.  Abandon the connection
      // instead of adopting it — publishing `BrokerConnected` or draining
      // the outbound buffer here would announce a broker with no owner.
      if (this._stopped) {
        await this._abandonConnection();
        return;
      }
      this._state = 'connected';
      this._reconnectAttempt = 0;
      // Armed here rather than by the subclass, so the deadline cannot outlive
      // a connect that was abandoned above and cannot be forgotten by a
      // subclass that remembered `noteInboundActivity` and nothing else.
      this._armIdleTimeout();
      this.system.eventStream.publish(new BrokerConnected(this.self.path.toString(), this.redactedEndpointLabel()));
      // Drain any buffered outbound now that we're connected.
      void this._drainBuffer();
    } catch (e) {
      if (attempt === null && e instanceof CircuitBreakerOpenError) {
        this._onConnectRefused(e);
        return;
      }
      const err = e instanceof Error ? e : new Error(String(e));
      this._state = 'disconnected';
      // Same window on the failure path, with a different consequence: a
      // half-built transport nothing will close, plus a backoff timer that
      // would outlive the actor and retry forever.  The breaker has not
      // counted it either — see {@link _countsAgainstBreaker}.
      if (this._stopped) {
        await this._abandonConnection();
        return;
      }
      this._handleReconnect(err);
    }
  }

  /* ------------------------- Circuit breaker (#1478) ---------------------- */

  /**
   * Resolve the breaker `circuitBreaker` names and start publishing its
   * transitions, or leave both alone when it names none.
   *
   * Resolved in `preStart`, after the options are validated, so a bad value
   * in `actor-ts.circuit-breaker.<id>` fails the start with the extension's
   * `OptionsError` rather than the first reconnect.  Resolved with no
   * explicit options at all: the instance is shared, so anything passed here
   * would reach it only if this actor happened to resolve the id first — the
   * reason the persistence breakers pass none either (#874).
   */
  private _resolveCircuitBreaker(): void {
    const id = this._options!.circuitBreaker;
    if (id === undefined || id === '') return;
    const breaker = this.system.extension(CircuitBreakerExtensionId).breaker(id);
    this._circuitBreaker = breaker;
    this._circuitBreakerUnsubscribe = breaker.onStateChange((state) => this._onCircuitBreakerStateChange(id, state));
  }

  /**
   * Publish one transition of the breaker, under this actor's path.  Runs
   * inside whichever call moved the breaker — another actor's, when the id is
   * shared — so it does nothing but publish.
   *
   * No `_stopped` check: `postStop` detaches the listener in the statement
   * after setting that flag, so a check here could never fire — and kept
   * anyway, it would hide a listener left attached, which on a breaker that
   * outlives every actor is a closure pinning a dead one per restart.
   */
  private _onCircuitBreakerStateChange(id: string, state: CircuitState): void {
    this.system.eventStream.publish(
      new BrokerCircuitBreakerStateChanged(this.self.path.toString(), this.redactedEndpointLabel(), id, state),
    );
  }

  /**
   * Run `connect` through the breaker, or plainly when there is none.
   *
   * A breaker with a `call-timeout` races the call it guards, and a race is
   * what {@link _connectWithinDeadline} refuses to start: the attempt walked
   * away from goes on running and can adopt a socket the reconnect cycle has
   * since replaced.  So when the breaker gives up on an attempt, the attempt is
   * poked through {@link abortConnectAttempt} — the hook the connect deadline
   * uses — and waited out before the failure goes on, so the subclass has
   * dropped its half-open handles by the time the next attempt tears down.
   * Like the connect deadline, that is only as good as the subclass's abort:
   * one that cannot abort — every built-in broker but the three
   * {@link abortConnectAttempt} names — keeps the cycle waiting on its connect,
   * which is what it does without a breaker too.  The timeout is counted all
   * the same, so the breaker still opens.
   */
  private async _connectThroughBreaker(connect: () => Promise<void>, attempt: () => Promise<void> | null): Promise<void> {
    const breaker = this._circuitBreaker;
    if (breaker === null) return connect();
    try {
      await breaker.call(connect, this._countsAgainstBreaker);
    } catch (e) {
      const pending = attempt();
      if (e instanceof CircuitBreakerTimeoutError && pending !== null) {
        this.abortConnectAttempt(e);
        await pending.catch(() => undefined);
      }
      throw e;
    }
  }

  /**
   * The per-call classifier the breaker is called with.  A connect that failed
   * because this actor was being stopped says nothing about the broker, and on
   * a shared breaker counting it would hold every other actor off a broker
   * that is fine.  Otherwise the instance's own classifier decides, and
   * `ignored-error-names` is consulted ahead of both by the breaker itself.
   */
  private readonly _countsAgainstBreaker = (error: Error): boolean =>
    !this._stopped && (this._circuitBreaker?.options.isFailure?.(error) ?? true);

  /**
   * The breaker refused the attempt before it ran: it is open — opened by this
   * actor's failures, or, the id being shared, by another actor's.  Come back
   * when the window has passed, by the breaker's own reckoning
   * (`remainingMs`), spread forwards as every breaker wake-up is.
   *
   * Nothing is torn down and no attempt is counted: no connect was made.  The
   * one-millisecond floor is insurance — a breaker refuses only while its window
   * is still open, so its wait is never zero — against a wake-up that would
   * otherwise come straight back into the same refusal.
   */
  private _onConnectRefused(refusal: CircuitBreakerOpenError): void {
    if (this._stopped) return;
    this._scheduleReconnect(this._spreadBreakerWait(Math.max(1, refusal.remainingMs)));
  }

  /**
   * Run one `connectImplementation` under the subclass's connect deadline.
   *
   * A peer that completes the TCP handshake and then says nothing used to hold
   * the actor in `connecting` for as long as it cared to: every subclass
   * settles its connect promise on a protocol event (`connect`, `open`,
   * response headers) and none of them has a clock (#753).  Without a
   * deadline the reconnect machinery never runs, because the attempt that
   * would have failed never finishes failing.
   *
   * The timer does not race the promise, it *pokes* it: `abortConnectAttempt`
   * makes the subclass reject its own connect, so the failure arrives through
   * the ordinary catch below with the subclass's own handles already dropped.
   * Racing would leave the abandoned attempt free to finish later and adopt a
   * socket the reconnect cycle has since replaced — the shape `_stopped` +
   * {@link _abandonConnection} exists to clean up after, and the one worth not
   * creating a second source of.
   */
  private async _connectWithinDeadline(): Promise<void> {
    const timeoutMs = this.connectTimeoutMs();
    if (timeoutMs === undefined || timeoutMs <= 0) {
      await this.connectImplementation();
      return;
    }
    const handle = this.system.scheduler.scheduleOnceFunction(timeoutMs, () => {
      this.abortConnectAttempt(new Error(`connect to ${this.redactedEndpointLabel()} did not complete within ${timeoutMs} ms`));
    });
    try {
      await this.connectImplementation();
    } finally {
      handle.cancel();
    }
  }

  /* ------------------------- Read-idle deadline (#753) -------------------- */

  /**
   * Arm the read-idle deadline for the connection just established.  A
   * subclass that returns nothing from {@link idleTimeoutMs} gets no timer at
   * all, so the cost for the eleven brokers with no such option is one
   * virtual call per connect.
   */
  private _armIdleTimeout(): void {
    this._clearIdleTimeout();
    const timeoutMs = this.idleTimeoutMs();
    if (timeoutMs === undefined || timeoutMs <= 0) return;
    this._idleTimeoutMs = timeoutMs;
    this._lastInboundAt = Date.now();
    this._scheduleIdleCheck(timeoutMs);
  }

  /**
   * Disarm it.  Idempotent, and called from both paths that end a connection —
   * {@link handleConnectionLost}, which a subclass can reach without any
   * teardown, and {@link _closeTransport}, which every reconnect and every
   * stop goes through — so a timer can never outlive the connection it was
   * measuring.
   */
  private _clearIdleTimeout(): void {
    this._idleTimeoutCancel?.();
    this._idleTimeoutCancel = null;
    this._idleTimeoutMs = 0;
  }

  private _scheduleIdleCheck(delayMs: number): void {
    if (this._stopped) return;
    const handle = this.system.scheduler.scheduleOnceFunction(delayMs, () => this._onIdleDeadline());
    this._idleTimeoutCancel = (): void => {
      handle.cancel();
    };
  }

  /**
   * The deadline elapsed.  Re-arm when the peer spoke since it was set —
   * that is the whole reason {@link noteInboundActivity} may be a bare
   * timestamp write — and otherwise route the silence into the reconnect
   * machinery through the same door a transport event uses.
   *
   * `Scheduler` settles a one-shot handle before invoking it, exactly as on
   * the reconnect path, so a `cancel()` that lands during this callback is a
   * no-op; the `_idleTimeoutMs === 0` guard is what makes that harmless.
   */
  private _onIdleDeadline(): void {
    this._idleTimeoutCancel = null;
    if (this._stopped || this._idleTimeoutMs <= 0) return;
    const quietForMs = Date.now() - this._lastInboundAt;
    if (quietForMs < this._idleTimeoutMs) {
      this._scheduleIdleCheck(this._idleTimeoutMs - quietForMs);
      return;
    }
    const timeoutMs = this._idleTimeoutMs;
    this._clearIdleTimeout();
    this.handleIdleTimeout(new Error(`no inbound data from ${this.redactedEndpointLabel()} for ${timeoutMs} ms (idle timeout)`));
  }

  /**
   * Close a connection that opened — or half-opened — after the actor was
   * already gone, and leave the state machine reading `disconnected`.
   *
   * `postStop` cleared the `_transportOpened` gate on its way out, so
   * {@link _closeTransport} on its own would return without asking the
   * subclass to close anything, and the escaped attempt is precisely the one
   * with handles to release.  Re-opening the gate for this one call routes
   * the teardown back through the wrapper rather than calling
   * `disconnectImplementation` raw: a subclass teardown that throws is then
   * logged, instead of becoming an unhandled rejection inside a detached
   * scheduler callback.
   *
   * A base-class guard can only *undo* what the subclass already did — its
   * `connectImplementation` ran to completion before control came back here
   * — which is why the teardown is not optional (#708).
   */
  private async _abandonConnection(): Promise<void> {
    this.log.warn(
      `${this.constructor.name}: a connect attempt completed after the actor stopped; `
        + `abandoning the connection to ${this.redactedEndpointLabel()}`,
    );
    this._transportOpened = true;
    await this._closeTransport();
    this._state = 'disconnected';
  }

  /**
   * Run `disconnectImplementation` if any transport state is open.
   * Idempotent and never throws — teardown failures are logged, because
   * the caller's next move (reconnect or stop) has to happen regardless.
   */
  private async _closeTransport(): Promise<void> {
    if (!this._transportOpened) return;
    this._transportOpened = false;
    // Before the subclass teardown, not after: `disconnectImplementation`
    // awaits, and a deadline that fired inside that window would report a
    // connection the caller has already given up on.
    this._clearIdleTimeout();
    // The live handles go with the connection; the desired set stays.
    this._subscriptionsApplied = false;
    try {
      await this.disconnectImplementation();
    } catch (e) {
      this.log.warn(`broker disconnectImplementation threw: ${(e as Error).message}`);
    }
  }

  /** Called when the connection drops (from inside `dispatchOutgoing` or by the subclass). */
  protected handleConnectionLost(cause?: Error): void {
    // Defence in depth, and deliberately not justified by the escaped-connection
    // case: `_abandonConnection` leaves the actor `disconnected`, so that path
    // can no longer reach the state guard below.  What this does still catch is
    // a subclass driver callback the base class does not control, firing after
    // `postStop` set `_stopped` — a reconnect cycle on a terminated actor (#708).
    // No test pins it, because reaching it needs a subclass that misbehaves.
    //
    // The idle deadline goes first and unconditionally: whoever reported the
    // loss, the connection it was measuring is gone.  `dropConnection` on the
    // framing-cap path reaches here without a teardown, so leaving it to
    // `_closeTransport` would keep a timer armed across the whole backoff
    // window, firing into a state guard that discards it (#753).
    this._clearIdleTimeout();
    if (this._stopped) return;
    if (this._state !== 'connected' && this._state !== 'connecting') return;
    this._state = 'disconnected';
    // The `cause` is the driver's own `Error`, and several drivers put the
    // connection target — userinfo included — in the message they throw, so it
    // is a second route to the credential #741 took out of `endpoint` beside
    // it.  Same audience, same schedule, same event (#1388).
    this.system.eventStream.publish(
      new BrokerDisconnected(this.self.path.toString(), this.redactedEndpointLabel(), cause && redactErrorCredentials(cause)),
    );
    this._handleReconnect(cause ?? new Error('connection lost'));
  }

  private _handleReconnect(cause: Error): void {
    if (this._stopped) return;
    const policy = this.options.reconnect;
    if (policy === false) {
      this._giveUp();
      return;
    }
    const initial = policy?.initialDelayMs ?? DEFAULT_RECONNECT.initialDelayMs;
    const maxDelay = policy?.maxDelayMs ?? DEFAULT_RECONNECT.maxDelayMs;
    const factor = policy?.factor ?? DEFAULT_RECONNECT.factor;
    const maxAttempts = policy?.maxAttempts ?? DEFAULT_RECONNECT.maxAttempts;

    this._reconnectAttempt++;
    if (this._reconnectAttempt > maxAttempts) {
      // Same driver `Error`, same reason as in `handleConnectionLost` (#1388).
      this.system.eventStream.publish(
        new BrokerReconnectFailed(
          this.self.path.toString(),
          this.redactedEndpointLabel(),
          this._reconnectAttempt - 1,
          redactErrorCredentials(cause),
        ),
      );
      this._giveUp();
      return;
    }
    const backoff = Math.min(initial * Math.pow(factor, this._reconnectAttempt - 1), maxDelay);
    const delay = this._jitteredBackoff(backoff);
    this.system.eventStream.publish(
      new BrokerReconnectAttempt(this.self.path.toString(), this.redactedEndpointLabel(), this._reconnectAttempt, delay),
    );
    this._scheduleReconnect(delay);
  }

  /**
   * Reconnect jitter (#652).  The un-jittered delay is a pure function of
   * the attempt counter and the options, so every broker actor that lost
   * the same broker in the same instant retries in the same millisecond,
   * wave after wave, and the herd can hold the recovering broker down.
   *
   * The arithmetic stays here rather than delegating to `exponentialBackoff`
   * from `pattern/BackoffPolicy` for two reasons: that primitive hardcodes
   * base 2 and so cannot express the public `reconnect.factor`, and it
   * *throws* when `maxMs < minMs` — a shape the broker has always accepted
   * and merely clamped, so routing through it would turn a working config
   * into an actor that fails on its first disconnect.  The jitter contract
   * is deliberately identical to the primitive's.
   *
   * `Math.random` is the right source: a backoff delay is neither a wire
   * identifier nor attacker-observable, so crypto-grade randomness would
   * buy nothing.
   */
  private _jitteredBackoff(delayMs: number): number {
    const { randomFactor, random } = this._reconnectRandomness();
    if (randomFactor === 0) return delayMs;
    // random() is [0, 1); map it to [-randomFactor, +randomFactor].
    // Floored at 0 — a sub-zero delay would be nonsensical.
    return Math.max(0, delayMs * (1 + (random() * 2 - 1) * randomFactor));
  }

  /**
   * Jitter for the circuit-breaker wake-up, spread *forwards only*:
   * `[remaining, remaining × (1 + randomFactor)]`, on the reconnect policy's
   * `randomFactor` (#652).
   *
   * `remainingMs` is the time left on a window the breaker refuses calls in,
   * which is what rules the symmetric form out.  An actor that woke early
   * would be refused again with a smaller remaining, and repeating that
   * converges every actor onto the window's end — the exact synchronisation
   * the jitter exists to break, plus a tail of pointless timer hops.  The cost
   * of the one-sided form is an actor that probes up to `randomFactor` later
   * than the breaker would let it.
   *
   * It does a different job from the breaker's own `random-factor`, and the
   * two compose rather than overlap.  That one spreads the *window*, once per
   * open, so breakers that opened together reopen apart — but a breaker shared
   * by an id has one window, and every actor naming it would wake at its end
   * together and probe together, since half-open admits every concurrent call
   * (#457).  This one spreads each actor's wake-up within that one window, so
   * the first to wake probes, and the rest meet its verdict when it settles
   * before they wake (#1478).  A probe that is still in flight when the next
   * actor wakes — a connect that hangs rather than fails — does not hold that
   * one off: it is admitted too.  What the spread bounds is one attempt per
   * actor per window, and a single probe for all of them only while a failing
   * connect is short against the spread.
   */
  private _spreadBreakerWait(remainingMs: number): number {
    const { randomFactor, random } = this._reconnectRandomness();
    if (randomFactor === 0) return remainingMs;
    return remainingMs * (1 + random() * randomFactor);
  }

  /**
   * Jitter fraction and randomness source shared by both wake-up paths.
   * Read per call, like the rest of the reconnect policy, so a subclass
   * that resolves its options late still gets the value it configured.
   * `reconnect: false` disables retrying, not the breaker path — that one
   * still schedules, so it falls back to the built-in spread.
   */
  private _reconnectRandomness(): { readonly randomFactor: number; readonly random: () => number } {
    const policy = this.options.reconnect;
    const configured = policy === false ? undefined : policy;
    return {
      randomFactor: configured?.randomFactor ?? DEFAULT_RECONNECT.randomFactor,
      random: configured?.random ?? Math.random,
    };
  }

  private _scheduleReconnect(delayMs: number): void {
    // Cancel any pending reconnect timer first (e.g. when reconnect is
    // re-triggered before the previous timer fired).
    this._scheduledReconnectCancel?.();
    this._scheduledReconnectCancel = null;
    // Belt and braces: every caller is already guarded, but a handle armed
    // after `postStop` would outlive the actor outright — the cancel that
    // could have cleared it has already run, and there is no second one
    // (#708).
    if (this._stopped) return;
    const reconnect = (): void => {
      void this._tryConnect();
    };
    // Use the system scheduler (not the actor TimerScheduler): reconnect
    // is detached from the message pipeline — it should not queue behind
    // user commands.  Cancel-handle is tracked for postStop teardown.
    const handle = this.system.scheduler.scheduleOnceFunction(delayMs, reconnect);
    this._scheduledReconnectCancel = (): void => {
      handle.cancel();
    };
  }

  private _scheduledReconnectCancel: (() => void) | null = null;

  /**
   * The base class stops reconnecting: tell the driver too (#988).  Both
   * terminal exits of {@link _handleReconnect} used to return with the failed
   * attempt's transport still open — `_closeTransport` ran only at the top of
   * the next attempt and in `postStop` — so an ioredis client kept its own
   * reconnect timer, an amqplib connection its sockets and listeners, an
   * mqtt.js client its own retry loop, for the rest of the actor's life.  One
   * leak per terminal failure, in a system that spawns a broker actor per
   * tenant.  Not awaited: the caller is a synchronous failure path, and
   * `_closeTransport` catches and logs what the subclass throws.
   */
  private _giveUp(): void {
    void this._closeTransport();
  }

  private async _drainBuffer(): Promise<void> {
    if (this._draining) return;
    this._draining = true;
    try {
      while (this._outboundBuffer.length > 0 && this._state === 'connected') {
        const env = this._outboundBuffer.shift()!;
        if (!(await this._dispatchTracked(env))) return;
      }
    } finally {
      this._draining = false;
    }
  }

  /**
   * Start one dispatch and track it until it settles; `false` when it failed.
   *
   * Started synchronously, so dispatches reach the driver in the order they
   * were started — the guarantee a caller gets (#987).  A failure re-parks
   * every dispatch still unconfirmed, the failed one among them, at the head
   * of the buffer in the order they started, and reports the connection lost.
   * One that settles after it was re-parked is ignored: the buffer owns it
   * now, and a success it reports late means it is sent again after the
   * reconnect — the same at-least-once the re-park of the failed one always
   * meant.
   */
  private async _dispatchTracked(env: OutboundEnvelope<P>): Promise<boolean> {
    const entry: InFlightDispatch<P> = { env, reparked: false };
    this._inFlight.push(entry);
    try {
      await this.dispatchOutgoing(env);
    } catch (e) {
      if (entry.reparked) return false;
      this._reparkInFlight();
      this.handleConnectionLost(e instanceof Error ? e : new Error(String(e)));
      return false;
    } finally {
      const index = this._inFlight.indexOf(entry);
      if (index >= 0) this._inFlight.splice(index, 1);
    }
    return !entry.reparked;
  }

  /** Put every unconfirmed dispatch back at the head of the buffer, oldest first — see {@link _dispatchTracked}. */
  private _reparkInFlight(): void {
    const pending = this._inFlight.splice(0, this._inFlight.length);
    for (const entry of pending) entry.reparked = true;
    this._outboundBuffer.unshift(...pending.map((entry) => entry.env));
  }
}

/** One dispatch in flight — see `BrokerActor._inFlight`. */
type InFlightDispatch<P> = {
  readonly env: OutboundEnvelope<P>;
  /** Set once the dispatch went back to the buffer; its own settling is then ignored. */
  reparked: boolean;
};

/**
 * Whether two refs to one address name the same incarnation.
 *
 * The subscriber registry is keyed by address so that unsubscribing with
 * another ref object to the same actor works.  The uid tells a re-spawned
 * successor from its predecessor (#1238).  A uid of 0 is a ref that never
 * learned one — built from a path, or carried across the wire — and is taken
 * as the incarnation already registered rather than as a new one.
 */
function isSameIncarnation(a: ActorRef<unknown>, b: ActorRef<unknown>): boolean {
  return a.path.uid === b.path.uid || a.path.uid === 0 || b.path.uid === 0;
}

/** The `Config` members that take a path first: `hasPath` and every getter. */
const PATH_ACCESSOR = /^(hasPath|get[A-Z]\w*)$/;

/**
 * `config` as `readOptionsFromConfig` is handed it: every lookup outside
 * `root` refused with a `ConfigError` naming `root` and the contract.
 *
 * A `Proxy` rather than a wrapper, because `Config`'s constructor is private
 * and an override that checks `instanceof Config` must keep working; what it
 * forwards runs on the real config.  Only the members that take a path are
 * guarded, so an override reading relative names fails on its first lookup and
 * nothing else about the config changes.  A block handed out by
 * `getConfig(root)` is the real one: reading under `configKey()` is the
 * contract, whatever the spelling.
 */
function systemConfigUnder(config: Config, root: string, owner: string): Config {
  return new Proxy(config, {
    get(target, property) {
      const member: unknown = Reflect.get(target, property, target);
      if (typeof member !== 'function') return member;
      const method = member as (this: Config, ...args: unknown[]) => unknown;
      if (typeof property !== 'string' || !PATH_ACCESSOR.test(property)) return method.bind(target);
      return (path: unknown, ...rest: unknown[]): unknown => {
        if (typeof path === 'string' && path !== root && !path.startsWith(`${root}.`)) {
          throw new ConfigError(
            `${owner}.readOptionsFromConfig asked for "${path}", which is not under its configKey() "${root}".  `
              + 'The hook is handed the system config and reads full dotted paths under configKey() — '
              + `"${root}.<leaf>", or a ConfigKeys constant holding one — not names relative to the block.`,
          );
        }
        return method.call(target, path, ...rest);
      };
    },
  });
}
