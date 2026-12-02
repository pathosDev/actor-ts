import { match } from 'ts-pattern';
import { ConfigError } from '../../config/Config.js';
import type { Config } from '../../config/Config.js';
import { ConfigKeys } from '../../config/ConfigKeys.js';
import type { RetiredLeaves } from '../../config/RetiredKeys.js';
import type { ActorRef } from '../../ActorRef.js';
import type { Cancellable, Scheduler } from '../../Scheduler.js';
import { Terminated } from '../../SystemMessages.js';
import { classNameOf } from '../../util/ClassName.js';
import { Lazy } from '../../util/Lazy.js';
import { lazyImportModule } from '../../util/LazyImport.js';
import { MQTT_LOGGED_SUBSCRIBE_FIELD_MAX_CHARACTERS } from '../Constants.js';
import { BrokerAcknowledgmentTracker, BrokerSilentTargetWatch } from './BrokerAcknowledgment.js';
import { BrokerActor, type OutboundEnvelope } from './BrokerActor.js';
import {
  DEFAULT_BROKER_ACKNOWLEDGMENT_MODE,
  DEFAULT_BROKER_ACKNOWLEDGMENT_TIMEOUT_MS,
  readBrokerAcknowledgmentOptionsFromConfig,
} from './BrokerOptions.js';
import { toBrokerDriverTls } from './BrokerTls.js';
import { mqttJsonCodec, MqttDecodeError, type MqttCodec } from './MqttCodec.js';
import { MqttOptionsValidator } from './MqttOptions.js';
import type { MqttOptions, MqttOptionsType } from './MqttOptions.js';
import {
  MqttPayload,
  inboundAcknowledgmentOf,
  isMqttSignal,
  mqttConnectedSignal,
  mqttDisconnectedSignal,
  mqttInboundSignal,
  type MqttActorMessage,
  type MqttCommand,
  type MqttPublishCommand,
  type MqttSubscribeCommand,
  type MqttUnsubscribeCommand,
  type MqttDisconnectedSignal,
  type MqttInboundAcknowledgment,
  type MqttInboundSignal,
  type MqttSignal,
  type MqttMessage,
  type MqttPublish,
  type MqttQos,
  type MqttUserProperties,
} from './MqttMessages.js';

export type { MqttQos, MqttUserProperties, MqttMessage, MqttPublish, MqttCommand } from './MqttMessages.js';

/** Per-publish overrides. */
export type MqttPublishOptions = {
  readonly qos?: MqttQos;
  readonly retain?: boolean;
  readonly userProperties?: MqttUserProperties;
};

/**
 * Who attached a fan-out target: the subclass (`subscribe()` or the `preStart`
 * flush of a constructor declaration) or an external `subscribe` command.
 *
 * The distinction is what an external `unsubscribe` is measured against — an
 * external command may detach only what an external command attached — so it
 * travels with the target rather than with the pattern.  One pattern routinely
 * carries both: a subclass declares its worker and a controller mirrors the
 * same feed somewhere else.  #1510.
 */
type TargetOrigin = 'own' | 'external';

/** One subscription pattern's routing state. */
type SubscriptionEntry<T> = {
  /** Requested QoS, or undefined → resolve to `qos` at SUBSCRIBE time. */
  qos?: MqttQos;
  /** Deliver matching messages to this actor's own `onMessage`. */
  deliverToSelf: boolean;
  /** Foreign actors to fan matching messages out to, each with its origin. */
  readonly targets: Map<ActorRef<MqttMessage<T>>, TargetOrigin>;
};

/**
 * Typed, subclass-first MQTT 3.1.1 / 5.0 actor backed by the `mqtt`
 * peer-dep — the MQTT counterpart to `WebsocketClientActor`.  Extend it,
 * declare subscriptions in the constructor, and handle inbound traffic
 * in `onMessage`:
 *
 *     class MyClient extends MqttActor {
 *       constructor(opts: MqttOptions) {
 *         super(opts.withQos(1).withClientId('my-client'));
 *         this.subscribe('some/thing/#');
 *       }
 *       override onMessage(msg: MqttMessage): void {
 *         this.log.info(msg.payload.text());
 *         this.publish(msg.topic, 'pong');
 *       }
 *     }
 *
 * `T` types the inbound payload (`msg.payload.entity(): T`); `TSelf`
 * types application messages other actors may `tell` this ref (defaults
 * to `never`).  It is still externally controllable: `ref.tell(cmd)`
 * with a {@link MqttCommand} publishes / subscribes / unsubscribes; a
 * `subscribe` command with no `target` routes to this actor's own
 * `onMessage`, with a `target` fans out to that actor.
 *
 * That control is additive, not authoritative.  A command may create a
 * pattern and attach a target to one, but it never rewrites the QoS of a
 * pattern this actor already holds — the `qos` is ignored there and the
 * actor records that it was — and it can detach only what an external
 * `subscribe` attached.  Whatever the subclass declared, as own delivery
 * or as a target, survives every command.  #783, #1510.
 *
 * Lifecycle events (inbound / connected / disconnected) are delivered
 * through the mailbox, so `onMessage` and the hooks always run on the
 * actor thread (single-threaded, per-connection order preserved).
 *
 * **Acknowledgment** (#977).  Under the default `acknowledgment: 'on-reply'`
 * the actor takes the acknowledgment away from mqtt.js — through the client's
 * `handleMessage` hook, which mqtt.js waits on before it sends the PUBACK of
 * a QoS 1 message (or the PUBCOMP of a QoS 2 one) and before it reads the
 * next packet.  The acknowledgment goes out once `onMessage` has returned and
 * every fan-out target — `ask`ed with the message — has replied
 * `{ kind: 'acknowledgment' }`.  A throw from `onMessage`, a negative or
 * unexpected reply, or nothing within `acknowledgmentTimeoutMs` drops the
 * connection without it, so the broker redelivers the message on the next
 * one — given a persistent session (`cleanSession: false`).  Inbound messages
 * are processed one at a time per connection, which is the backpressure.
 * `'on-delivery'` leaves the acknowledgment to mqtt.js, which sends it as the
 * message enters the mailbox.  See {@link MqttQos} for what each level then
 * guarantees.
 */
export abstract class MqttActor<T = unknown, TSelf = never> extends BrokerActor<
  MqttOptionsType,
  MqttActorMessage<T, TSelf>,
  MqttPublish
> {
  private client: MqttClientLike | null = null;
  private _codec: MqttCodec<unknown> | null = null;
  /** False until `preStart` — before that `subscribe()` only records. */
  private _started = false;

  /** Single source of truth: pattern → routing entry. */
  private readonly registry = new Map<string, SubscriptionEntry<T>>();
  /** Deathwatch bookkeeping: ref.path → its watched ref + the patterns it consumes. */
  private readonly watched = new Map<string, { ref: ActorRef<MqttMessage<T>>; patterns: Set<string> }>();
  /**
   * The fan-out targets' outstanding replies under `'on-reply'`, per
   * connection; `null` while disconnected.  Teardown gives up on them, and
   * on every {@link inboundAcknowledgments} entry with them.
   */
  private acknowledgments: BrokerAcknowledgmentTracker | null = null;
  /** Names a target that never acknowledges, once — across reconnects (#1877). */
  private readonly silentTargets = new BrokerSilentTargetWatch('MqttActor', (line) => this.log.warn(line));
  /** Inbound acknowledgments of the current connection not yet settled. */
  private readonly inboundAcknowledgments = new Set<PendingInboundAcknowledgment>();
  /** Subscriptions requested in the constructor, flushed in `preStart`. */
  private pendingSubs: Array<{ topic: string; qos?: MqttQos; target?: ActorRef<MqttMessage<T>> }> = [];

  constructor(options: MqttOptions = {}) {
    super(options);
  }

  /* ----------------------- user overrides ------------------------ */

  /** Handle one inbound message on this actor's own subscriptions. */
  abstract onMessage(message: MqttMessage<T>): void | Promise<void>;

  /** The connection (re)opened; the registry has been re-applied on the broker. */
  protected onConnected(): void | Promise<void> {}

  /** The connection dropped; a reconnect cycle may follow (per options). */
  protected onDisconnected(_cause?: Error): void | Promise<void> {}

  /**
   * `onMessage` threw an {@link MqttDecodeError} — typically from a lazy
   * `payload.entity()` on a malformed payload.  Default: log + drop (bad
   * wire data shouldn't restart the actor).  Rethrow to escalate to the
   * supervisor.
   */
  protected onInvalidMessage(error: MqttDecodeError, _message: MqttMessage<T>): void | Promise<void> {
    this.log.warn(`MqttActor: dropping undecodable payload on '${error.topic ?? '<unknown>'}': ${error.message}`);
  }

  /**
   * App-level message told to this actor's ref — your `TSelf` — or anything
   * else none of the actor's own kinds matched, which includes a body a remote
   * node addressed to this path, even one that spells a signal's `kind`: a
   * signal also needs the mark only its constructor sets (`isMqttSignal`).
   *
   * A `Terminated` from a `context.watch` of your own no longer arrives here —
   * `BrokerActor` intercepts it and offers `onWatchedTerminated` instead (#709, #662).
   *
   * The default declines it: a warn naming the message's *class*, then
   * `this.unhandled(message)`, which dead-letters it with this actor as the
   * recipient and counts it in `actor_unhandled_total{class}` (#1442).  It
   * used to warn with `String(message)` and stop there, which printed the
   * payload into the log, left the decline invisible to anything but that
   * line, and threw on a body whose `toString` is not callable — restarting
   * the actor, which is a broker disconnect and reconnect, on one peer
   * frame.  The warn stays because it says what the dead-letter record
   * cannot: that this hook was not overridden.
   */
  protected onSelfMessage(message: TSelf): void | Promise<void> {
    this.log.warn(`MqttActor: unhandled self message: ${classNameOf(message)}`);
    this.unhandled(message);
  }

  /* ----------------------- protected API ------------------------- */

  /**
   * Register a subscription.  Constructor-safe: before start it is only
   * recorded (no context/options access) and flushed on first connect.
   * At runtime it also issues a broker SUBSCRIBE when connected;
   * otherwise the registry entry is applied on the next connect.  Omit
   * `target` to deliver to this actor's own `onMessage`.
   */
  protected subscribe(topic: string, options: { qos?: MqttQos; target?: ActorRef<MqttMessage<T>> } = {}): void {
    if (!this._started) {
      this.pendingSubs.push({ topic, qos: options.qos, target: options.target });
      return;
    }
    this.registerSubscription(topic, options, false);
  }

  /**
   * Remove a subscription.  With `target`, removes that foreign target —
   * whoever attached it, since the subclass owns the registry; without,
   * removes this actor's own `onMessage` delivery for `topic`.  A broker
   * UNSUBSCRIBE fires once the pattern has no consumers left.
   */
  protected unsubscribe(topic: string, options: { target?: ActorRef<MqttMessage<T>> } = {}): void {
    this.removeSubscription(topic, options.target, false);
  }

  /**
   * Publish to `topic`.  A `string` or `Uint8Array` payload is sent
   * as-is; any other value is encoded via the actor's codec (default
   * JSON).  Returns false if the message was dropped (encode failure or
   * outbound-buffer overflow).
   *
   * To publish a bare string *as a codec entity* (JSON `"pong"` rather
   * than the raw bytes `pong`), encode it explicitly:
   * `this.publish(topic, this.codec().encode('pong'))`.
   */
  protected publish(topic: string, payload: string | Uint8Array, options?: MqttPublishOptions): boolean;
  protected publish<E>(topic: string, entity: E, options?: MqttPublishOptions): boolean;
  protected publish(topic: string, payload: unknown, options: MqttPublishOptions = {}): boolean {
    let bytes: string | Uint8Array;
    if (typeof payload === 'string' || payload instanceof Uint8Array) {
      bytes = payload;
    } else {
      try {
        bytes = this.codec().encode(payload);
      } catch (err) {
        this.log.error(`MqttActor: encode failed, dropping publish to '${topic}': ${(err as Error).message}`);
        return false;
      }
    }
    return this.enqueueOutbound({
      topic,
      payload: bytes,
      qos: options.qos,
      retain: options.retain,
      userProperties: options.userProperties,
    });
  }

  /**
   * The actor's payload codec (default {@link mqttJsonCodec}).  Exposed
   * so subclasses can encode/decode explicitly — e.g. to publish a bare
   * string as a JSON entity.  Only valid after `preStart`.
   */
  protected codec(): MqttCodec<unknown> {
    return (this._codec ??= this.options.codec ?? mqttJsonCodec());
  }

  /* ----------------------- sealed dispatch ----------------------- */

  /** @internal Sealed — override onMessage + hooks instead. */
  protected override onCommand(command: MqttActorMessage<T, TSelf>): void | Promise<void> {
    // Uniform `kind` dispatch over internal signals + external commands.
    //
    // Matched against the envelope union rather than the mailbox type: `TSelf`
    // is an open type parameter, and ts-pattern cannot build a `Pattern<>` for
    // a union that still contains one.  `.otherwise` is reached exactly when
    // none of our kinds hit, i.e. for an app-level `TSelf` message.
    //
    // A signal arm also requires the mark only the signal constructors set
    // (`isMqttSignal`), so a body that merely spells a signal's kind — what a
    // remote node's message to this path decodes to — is not one of our kinds
    // and lands in `.otherwise` too.  The commands need no mark: they are this
    // actor's public protocol, open to anyone who holds the ref.
    const envelope = command as MqttCommand<T> | MqttSignal<T>;
    return match(envelope)
      .with(
        { kind: 'mqtt-inbound' },
        (m) => isMqttSignal(m),
        (m) => this.onMqttInbound(m),
      )
      .with(
        { kind: 'mqtt-connected' },
        (m) => isMqttSignal(m),
        () => this.onMqttConnected(),
      )
      .with(
        { kind: 'mqtt-disconnected' },
        (m) => isMqttSignal(m),
        (m) => this.onMqttDisconnected(m),
      )
      .with({ kind: 'publish' }, (m) => this.onPublish(m))
      .with({ kind: 'subscribe' }, (m) => this.onSubscribe(m))
      .with({ kind: 'unsubscribe' }, (m) => this.onUnsubscribe(m))
      .otherwise(() => this.onSelfMessage(command as TSelf));
  }

  private onMqttInbound(signal: MqttInboundSignal<T>): Promise<void> {
    return this.routeInbound(signal.message, inboundAcknowledgmentOf(signal));
  }

  private onMqttConnected(): void | Promise<void> {
    return this.onConnected();
  }

  private onMqttDisconnected(signal: MqttDisconnectedSignal): void | Promise<void> {
    return this.onDisconnected(signal.cause);
  }

  private onPublish(command: MqttPublishCommand<T>): void {
    this.enqueueOutbound(command.publish);
  }

  private onSubscribe(command: MqttSubscribeCommand<T>): void {
    this.registerSubscription(command.topic, { qos: command.qos, target: command.target }, true);
  }

  private onUnsubscribe(command: MqttUnsubscribeCommand<T>): void {
    this.removeSubscription(command.topic, command.target, true);
  }

  /* ----------------------- inbound routing ----------------------- */

  /**
   * Deliver one inbound message to `onMessage` and to every matching target,
   * then settle its `acknowledgment` — present under `'on-reply'` only.
   *
   * Targets are `ask`ed, and their replies are awaited off the mailbox: a slow
   * target holds the connection's acknowledgment (and so the next packet), not
   * this actor's other messages.  A message `onMessage` declines as
   * undecodable is acknowledged: redelivering it would fail the same way
   * forever.  Anything else `onMessage` throws withholds the acknowledgment
   * and goes on to ordinary supervision.
   */
  private async routeInbound(message: MqttMessage<T>, acknowledgment?: MqttInboundAcknowledgment): Promise<void> {
    let toSelf = false;
    const seen = new Set<ActorRef<MqttMessage<T>>>();
    const replies: Promise<void>[] = [];
    const tracker = acknowledgment === undefined ? null : this.acknowledgments;
    for (const [pattern, entry] of this.registry) {
      if (!matchesMqttPattern(pattern, message.topic)) continue;
      if (entry.deliverToSelf) toSelf = true;
      for (const ref of entry.targets.keys()) {
        if (seen.has(ref)) continue;
        seen.add(ref);
        if (tracker === null) ref.tell(message);
        else replies.push(tracker.deliver(ref, message));
      }
    }
    if (toSelf) {
      try {
        await this.onMessage(message);
      } catch (err) {
        if (!(err instanceof MqttDecodeError)) {
          acknowledgment?.fail(err instanceof Error ? err : new Error(String(err)));
          throw err; // ordinary supervision
        }
        try {
          await this.onInvalidMessage(err, message);
        } catch (escalated) {
          acknowledgment?.fail(escalated instanceof Error ? escalated : new Error(String(escalated)));
          throw escalated;
        }
      }
    }
    if (acknowledgment === undefined) return;
    if (replies.length === 0) {
      acknowledgment.acknowledge();
      return;
    }
    void Promise.all(replies).then(
      () => acknowledgment.acknowledge(),
      (error: unknown) => acknowledgment.fail(error instanceof Error ? error : new Error(String(error))),
    );
  }

  /* ----------------------- subscription registry ----------------- */

  /**
   * @param fromExternal true for an external `subscribe` command — it may
   *   attach a target and may create a pattern, but never rewrites the QoS
   *   of a pattern that already exists.  This is the additive mirror of the
   *   guard on {@link removeSubscription}: a controller that cannot silence
   *   the subclass's constructor-declared subscription must not be able to
   *   downgrade it either, and a QoS-2 entry re-SUBSCRIBEd at 0 is the same
   *   loss taken slowly — the application still believes delivery is
   *   exactly-once while the broker is free to drop.  false for the
   *   protected {@link subscribe} and for the `preStart` flush of the
   *   constructor's own subscriptions, which own the QoS and may change it.
   *   It also decides whether the registration is announced — see
   *   {@link announceIntroducedFilter}.  #783.
   */
  private registerSubscription(
    topic: string,
    options: { qos?: MqttQos; target?: ActorRef<MqttMessage<T>> },
    fromExternal: boolean,
  ): void {
    let entry = this.registry.get(topic);
    const introduced = entry === undefined;
    if (!entry) {
      entry = { qos: options.qos, deliverToSelf: false, targets: new Map() };
      this.registry.set(topic, entry);
    } else if (options.qos !== undefined && !fromExternal) {
      entry.qos = options.qos; // last-writer-wins among the actor's own calls
    }
    if (options.target) {
      this.attachTarget(entry, options.target, fromExternal ? 'external' : 'own');
      this.watchTarget(options.target, topic);
    } else {
      entry.deliverToSelf = true;
    }
    if (fromExternal && introduced) {
      this.announceIntroducedFilter(topic, entry.qos, options.target);
    } else if (fromExternal && options.qos !== undefined && this.effectiveQos(options.qos) !== this.effectiveQos(entry.qos)) {
      this.announceKeptQos(topic, options.qos, entry.qos);
    }
    if (this.connectionState === 'connected' && this.client) {
      this.brokerSubscribe(topic, entry.qos);
    }
  }

  /**
   * Record a fan-out target together with the {@link TargetOrigin} that decides
   * who may detach it again.
   *
   * `'own'` wins when both name the same ref, and the asymmetry is the point:
   * a controller mirroring a feed the subclass already declared must not
   * acquire the right to take the subclass's copy away by asking for it a
   * second time.  The reverse — the subclass declaring a ref a controller
   * attached earlier — is the subclass adopting it, which it may do.
   */
  private attachTarget(entry: SubscriptionEntry<T>, target: ActorRef<MqttMessage<T>>, origin: TargetOrigin): void {
    if (origin === 'own' || !entry.targets.has(target)) entry.targets.set(target, origin);
  }

  /**
   * Announce a broker-level topic filter an external `subscribe` command
   * introduced — one the actor did not already hold (#783).
   *
   * The wildcard fan-out this makes visible stays open by design: it is the
   * actor's advertised contract, and a holder of the ref can already publish
   * anywhere.  That answer is defensible precisely because an operator can
   * see it happen, which is what this record is for — a `#` nobody expected
   * is otherwise visible only in a heap dump.
   *
   * Both silences are as much of the contract as the record.  A *join* to a
   * filter already in the registry introduces no filter and no consumer set
   * that did not exist, and the subclass's own `subscribe()` is the operator's
   * own declaration, so announcing it would put a line in the log for every
   * actor that starts and bury the one line that means something.
   *
   * The join is silent because nothing was asked for, though — not because
   * nothing happened.  A join whose `qos` the guard kept out *did* ask for
   * something and did not get it, and {@link announceKeptQos} says so.  Nor is
   * a join a no-op at the broker: {@link registerSubscription} re-issues the
   * SUBSCRIBE while connected, and an MQTT re-SUBSCRIBE replays the filter's
   * retained messages (always on 3.1.1, on 5.0 unless `retainHandling` says
   * otherwise), so a join is observable at the actor as a retained replay to
   * `onMessage` and to every target.  Skipping the round-trip when the
   * effective QoS is unchanged would remove both the replay and the
   * round-trip; that is a behaviour change rather than a wording one, and is
   * not made here.
   *
   * Printed: the filter; the QoS the SUBSCRIBE actually carries, which is not
   * necessarily the command's (an existing entry keeps its own, an absent one
   * resolves to the actor's default); and enough of the destination to tell a
   * foreign ref from this actor's own `onMessage`, since which of the two it
   * is decides whether the feed is being mirrored to somebody else.  Not
   * printed: anything from a message.  One line per new filter must never
   * become one line per payload.
   *
   * Printing the filter itself is a decision rather than a default, because a
   * topic path really can carry a secret — ThingSpeak puts a channel's write
   * API key in the topic, and device-per-topic schemes routinely embed a
   * serial.  It is printed anyway on two grounds: a redacted filter would
   * make the record useless for the single question it exists to answer, and
   * this class already prints the same string verbatim at warn on both
   * broker-failure paths, so info adds no new class of disclosure.  What *is*
   * new is that a sender can now drive a log line on a success path at will,
   * which is what {@link sanitizeForSubscribeLog} answers.
   */
  private announceIntroducedFilter(topic: string, qos: MqttQos | undefined, target?: ActorRef<MqttMessage<T>>): void {
    const destination = target ? `actor '${sanitizeForSubscribeLog(target.path.toString())}'` : "this actor's own onMessage";
    this.log.info(
      'MqttActor: external subscribe introduced broker filter '
        + `'${sanitizeForSubscribeLog(topic)}' at QoS ${this.effectiveQos(qos)}, `
        + `delivering to ${destination}`,
    );
  }

  /**
   * Announce an external `subscribe` whose `qos` the actor kept out of a
   * pattern it already holds (#1510).
   *
   * The refusal is {@link registerSubscription}'s guard and is the right
   * behaviour; doing it in silence was not.  The command still produces a
   * broker SUBSCRIBE, so the sender observes a success at a QoS it did not ask
   * for, and a controller legitimately retuning a filter fails with no signal
   * anywhere — no record, no dead letter, nothing in the re-SUBSCRIBE it can
   * see.  Same ground as {@link announceIntroducedFilter}: the refusal is
   * defensible precisely because an operator can see it happen.
   *
   * Both numbers are the *effective* QoS — what the broker is given, after an
   * entry that named none resolves to the actor's default.  Comparing the
   * stored values instead would announce a refusal on a command that asked for
   * exactly what it got, which is the failure mode this record exists to
   * avoid: a record that reads as an observation and is not one.
   *
   * The filter is sanitized for the reason {@link sanitizeForSubscribeLog}
   * gives — it is sender-chosen text on a success path a sender can drive.
   */
  private announceKeptQos(topic: string, asked: MqttQos, kept: MqttQos | undefined): void {
    this.log.info(
      `MqttActor: external subscribe asked QoS ${this.effectiveQos(asked)} for filter `
        + `'${sanitizeForSubscribeLog(topic)}', which the actor already holds at QoS `
        + `${this.effectiveQos(kept)}; kept QoS ${this.effectiveQos(kept)}`,
    );
  }

  /**
   * @param fromExternal true for an external `unsubscribe` command — it may
   *   detach only what an external `subscribe` attached, whether it names the
   *   target or not, and never touches the actor's own `onMessage` delivery.
   *   A controller must not be able to silence the subclass's
   *   constructor-declared subscription, and clearing every target used to be
   *   exactly that whenever the subclass declared its subscription in the
   *   target form: the entry emptied, was deleted, and a broker UNSUBSCRIBE
   *   went out — after which a plain `subscribe` re-created the pattern at its
   *   own QoS, because {@link registerSubscription} guards a rewrite and not a
   *   creation.  Two messages from any holder of the ref, and the guarantee
   *   this pair of methods advertises was gone.  false for the protected
   *   `unsubscribe` — it owns the registry, so it drops the named target
   *   whatever its origin, or the own delivery when none is named.  #1510.
   */
  private removeSubscription(topic: string, target: ActorRef<MqttMessage<T>> | undefined, fromExternal: boolean): void {
    const entry = this.registry.get(topic);
    if (!entry) return;
    if (target) {
      if (!fromExternal || entry.targets.get(target) === 'external') {
        entry.targets.delete(target);
        this.unwatchTarget(target, topic);
      }
    } else if (fromExternal) {
      for (const [ref, origin] of [...entry.targets]) {
        if (origin !== 'external') continue;
        entry.targets.delete(ref);
        this.unwatchTarget(ref, topic);
      }
    } else {
      entry.deliverToSelf = false;
    }
    if (!entry.deliverToSelf && entry.targets.size === 0) {
      this.registry.delete(topic);
      this.brokerUnsubscribe(topic);
    }
  }

  /**
   * The base class prunes what {@link subscribeRef} registered; this actor keeps
   * its own per-pattern target registry, so it still has to hear about a death.
   */
  protected override onWatchedTerminated(signal: Terminated): void {
    this.removeTerminatedTarget(signal.actor);
  }

  private removeTerminatedTarget(ref: ActorRef): void {
    const key = ref.path.toString();
    const watchEntry = this.watched.get(key);
    if (!watchEntry) return;
    // The cell already dropped the watch on Terminated delivery — just
    // clean our own bookkeeping (no context.unwatch).
    this.watched.delete(key);
    this.silentTargets.forget(ref);
    for (const pattern of watchEntry.patterns) {
      const entry = this.registry.get(pattern);
      if (!entry) continue;
      for (const target of entry.targets.keys()) {
        if (target.path.toString() === key) {
          entry.targets.delete(target);
          break;
        }
      }
      if (!entry.deliverToSelf && entry.targets.size === 0) {
        this.registry.delete(pattern);
        this.brokerUnsubscribe(pattern);
      }
    }
  }

  private watchTarget(ref: ActorRef<MqttMessage<T>>, pattern: string): void {
    const key = ref.path.toString();
    let watchEntry = this.watched.get(key);
    if (!watchEntry) {
      watchEntry = { ref, patterns: new Set() };
      this.watched.set(key, watchEntry);
      this.context.watch(ref);
    }
    watchEntry.patterns.add(pattern);
  }

  private unwatchTarget(ref: ActorRef<MqttMessage<T>>, pattern: string): void {
    const key = ref.path.toString();
    const watchEntry = this.watched.get(key);
    if (!watchEntry) return;
    watchEntry.patterns.delete(pattern);
    if (watchEntry.patterns.size === 0) {
      this.watched.delete(key);
      this.context.unwatch(ref);
      this.silentTargets.forget(ref);
    }
  }

  /**
   * The QoS a SUBSCRIBE for a registry entry actually carries.
   *
   * Factored out so {@link announceIntroducedFilter} and the broker call
   * cannot drift apart: a record naming a QoS the SUBSCRIBE did not carry
   * would be worse than no record, since it reads as an observation.
   */
  private effectiveQos(qos: MqttQos | undefined): MqttQos {
    return qos ?? this.options.qos ?? 0;
  }

  private brokerSubscribe(topic: string, qos?: MqttQos): void {
    this.client?.subscribe(topic, { qos: this.effectiveQos(qos) }, (err) => {
      if (err) this.log.warn(`MqttActor: subscribe '${topic}' failed: ${err.message}`);
    });
  }

  private brokerUnsubscribe(topic: string): void {
    if (this.connectionState !== 'connected' || !this.client) return;
    this.client.unsubscribe(topic, undefined, (err) => {
      if (err) this.log.warn(`MqttActor: unsubscribe '${topic}' failed: ${err.message}`);
    });
  }

  /* ----------------------- BrokerActor plumbing ------------------ */

  override async preStart(): Promise<void> {
    // Context is attached before preStart; options resolve inside
    // super.preStart().  Flush constructor subscriptions into the
    // registry (idempotent) so connectImplementation applies them on connect.
    for (const pendingSub of this.pendingSubs) {
      this.registerSubscription(pendingSub.topic, { qos: pendingSub.qos, target: pendingSub.target }, false);
    }
    this._started = true;
    await super.preStart();
  }

  protected configKey(): string {
    return ConfigKeys.io.broker.mqtt.root;
  }

  protected builtInDefaultOptions(): Partial<MqttOptionsType> {
    return {
      qos: 0,
      cleanSession: true,
      keepAlive: 60,
      acknowledgment: DEFAULT_BROKER_ACKNOWLEDGMENT_MODE,
      acknowledgmentTimeoutMs: DEFAULT_BROKER_ACKNOWLEDGMENT_TIMEOUT_MS,
    };
  }

  protected readOptionsFromConfig(config: Config): Partial<MqttOptionsType> {
    return readMqttOptionsFromConfig(config);
  }

  protected override retiredLeaves(): RetiredLeaves {
    return RETIRED_MQTT_LEAVES;
  }

  protected requiredOptions(): ReadonlyArray<keyof MqttOptionsType> {
    return ['brokerUrl'];
  }
  protected override optionsValidator(): MqttOptionsValidator {
    return new MqttOptionsValidator();
  }
  protected endpointLabel(): string {
    return this.options.brokerUrl ?? '<unknown>';
  }

  /** @internal Test seam — override to inject a fake mqtt module. */
  protected mqttModule(): Promise<MqttModuleLike> {
    return mqttLazy.get();
  }

  protected async connectImplementation(): Promise<void> {
    const mqtt = await this.mqttModule();
    const connectOptions: MqttConnectOptions = {
      clientId: this.options.clientId,
      username: this.options.credentials?.username,
      password: this.options.credentials?.password,
      clean: this.options.cleanSession,
      keepalive: this.options.keepAlive,
      protocolVersion: this.options.protocolVersion ?? 4,
      // mqtt.js hands its connect options straight to `tls.connect` for the
      // `mqtts` / `wss` transports, so the certificate material sits flat
      // beside the protocol fields rather than under a `tls` key (#743).
      ...(toBrokerDriverTls(this.options.tls) ?? {}),
    };
    if (this.options.will) {
      connectOptions.will = {
        topic: this.options.will.topic,
        payload: this.options.will.payload,
        qos: this.options.will.qos ?? 0,
        retain: this.options.will.retain ?? false,
      };
    }
    return new Promise<void>((resolve, reject) => {
      const client = mqtt.connect(this.options.brokerUrl!, connectOptions);
      let done = false;
      let down = false;
      // mqtt.js can fire 'error' then 'close' for one drop — collapse them.
      const onDown = (cause: Error): void => {
        if (down) return;
        down = true;
        this.self.tell(mqttDisconnectedSignal(cause));
        this.handleConnectionLost(cause);
      };
      // Withhold the acknowledgment of a message that was not processed, and
      // make the broker redeliver it: a connection that ends without the
      // PUBACK is what MQTT redelivers on.  The forced `end` keeps mqtt.js
      // from sending anything more on this connection.
      const abandonForRedelivery = (cause: Error): void => {
        this.log.warn(
          `MqttActor: an inbound message was not processed (${cause.message}) — dropping the connection `
            + 'without acknowledging it, so the broker redelivers it',
        );
        try {
          client.end(true);
        } catch {
          /* already closing */
        }
        onDown(cause);
      };
      client.once('connect', () => {
        if (done) return;
        done = true;
        client.removeAllListeners('error');
        this.client = client;
        const acknowledgment = this.options.acknowledgment ?? DEFAULT_BROKER_ACKNOWLEDGMENT_MODE;
        const acknowledgmentTimeoutMs = this.options.acknowledgmentTimeoutMs ?? DEFAULT_BROKER_ACKNOWLEDGMENT_TIMEOUT_MS;
        this.acknowledgments = new BrokerAcknowledgmentTracker(acknowledgment, acknowledgmentTimeoutMs, this.silentTargets);
        const awaitsProcessing = acknowledgment === 'on-reply';
        // mqtt.js emits `message` and then hands the same packet object to
        // `handleMessage` in the same synchronous turn, so the packet is the
        // key that joins the two.
        const acknowledgmentsByPacket = new WeakMap<object, PendingInboundAcknowledgment>();
        client.on('message', (topic, payload, packet) => {
          // No user code on the mqtt.js loop: wrap into a lazily-decoding
          // payload and hand the message to our own mailbox.
          const qos = (packet?.qos ?? 0) as MqttQos;
          let inboundAcknowledgment: PendingInboundAcknowledgment | undefined;
          if (awaitsProcessing) {
            inboundAcknowledgment = new PendingInboundAcknowledgment(
              qos,
              topic,
              acknowledgmentTimeoutMs,
              this.system.scheduler,
              this.inboundAcknowledgments,
              (cause) => abandonForRedelivery(cause),
              (cause) =>
                this.log.warn(
                  `MqttActor: a QoS 0 message on '${topic}' was not processed (${cause.message}) — ` + 'QoS 0 has no redelivery',
                ),
            );
            if (packet) acknowledgmentsByPacket.set(packet, inboundAcknowledgment);
          }
          this.self.tell(
            mqttInboundSignal<T>(
              {
                topic,
                payload: new MqttPayload<T>(payload, this.codec(), topic),
                qos,
                retain: packet?.retain ?? false,
                userProperties: packet?.properties?.userProperties,
                reasonCode: packet?.properties?.reasonCode,
              },
              inboundAcknowledgment,
            ),
          );
        });
        if (awaitsProcessing) {
          // mqtt.js sends the PUBACK (QoS 1) / PUBCOMP (QoS 2) only once this
          // calls back, and reads no further packet before it does — the
          // hook its documentation offers for exactly this.  A message with
          // no acknowledgment of ours is released at once.
          client.handleMessage = (packet, callback): void => {
            const pending = acknowledgmentsByPacket.get(packet);
            if (pending === undefined) {
              callback();
              return;
            }
            pending.attach(() => callback());
          };
        }
        client.on('error', (e) => onDown(e));
        client.on('close', () => onDown(new Error('mqtt connection closed')));
        // (Re)apply the whole registry on every (re)connect — this is
        // what makes runtime subscriptions survive reconnects and
        // subscribe-while-disconnected land on the broker.
        for (const [pattern, entry] of this.registry) {
          this.brokerSubscribe(pattern, entry.qos);
        }
        this.self.tell(mqttConnectedSignal());
        resolve();
      });
      client.once('error', (e: Error) => {
        if (done) return;
        done = true;
        try {
          client.end(true);
        } catch {
          /* ignore */
        }
        reject(e);
      });
    });
  }

  protected async disconnectImplementation(): Promise<void> {
    // Nothing outstanding can be acknowledged any more: the connection the
    // PUBACK would have travelled on is going, and the broker redelivers what
    // it never saw acknowledged.
    for (const pending of [...this.inboundAcknowledgments]) pending.cancel();
    this.acknowledgments?.cancelAll('MqttActor: disconnecting before the target replied');
    this.acknowledgments = null;
    if (!this.client) return;
    const client = this.client;
    this.client = null;
    return new Promise<void>((resolve) => {
      client.removeAllListeners();
      client.end(false, {}, () => resolve());
      setTimeout(resolve, 1_000);
    });
  }

  protected async dispatchOutgoing(env: OutboundEnvelope<MqttPublish>): Promise<void> {
    if (!this.client) throw new Error('MqttActor: not connected');
    const payload = env.payload;
    const qos = payload.qos ?? this.options.qos ?? 0;
    const retain = payload.retain ?? false;
    const protocolVersion = this.options.protocolVersion ?? 4;
    const publishOptions: MqttPubOpts = { qos, retain };
    const properties = buildPublishProperties(payload, protocolVersion);
    if (properties) publishOptions.properties = properties;
    return new Promise<void>((resolve, reject) => {
      this.client!.publish(payload.topic, payload.payload as string | Uint8Array, publishOptions, (err) => {
        err ? reject(err) : resolve();
      });
    });
  }
}

/* ---------------------------- HOCON readers ---------------------------- */

/**
 * The camelCase spellings MQTT's own leaves had before #1443, mapped to the
 * leaves that replaced them — see `BrokerActor.retiredLeaves`.
 */
const RETIRED_MQTT_LEAVES: RetiredLeaves = {
  brokerUrl: 'broker-url',
  clientId: 'client-id',
  cleanSession: 'clean-session',
  keepAlive: 'keep-alive',
  protocolVersion: 'protocol-version',
};

/** The will and the credentials as the options carry them. */
type MqttWill = NonNullable<MqttOptionsType['will']>;
type MqttCredentialsOptions = NonNullable<MqttOptionsType['credentials']>;

/**
 * Read the `actor-ts.io.broker.mqtt` block off the system config, at the full
 * paths `keys` holds; the reconnect / breaker / buffer leaves are
 * `BrokerActor`'s, and the `acknowledgment` pair is read by the shared
 * `readBrokerAcknowledgmentOptionsFromConfig`.  An unset leaf is omitted.  `keep-alive` is a duration in
 * whole seconds — see {@link readWholeSeconds}.  Value validation
 * (`protocol-version` ∈ {4, 5} and the rest) is `MqttOptionsValidator`'s, on
 * the merged options.  `codec` is a pair of functions and `tls` certificate
 * material, so neither has a leaf.
 */
export function readMqttOptionsFromConfig(
  config: Config,
  keys: typeof ConfigKeys.io.broker.mqtt = ConfigKeys.io.broker.mqtt,
): Partial<MqttOptionsType> {
  const out: { -readonly [K in keyof MqttOptionsType]?: MqttOptionsType[K] } = {};
  if (config.hasPath(keys.brokerUrl)) out.brokerUrl = config.getString(keys.brokerUrl);
  if (config.hasPath(keys.clientId)) out.clientId = config.getString(keys.clientId);
  if (config.hasPath(keys.credentials.root)) out.credentials = readCredentialsFromConfig(config, keys.credentials);
  if (config.hasPath(keys.qos)) out.qos = config.getInt(keys.qos) as MqttQos;
  if (config.hasPath(keys.will.root)) out.will = readWillFromConfig(config, keys.will);
  if (config.hasPath(keys.cleanSession)) out.cleanSession = config.getBoolean(keys.cleanSession);
  if (config.hasPath(keys.keepAlive)) out.keepAlive = readWholeSeconds(config, keys.keepAlive);
  if (config.hasPath(keys.protocolVersion)) out.protocolVersion = config.getInt(keys.protocolVersion) as 4 | 5;
  return { ...out, ...readBrokerAcknowledgmentOptionsFromConfig(config, keys) };
}

/**
 * Read `path` as a duration in **whole seconds**, the unit MQTT carries
 * keep-alive in on the wire.  `30s` is 30.  A value that is not a whole number
 * of seconds is refused naming the key — `1500ms`, and just as much a bare
 * `30`, which HOCON reads as thirty *milliseconds*: turning it into 0 or 1
 * would answer a different question than the one written.  `0` switches
 * keep-alive off, as it does in code.
 */
function readWholeSeconds(config: Config, path: string): number {
  const milliseconds = config.getDuration(path);
  if (milliseconds % 1000 !== 0) {
    throw new ConfigError(
      `${path} = ${milliseconds} ms is not a whole number of seconds — MQTT carries its keep-alive in `
        + 'seconds, so write a duration of whole seconds (keep-alive = 30s).  A bare number is read as '
        + 'milliseconds.',
    );
  }
  return milliseconds / 1000;
}

/** Read `credentials { … }`, omitting an unset leaf. */
function readCredentialsFromConfig(
  config: Config,
  credentialsKeys: typeof ConfigKeys.io.broker.mqtt.credentials,
): MqttCredentialsOptions {
  const credentials: { -readonly [K in keyof MqttCredentialsOptions]: MqttCredentialsOptions[K] } = {};
  if (config.hasPath(credentialsKeys.username)) credentials.username = config.getString(credentialsKeys.username);
  if (config.hasPath(credentialsKeys.password)) credentials.password = config.getString(credentialsKeys.password);
  return credentials;
}

/**
 * Read a `will { … }` block.
 *
 * A free function rather than four lines inside the reader because the block
 * is the one place it has to *reconstruct* a value instead of copying leaves
 * across: `mergeOptions` is a shallow spread, so whatever comes back here
 * replaces the whole `will` object underneath it.  That is why `payload` falls
 * back to `''` rather than staying unset — `MqttOptionsType['will']` types both
 * `topic` and `payload` as required, and a half-built object would satisfy the
 * compiler only through the cast this function exists to avoid.  `qos` and
 * `retain` are optional and omitted when unset.
 *
 * **`payload` is string-only from HOCON.**  The field is `Uint8Array | string`
 * and a config file can supply only the string arm; a binary will stays
 * code-only rather than acquiring a base64 spelling this project has no
 * precedent for.  An *absent* payload reads as the empty one, which is a
 * legal MQTT will (a zero-length payload is how a retained will is cleared) —
 * so unlike `topic` it needs no validator rule.
 */
function readWillFromConfig(config: Config, willKeys: typeof ConfigKeys.io.broker.mqtt.will): MqttWill {
  const will: { -readonly [K in keyof MqttWill]: MqttWill[K] } = {
    // Empty rather than absent, and MqttOptionsValidator rejects it: the
    // MQTT spec forbids a zero-length topic name, so `will { qos = 1 }` with
    // no topic is a configuration mistake that should surface at startup
    // rather than as a will the broker refuses on CONNECT.
    topic: config.hasPath(willKeys.topic) ? config.getString(willKeys.topic) : '',
    payload: config.hasPath(willKeys.payload) ? config.getString(willKeys.payload) : '',
  };
  if (config.hasPath(willKeys.qos)) will.qos = config.getInt(willKeys.qos) as MqttQos;
  if (config.hasPath(willKeys.retain)) will.retain = config.getBoolean(willKeys.retain);
  return will;
}

/* --------------------------- MQTT 5.0 helpers -------------------------- */

/**
 * Build the mqtt-packet `properties` object for an outbound publish,
 * or `undefined` if there's nothing v5-specific to attach.  Pure
 * function — testable without a real broker or mqtt.js install.
 *
 * `protocolVersion < 5` always returns undefined: the 3.1.1 wire
 * format has no slot for user properties, so we drop them rather than
 * letting them leak into the publish callsite.
 */
export function buildPublishProperties(
  p: MqttPublish,
  protocolVersion: 4 | 5,
): { userProperties?: MqttUserProperties } | undefined {
  if (protocolVersion < 5) return undefined;
  if (!p.userProperties) return undefined;
  const keys = Object.keys(p.userProperties);
  if (keys.length === 0) return undefined;
  return { userProperties: p.userProperties };
}

/* ------------------------ subscribe-advisory rendering ----------------- */

/**
 * Any C0/C1 control character, plus the Unicode line and paragraph separators
 * — the set that must never reach a log line verbatim.
 *
 * The regex *is* the rule, so it stays beside the only function that applies
 * it.  CR and LF are the ones that matter: a logger writes one line per
 * record, so a value carrying either forges further lines that read exactly
 * like genuine ones.  The rest of the control range is in because none of it
 * belongs in a diagnostic value, and U+2028/U+2029 because enough log
 * processors treat those as line breaks too.
 */
const LOG_UNSAFE_CHARACTERS = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/g;

/**
 * Clip and escape a value an external caller controls, before it reaches the
 * advisory {@link MqttActor} writes for a newly introduced topic filter.
 *
 * Both of that record's variable fields qualify.  The topic filter is
 * verbatim from the `subscribe` command, and a fan-out target's path comes
 * off the wire whenever the ref is a remote one — neither is this process's
 * own text, and both are printed on a success path a sender can drive at
 * will.
 *
 * Escaped rather than dropped, for the reason the filter is printed at all:
 * the value *is* the diagnostic, and a sender that put a newline in a topic
 * filter has told an operator something worth seeing in escaped form.
 *
 * The same shape as `sanitizeWireKindForLog` in the cluster transport, and
 * deliberately a second small copy rather than an import: `src/io/` does not
 * depend on `src/cluster/`, and a shared `src/util/` helper is worth
 * extracting once a third subsystem needs one — two is not yet a pattern.
 */
function sanitizeForSubscribeLog(value: string): string {
  const clipped =
    value.length > MQTT_LOGGED_SUBSCRIBE_FIELD_MAX_CHARACTERS
      ? `${value.slice(0, MQTT_LOGGED_SUBSCRIBE_FIELD_MAX_CHARACTERS)}…`
      : value;
  return clipped.replace(LOG_UNSAFE_CHARACTERS, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/* --------------------------- MQTT topic match -------------------------- */

/** Standard MQTT pattern match: `+` matches one segment, `#` matches the rest. */
export function matchesMqttPattern(pattern: string, topic: string): boolean {
  const ps = pattern.split('/');
  const ts = topic.split('/');
  for (let i = 0; i < ps.length; i++) {
    const patternSegment = ps[i]!;
    if (patternSegment === '#') return true;
    if (i >= ts.length) return false;
    if (patternSegment === '+') continue;
    if (patternSegment !== ts[i]) return false;
  }
  return ps.length === ts.length;
}

/* ------------------------ inbound acknowledgment ----------------------- */

/**
 * The acknowledgment of one inbound message under `acknowledgment:
 * 'on-reply'` (#977) — settled once, by whichever comes first of the actor
 * finishing with the message, a failure, the deadline and a teardown.
 *
 * `attach` receives mqtt.js's `handleMessage` callback, which is what sends
 * the PUBACK / PUBCOMP and lets the next packet in.  An acknowledged message
 * releases it.  A failed one does not — the connection is dropped instead, so
 * the broker redelivers — except at QoS 0, where there is nothing to
 * redeliver and holding the callback would only stall the connection.
 */
class PendingInboundAcknowledgment implements MqttInboundAcknowledgment {
  private state: 'pending' | 'acknowledged' | 'failed' = 'pending';
  private release: (() => void) | null = null;
  private readonly deadline: Cancellable;

  constructor(
    private readonly qos: MqttQos,
    topic: string,
    timeoutMs: number,
    scheduler: Scheduler,
    private readonly registry: Set<PendingInboundAcknowledgment>,
    private readonly onRedeliverableFailure: (cause: Error) => void,
    private readonly onUnrecoverableFailure: (cause: Error) => void,
  ) {
    registry.add(this);
    this.deadline = scheduler.scheduleOnceFunction(timeoutMs, () =>
      this.fail(new Error(`the message on '${topic}' was not processed within ${timeoutMs} ms`)),
    );
  }

  /** Hand over mqtt.js's callback; run now if the outcome already allows it. */
  attach(release: () => void): void {
    if (this.state === 'acknowledged' || (this.state === 'failed' && this.qos === 0)) {
      release();
      return;
    }
    if (this.state === 'pending') this.release = release;
  }

  acknowledge(): void {
    if (!this.settle('acknowledged')) return;
    this.release?.();
  }

  fail(cause: Error): void {
    if (!this.settle('failed')) return;
    if (this.qos === 0) {
      this.onUnrecoverableFailure(cause);
      this.release?.();
      return;
    }
    this.onRedeliverableFailure(cause);
  }

  /** The connection is gone: settle silently, releasing nothing. */
  cancel(): void {
    this.settle('failed');
  }

  private settle(outcome: 'acknowledged' | 'failed'): boolean {
    if (this.state !== 'pending') return false;
    this.state = outcome;
    this.deadline.cancel();
    this.registry.delete(this);
    return true;
  }
}

/* ----------------------------- peer-dep shapes -------------------------- */

type MqttConnectOptions = {
  clientId?: string;
  username?: string;
  password?: string;
  clean?: boolean;
  keepalive?: number;
  /** mqtt.js: 4 (3.1.1), 5 (5.0).  We allow 4 and 5. */
  protocolVersion?: 4 | 5;
  will?: { topic: string; payload: Uint8Array | string; qos: MqttQos; retain: boolean };
  ca?: string | Uint8Array;
  cert?: string | Uint8Array;
  key?: string | Uint8Array;
  rejectUnauthorized?: boolean;
  servername?: string;
};

type MqttPubOpts = {
  qos: MqttQos;
  retain: boolean;
  /** mqtt-packet v5 properties — attached only when protocolVersion=5. */
  properties?: { userProperties?: MqttUserProperties };
};

/**
 * Inbound packet shape read off mqtt.js.  v5 nests user properties +
 * reason codes under `properties`; absent on 3.1.1.  Exported as a test
 * seam so a fake client can build the same shape.
 */
export type MqttInboundPacketLike = {
  qos?: number;
  retain?: boolean;
  properties?: {
    userProperties?: MqttUserProperties;
    reasonCode?: number;
  };
};

/**
 * Minimal surface of the mqtt.js client we rely on.  Exported as a test
 * seam so subclasses overriding {@link MqttActor.mqttModule} can satisfy
 * the same shape without the real peer-dep.
 */
export interface MqttClientLike {
  on(event: 'message', listener: (topic: string, payload: Uint8Array, packet?: MqttInboundPacketLike) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  on(event: 'close', listener: () => void): void;
  once(event: 'connect', listener: () => void): void;
  once(event: 'error', listener: (err: Error) => void): void;
  removeAllListeners(event?: string): void;
  publish(topic: string, payload: string | Uint8Array, options: MqttPubOpts, callback?: (err?: Error) => void): void;
  subscribe(topic: string, options: { qos: MqttQos }, callback?: (err?: Error) => void): void;
  unsubscribe(topic: string, options: undefined, callback?: (err?: Error) => void): void;
  end(force?: boolean, options?: object, callback?: () => void): void;
  /**
   * mqtt.js's per-message hook: it sends the PUBACK of a QoS 1 message (the
   * PUBCOMP of a QoS 2 one) and reads the next packet only once `callback`
   * runs.  Assigned by the actor under `acknowledgment: 'on-reply'` (#977).
   * mqtt.js has no `manualAcks` switch; overriding this is how it defers an
   * acknowledgment.
   */
  handleMessage?: (packet: MqttInboundPacketLike, callback: (error?: Error) => void) => void;
}

/** The `mqtt` module surface we use.  Exported as a test seam. */
export interface MqttModuleLike {
  connect(url: string, options?: MqttConnectOptions): MqttClientLike;
}

const mqttLazy: Lazy<Promise<MqttModuleLike>> = Lazy.of(() => lazyImportModule<MqttModuleLike>('mqtt', { context: 'MqttActor' }));
