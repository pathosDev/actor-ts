import { describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../../../src/ActorSystemOptions.js';
import { Actor } from '../../../../../src/Actor.js';
import { LogLevel, NoopLogger } from '../../../../../src/Logger.js';
import type { ActorRef } from '../../../../../src/ActorRef.js';
import {
  MqttActor,
  buildPublishProperties,
  matchesMqttPattern,
  type MqttClientLike,
  type MqttInboundPacketLike,
  type MqttModuleLike,
  type MqttPublish,
} from '../../../../../src/io/broker/MqttActor.js';
import { MqttOptions, type MqttOptionsType } from '../../../../../src/io/broker/MqttOptions.js';
import type { MqttDecodeError } from '../../../../../src/io/broker/MqttCodec.js';
import type { MqttMessage, MqttQos, MqttRef } from '../../../../../src/io/broker/MqttMessages.js';
import { MetricsExtensionId } from '../../../../../src/metrics/MetricsExtension.js';
import type { MetricsRegistry } from '../../../../../src/metrics/Metrics.js';
import { DeadLetter } from '../../../../../src/SystemMessages.js';
import { TestKit } from '../../../../../src/testkit/TestKit.js';
import { TestKitOptions } from '../../../../../src/testkit/TestKitOptions.js';
import { ManualScheduler } from '../../../../../src/testkit/ManualScheduler.js';
import { awaitCondition, sleep } from '../../../../util/AwaitCondition.js';
import { RecordingLogger, type RecordedLog } from '../../../../util/RecordingLogger.js';
import { acknowledgeDelivery, negativelyAcknowledgeDelivery } from '../../../../../src/io/broker/BrokerAcknowledgment.js';

const enc = new TextEncoder();

/**
 * The window in which one *too many* of something shows up.
 *
 * Several assertions here are exact — `toHaveLength(1)`, `toEqual([…])` — and a
 * poll returns on the arrival that reaches the number, so it can only ever see
 * the lower half of such a claim.  Polling `>=` and then holding still for this
 * long is what restores the upper half.
 */
const SETTLE_MS = 20;

/* ----------------------- matchesMqttPattern ------------------------ */

describe('matchesMqttPattern', () => {
  test('exact-match topics', () => {
    expect(matchesMqttPattern('a/b', 'a/b')).toBe(true);
    expect(matchesMqttPattern('a/b', 'a/c')).toBe(false);
    expect(matchesMqttPattern('a/b', 'a/b/c')).toBe(false);
  });

  test('+ wildcard matches a single segment', () => {
    expect(matchesMqttPattern('a/+/c', 'a/x/c')).toBe(true);
    expect(matchesMqttPattern('a/+/c', 'a/c')).toBe(false);
    expect(matchesMqttPattern('a/+/c', 'a/x/y/c')).toBe(false);
    expect(matchesMqttPattern('+/+', 'x/y')).toBe(true);
  });

  test('# wildcard matches the remaining segments', () => {
    expect(matchesMqttPattern('a/#', 'a/b/c/d')).toBe(true);
    expect(matchesMqttPattern('a/#', 'a')).toBe(true);
    expect(matchesMqttPattern('#', 'anything/at/all')).toBe(true);
  });
});

/* --------------------------- fake mqtt client ----------------------- */

class FakeMqttClient implements MqttClientLike {
  readonly subscribes: Array<{ topic: string; qos: number }> = [];
  readonly unsubscribes: string[] = [];
  readonly publishes: Array<{ topic: string; payload: string | Uint8Array; qos: number; retain: boolean }> = [];

  private messageListeners: Array<(t: string, publish: Uint8Array, pk?: MqttInboundPacketLike) => void> = [];
  private closeListeners: Array<() => void> = [];
  private errorListeners: Array<(e: Error) => void> = [];
  private connectListeners: Array<() => void> = [];
  private connectErrorListeners: Array<(e: Error) => void> = [];

  on(event: 'message' | 'error' | 'close', listener: (...args: never[]) => void): void {
    if (event === 'message') this.messageListeners.push(listener as never);
    else if (event === 'close') this.closeListeners.push(listener as never);
    else this.errorListeners.push(listener as never);
  }
  once(event: 'connect' | 'error', listener: (...args: never[]) => void): void {
    if (event === 'connect') this.connectListeners.push(listener as never);
    else this.connectErrorListeners.push(listener as never);
  }
  removeAllListeners(event?: string): void {
    if (event === 'error' || event === undefined) {
      this.errorListeners = [];
      this.connectErrorListeners = [];
    }
    if (event === undefined) {
      this.messageListeners = [];
      this.closeListeners = [];
      this.connectListeners = [];
    }
  }
  publish(
    topic: string,
    payload: string | Uint8Array,
    options: { qos: MqttQos; retain: boolean },
    callback?: (err?: Error) => void,
  ): void {
    this.publishes.push({ topic, payload, qos: options.qos, retain: options.retain });
    callback?.();
  }
  subscribe(topic: string, options: { qos: MqttQos }, callback?: (err?: Error) => void): void {
    this.subscribes.push({ topic, qos: options.qos });
    callback?.();
  }
  unsubscribe(topic: string, _options: undefined, callback?: (err?: Error) => void): void {
    this.unsubscribes.push(topic);
    callback?.();
  }
  end(force?: boolean, _options?: object, callback?: () => void): void {
    if (force) this.endedForcefully = true;
    callback?.();
  }

  /** Set by the actor under `acknowledgment: 'on-reply'` — mqtt.js's per-message hook. */
  handleMessage?: (packet: MqttInboundPacketLike, callback: (error?: Error) => void) => void;
  /** Packets whose `handleMessage` callback ran — i.e. whose PUBACK mqtt.js would now send. */
  readonly released: MqttInboundPacketLike[] = [];
  /** Whether the actor ended this client with `force` — how it withholds a PUBACK for good. */
  endedForcefully = false;

  /**
   * Deliver a PUBLISH the way mqtt.js does: `message` first, then the same
   * packet through `handleMessage`, whose callback is what sends the PUBACK.
   * The prototype's `handleMessage` calls back at once.
   */
  firePublish(topic: string, payload: Uint8Array, packet: MqttInboundPacketLike): void {
    this.fireMessage(topic, payload, packet);
    const hook = this.handleMessage ?? ((_packet, callback): void => callback());
    hook(packet, () => {
      this.released.push(packet);
    });
  }

  /**
   * The second half of {@link firePublish} on its own, for a packet whose
   * `message` was fired earlier: mqtt.js never hands a packet over this late,
   * but `attach` has a branch for exactly that case.
   */
  handOverLate(packet: MqttInboundPacketLike): void {
    if (!this.handleMessage) throw new Error('fake mqtt client: no handleMessage hook installed');
    this.handleMessage(packet, () => {
      this.released.push(packet);
    });
  }

  fireConnect(): void {
    for (const listener of [...this.connectListeners]) listener();
  }
  fireMessage(topic: string, payload: Uint8Array, packet?: MqttInboundPacketLike): void {
    for (const listener of [...this.messageListeners]) listener(topic, payload, packet);
  }
  fireClose(): void {
    for (const listener of [...this.closeListeners]) listener();
  }
}

class FakeMqttModule {
  readonly clients: FakeMqttClient[] = [];
  autoConnect = true;
  connect(_url: string, _options?: unknown): FakeMqttClient {
    const client = new FakeMqttClient();
    this.clients.push(client);
    if (this.autoConnect) setTimeout(() => client.fireConnect(), 0);
    return client;
  }
  last(): FakeMqttClient {
    return this.clients[this.clients.length - 1]!;
  }
}

/* --------------------------- test actor ----------------------------- */

type TestActorOpts<T> = {
  options?: MqttOptions;
  module?: FakeMqttModule;
  ctorSubs?: Array<{ topic: string; qos?: MqttQos; target?: ActorRef<MqttMessage<T>> }>;
};

class TestMqttActor<T = unknown, TSelf = never> extends MqttActor<T, TSelf> {
  readonly module: FakeMqttModule;
  readonly inbound: MqttMessage<T>[] = [];
  readonly selfMessages: TSelf[] = [];
  readonly decodeErrors: Array<{ error: MqttDecodeError; message: MqttMessage<T> }> = [];
  connectedCount = 0;
  disconnectedCount = 0;

  constructor(options: TestActorOpts<T> = {}) {
    super(options.options ?? MqttOptions.create());
    this.module = options.module ?? new FakeMqttModule();
    for (const s of options.ctorSubs ?? []) this.subscribe(s.topic, { qos: s.qos, target: s.target });
  }

  protected override mqttModule(): Promise<MqttModuleLike> {
    return Promise.resolve(this.module as unknown as MqttModuleLike);
  }

  override onMessage(message: MqttMessage<T>): void | Promise<void> {
    this.startedCount++;
    // Touch entity() so a malformed payload surfaces to onInvalidMessage.
    if (this.decodeOnReceive) message.payload.entity();
    if (this.failOnReceive) throw new Error('handler failed');
    if (this.gate !== null)
      return this.gate.then(() => {
        this.inbound.push(message);
      });
    this.inbound.push(message);
  }
  decodeOnReceive = false;
  /** Make `onMessage` throw — an ordinary failure, not a decode error. */
  failOnReceive = false;
  /** Hold `onMessage` until this settles — a handler still processing. */
  gate: Promise<void> | null = null;
  /** `onMessage` calls begun, gated or not — how a test knows the handler is running. */
  startedCount = 0;
  /** Make `onInvalidMessage` rethrow — a handler that declines to absorb the decode error. */
  rethrowInvalid = false;

  protected override onConnected(): void {
    this.connectedCount++;
  }
  protected override onDisconnected(): void {
    this.disconnectedCount++;
  }
  protected override onInvalidMessage(error: MqttDecodeError, message: MqttMessage<T>): void {
    this.decodeErrors.push({ error, message });
    if (this.rethrowInvalid) throw error;
  }
  protected override onSelfMessage(message: TSelf): void {
    this.selfMessages.push(message);
  }

  // Public test wrappers for the protected API.
  doSubscribe(topic: string, options?: { qos?: MqttQos; target?: ActorRef<MqttMessage<T>> }): void {
    this.subscribe(topic, options);
  }
  doUnsubscribe(topic: string, options?: { target?: ActorRef<MqttMessage<T>> }): void {
    this.unsubscribe(topic, options);
  }
  doPublish(topic: string, payload: unknown, options?: { qos?: MqttQos; retain?: boolean }): boolean {
    return (this.publish as (t: string, publish: unknown, o?: unknown) => boolean)(topic, payload, options);
  }
  encodeEntity(value: unknown): Uint8Array {
    return this.codec().encode(value);
  }
  get resolvedOptions(): MqttOptionsType {
    return this.options;
  }
}

let sysCounter = 0;
function makeSystem(): ActorSystem {
  const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  return ActorSystem.create(`mqtt-unit-${++sysCounter}`, sysOptions);
}

/**
 * The same system with the log kept instead of thrown away.
 *
 * An explicit `logger` is used verbatim by `ActorSystem` — no level filter is
 * layered over it — so the recorder sees every record the actor emits, and
 * `RecordingLogger` defaults to `LogLevel.Debug`, which is what lets an *info*
 * record through `DisplayNameLogger`'s own level check.
 */
function makeLoggingSystem(): { sys: ActorSystem; log: RecordingLogger } {
  const log = new RecordingLogger();
  const sysOptions = ActorSystemOptions.create().withLogger(log);
  return { sys: ActorSystem.create(`mqtt-unit-${++sysCounter}`, sysOptions), log };
}

/** The external-subscribe advisories only; a real system logs other things too. */
const subscribeAdvisories = (log: RecordingLogger): RecordedLog[] =>
  log.records.filter((r) => r.level === 'info' && r.message.includes('external subscribe'));

async function boot<T, TSelf>(sys: ActorSystem, actor: TestMqttActor<T, TSelf>, name = 'mqtt'): Promise<MqttRef<T, TSelf>> {
  const ref = sys.spawn(() => actor, name);
  // `connectedCount` is the *last* thing a connect produces, which is what makes
  // it the right thing to wait on: `connectImplementation` replays the whole
  // subscription registry onto the fresh client and only then tells itself
  // `mqtt-connected`, so a bumped counter means the subscribes the callers
  // assert on have already been issued — and, because the signal is handled
  // after `preStart` returns, that the state machine reads `connected` too.
  await awaitCondition(() => actor.connectedCount >= 1, {
    timeoutMs: 4_000,
    label: `${name}: preStart connected and applied its subscriptions`,
  });
  return ref as MqttRef<T, TSelf>;
}

/** Collects fanned-out MqttMessages for external-target assertions. */
class InboxActor<T> extends Actor<MqttMessage<T>> {
  readonly received: MqttMessage<T>[] = [];
  override onReceive(m: MqttMessage<T>): void {
    this.received.push(m);
  }
}

/* --------------------------- construction --------------------------- */

describe('MqttActor construction', () => {
  test('constructing an actor does not pull in the mqtt peer-dep', () => {
    const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://localhost');
    const actor = new TestMqttActor({ options: mqttOptions });
    expect(actor).toBeInstanceOf(MqttActor);
  });
});

/* ------------------------ pending-sub flush ------------------------- */

describe('MqttActor subscription flush + defaults', () => {
  test('constructor subscribe is applied to the broker on connect with defaultQos', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withQos(1);
      const actor = new TestMqttActor({
        options: mqttOptions,
        ctorSubs: [{ topic: 'a/+' }],
      });
      await boot(sys, actor);
      expect(actor.module.last().subscribes).toEqual([{ topic: 'a/+', qos: 1 }]);
    } finally {
      await sys.terminate();
    }
  });

  test('per-subscription qos overrides defaultQos', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withQos(0);
      const actor = new TestMqttActor({
        options: mqttOptions,
        ctorSubs: [{ topic: 'a/#', qos: 2 }],
      });
      await boot(sys, actor);
      expect(actor.module.last().subscribes).toEqual([{ topic: 'a/#', qos: 2 }]);
    } finally {
      await sys.terminate();
    }
  });
});

/* --------------------------- inbound routing ------------------------ */

describe('MqttActor inbound routing', () => {
  test('own subscription delivers a wrapped, decodable payload to onMessage', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor<{ v: number }>({
        options: mqttOptions,
        ctorSubs: [{ topic: 'sensors/+/temp' }],
      });
      await boot(sys, actor);
      actor.module.last().fireMessage('sensors/1/temp', enc.encode('{"v":21}'));
      await awaitCondition(() => actor.inbound.length >= 1, {
        timeoutMs: 4_000,
        label: 'the inbound message reached onMessage',
      });
      await sleep(SETTLE_MS); // the exact-count half of the claim; see SETTLE_MS
      expect(actor.inbound).toHaveLength(1);
      expect(actor.inbound[0]!.topic).toBe('sensors/1/temp');
      const decoded = actor.inbound[0]!.payload.entity();
      expect(decoded).toEqual({ v: 21 });
    } finally {
      await sys.terminate();
    }
  });

  test('external target receives the message; overlapping patterns dedupe', async () => {
    const sys = makeSystem();
    try {
      const inbox = new InboxActor<unknown>();
      const inboxRef = sys.spawn(() => inbox, 'inbox') as ActorRef<MqttMessage<unknown>>;
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({
        options: mqttOptions,
        ctorSubs: [
          { topic: 'a/#', target: inboxRef },
          { topic: 'a/b', target: inboxRef }, // overlaps a/# for topic a/b
        ],
      });
      await boot(sys, actor);
      actor.module.last().fireMessage('a/b', enc.encode('hi'));
      // The claim is "exactly once despite two matching patterns", so the
      // second copy is what a bug produces — poll for the first, then hold
      // still long enough for a second to arrive if the dedupe is broken.
      await awaitCondition(() => inbox.received.length >= 1, {
        timeoutMs: 4_000,
        label: 'the external target received the message',
      });
      await sleep(SETTLE_MS); // the exact-count half of the claim; see SETTLE_MS
      // Two matching patterns, one ref → delivered exactly once.
      expect(inbox.received).toHaveLength(1);
      expect(inbox.received[0]!.payload.text()).toBe('hi');
      // No own-delivery was configured.
      expect(actor.inbound).toHaveLength(0);
    } finally {
      await sys.terminate();
    }
  });

  test('external subscribe command with no target routes to onMessage', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({ options: mqttOptions });
      const ref = await boot(sys, actor);
      ref.tell({ kind: 'subscribe', topic: 'x/#' });
      await awaitCondition(() => actor.module.last().subscribes.some((s) => s.topic === 'x/#'), {
        timeoutMs: 4_000,
        label: 'the subscribe command reached the broker',
      });
      expect(actor.module.last().subscribes.map((s) => s.topic)).toContain('x/#');
      actor.module.last().fireMessage('x/y', enc.encode('yo'));
      await awaitCondition(() => actor.inbound.length >= 1, {
        timeoutMs: 4_000,
        label: 'the message for the runtime subscription reached onMessage',
      });
      await sleep(SETTLE_MS); // the exact-count half of the claim; see SETTLE_MS
      expect(actor.inbound.map((m) => m.topic)).toEqual(['x/y']);
    } finally {
      await sys.terminate();
    }
  });
});

/* -------------------- external-command provenance (#783) ------------ */

/**
 * The registry distinguishes a change the actor made from one an external
 * command asked for, in both directions.  The removal half has been guarded
 * since the actor was written — its JSDoc states the invariant outright — but
 * nothing sent this actor an `unsubscribe` command until now, so the guard
 * was asserted by nothing; the additive half was missing entirely (#783).
 */
describe('MqttActor external-command provenance', () => {
  test('an external subscribe cannot rewrite the QoS the subclass declared', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withQos(1);
      const actor = new TestMqttActor({
        options: mqttOptions,
        ctorSubs: [{ topic: 'own/#', qos: 2 }],
      });
      const ref = await boot(sys, actor);
      expect(actor.module.last().subscribes).toEqual([{ topic: 'own/#', qos: 2 }]);
      // Same pattern, lower QoS, from outside the actor.  The command may join
      // the pattern; it must not downgrade exactly-once to at-most-once.
      ref.tell({ kind: 'subscribe', topic: 'own/#', qos: 0 });
      // Poll on the *arrival* of the second SUBSCRIBE rather than on its QoS:
      // the re-SUBSCRIBE fires either way, so the wait cannot pass the
      // assertion below by outrunning the bug it is meant to catch.
      await awaitCondition(() => actor.module.last().subscribes.length >= 2, {
        timeoutMs: 4_000,
        label: 'the external subscribe reached the broker',
      });
      await sleep(SETTLE_MS); // the subscribe list is asserted exactly; see SETTLE_MS
      expect(actor.module.last().subscribes).toEqual([
        { topic: 'own/#', qos: 2 },
        { topic: 'own/#', qos: 2 },
      ]);
    } finally {
      await sys.terminate();
    }
  });

  /**
   * The other side of the same rule, and the side that is easy to get wrong in
   * the direction #783 reports.
   *
   * `registerSubscription` decides whether a QoS may be rewritten from one
   * boolean, and there are exactly three call sites that pass it: the external
   * command (`true`, asserted above), the protected `subscribe`, and the
   * `preStart` flush of the constructor's declarations.  A `true` at either of
   * the last two silently pins a pattern to whatever QoS first created it —
   * `defaultQos`, i.e. at-most-once, when the first declaration named none —
   * while the subclass's own later, specific declaration is discarded.  That is
   * the exact loss #783 is about, arriving through the fix's own plumbing, so
   * both internal call sites carry a test that names the QoS they end up with.
   */
  test("the actor's own runtime subscribe re-declares the QoS of a pattern it holds", async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withQos(0);
      const actor = new TestMqttActor({
        options: mqttOptions,
        ctorSubs: [{ topic: 'own/#', qos: 1 }],
      });
      await boot(sys, actor);
      expect(actor.module.last().subscribes).toEqual([{ topic: 'own/#', qos: 1 }]);

      // The protected API, called from inside the actor: it owns the pattern,
      // so raising at-least-once to exactly-once is its call to make.  No
      // polling — `registerSubscription` issues the SUBSCRIBE synchronously
      // while connected.
      actor.doSubscribe('own/#', { qos: 2 });

      expect(actor.module.last().subscribes).toEqual([
        { topic: 'own/#', qos: 1 },
        { topic: 'own/#', qos: 2 },
      ]);
    } finally {
      await sys.terminate();
    }
  });

  test("the preStart flush lets the constructor's own declarations set the QoS", async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withQos(0);
      const actor = new TestMqttActor({
        options: mqttOptions,
        // Two declarations of one pattern, which is what puts the flush on the
        // rewriting branch at all: the first creates the entry carrying no QoS
        // of its own, the second is the specific one that has to survive.
        ctorSubs: [{ topic: 'own/#' }, { topic: 'own/#', qos: 2 }],
      });
      await boot(sys, actor);

      // One registry entry, so one SUBSCRIBE — at the QoS the constructor
      // asked for and not at the actor's default.
      expect(actor.module.last().subscribes).toEqual([{ topic: 'own/#', qos: 2 }]);
    } finally {
      await sys.terminate();
    }
  });

  test('an external subscribe still sets the QoS of a pattern it creates', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withQos(0);
      const actor = new TestMqttActor({ options: mqttOptions });
      const ref = await boot(sys, actor);
      ref.tell({ kind: 'subscribe', topic: 'fresh/#', qos: 2 });
      await awaitCondition(() => actor.module.last().subscribes.some((s) => s.topic === 'fresh/#'), {
        timeoutMs: 4_000,
        label: 'the external subscribe reached the broker',
      });
      // The guard is on rewriting an entry, not on creating one — a pattern the
      // subclass never declared carries no QoS worth protecting, so the
      // command's own value stands rather than falling back to the default 0.
      expect(actor.module.last().subscribes).toEqual([{ topic: 'fresh/#', qos: 2 }]);
    } finally {
      await sys.terminate();
    }
  });

  test('an external unsubscribe with no target clears the targets external commands attached', async () => {
    const sys = makeSystem();
    try {
      const inbox = new InboxActor<unknown>();
      const inboxRef = sys.spawn(() => inbox, 'inbox-external-unsubscribe') as ActorRef<MqttMessage<unknown>>;
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({
        options: mqttOptions,
        ctorSubs: [{ topic: 'shared/#' }], // the subclass's own delivery
      });
      const ref = await boot(sys, actor);
      // Attached from outside, so an outside command may take it away again —
      // this is the half of the rule that still removes something.
      ref.tell({ kind: 'subscribe', topic: 'shared/#', target: inboxRef });
      ref.tell({ kind: 'unsubscribe', topic: 'shared/#' });
      // Commands and the inbound signal share one mailbox, so FIFO puts both
      // strictly before this message: the routing decision below is taken
      // against the post-command registry, with no wait in between.
      actor.module.last().fireMessage('shared/x', enc.encode('after'));
      await awaitCondition(() => actor.inbound.length >= 1, {
        timeoutMs: 4_000,
        label: "the subclass's own subscription still delivers after an external unsubscribe",
      });
      await sleep(SETTLE_MS); // the fan-out copy is an absence; see SETTLE_MS
      expect(actor.inbound.map((m) => m.topic)).toEqual(['shared/x']);
      expect(inbox.received).toHaveLength(0);
      // The pattern still has a consumer, so it was never dropped at the broker.
      expect(actor.module.last().unsubscribes).toEqual([]);
    } finally {
      await sys.terminate();
    }
  });

  /**
   * The shape the guarantee is actually stated for, and the one it used to miss.
   *
   * `deliverToSelf` is not the only thing a subclass declares: `subscribe(topic,
   * { target })` is documented usage and the fan-out form the MQTT page shows
   * first, and a pattern declared that way has no own delivery to fall back on.
   * Clearing every target on an external `unsubscribe` therefore emptied the
   * entry, deleted it, and issued a broker UNSUBSCRIBE — after which a plain
   * `subscribe` re-created the pattern at whatever QoS it named, because
   * `registerSubscription` guards a rewrite but not a creation.  Two messages
   * from any holder of the ref, and the subclass's exactly-once feed came back
   * at at-most-once pointed somewhere else (#1510).
   *
   * Targets carry their origin now, so the external branch removes only what an
   * external command attached.  All three consequences are asserted below: the
   * declared target keeps receiving, the feed is not redirected into the actor's
   * own `onMessage`, and the surviving entry still has a QoS worth guarding.
   */
  test('an external unsubscribe with no target keeps a target the subclass declared', async () => {
    const sys = makeSystem();
    try {
      const worker = new InboxActor<unknown>();
      const workerRef = sys.spawn(() => worker, 'worker-declared') as ActorRef<MqttMessage<unknown>>;
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withQos(0);
      const actor = new TestMqttActor({
        options: mqttOptions,
        ctorSubs: [{ topic: 'own/#', qos: 2, target: workerRef }],
      });
      const ref = await boot(sys, actor, 'mqtt-declared-target');
      expect(actor.module.last().subscribes).toEqual([{ topic: 'own/#', qos: 2 }]);

      ref.tell({ kind: 'unsubscribe', topic: 'own/#' });
      actor.module.last().fireMessage('own/x', enc.encode('still mine'));
      await awaitCondition(() => worker.received.length >= 1, {
        timeoutMs: 4_000,
        label: 'the declared target still receives after an external unsubscribe',
      });
      await sleep(SETTLE_MS); // the redirected copy is an absence; see SETTLE_MS
      expect(worker.received.map((m) => m.topic)).toEqual(['own/x']);
      // Not a redirect either: the declared feed did not fall back into this
      // actor's own handler, which is where the probe found it.
      expect(actor.inbound).toHaveLength(0);
      // The entry kept a consumer, so the pattern was never dropped at the broker.
      expect(actor.module.last().unsubscribes).toEqual([]);

      // And because the entry survived, the QoS guard still has something to
      // guard: the follow-up joins at QoS 2 instead of re-creating at 0.
      ref.tell({ kind: 'subscribe', topic: 'own/#', qos: 0 });
      await awaitCondition(() => actor.module.last().subscribes.length >= 2, {
        timeoutMs: 4_000,
        label: 'the external subscribe reached the broker',
      });
      await sleep(SETTLE_MS); // the subscribe list is asserted exactly; see SETTLE_MS
      expect(actor.module.last().subscribes).toEqual([
        { topic: 'own/#', qos: 2 },
        { topic: 'own/#', qos: 2 },
      ]);
    } finally {
      await sys.terminate();
    }
  });

  /**
   * Knowing a ref is not owning it.
   *
   * The no-target branch is where the bypass was found, but naming the ref
   * outright is the same capability spelled differently — a fan-out target is
   * routinely a ref the rest of the system already holds, so a rule that only
   * covered the anonymous form would leave the guarantee true by obscurity.
   * The origin travels with the target rather than with the shape of the
   * command, so both forms answer the same question.  The subclass's own
   * `unsubscribe(topic, { target })` is unaffected: it owns the registry.
   */
  test('an external unsubscribe naming a target removes only one attached from outside', async () => {
    const sys = makeSystem();
    try {
      const declared = new InboxActor<unknown>();
      const declaredRef = sys.spawn(() => declared, 'target-declared') as ActorRef<MqttMessage<unknown>>;
      const attached = new InboxActor<unknown>();
      const attachedRef = sys.spawn(() => attached, 'target-attached') as ActorRef<MqttMessage<unknown>>;
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({
        options: mqttOptions,
        ctorSubs: [{ topic: 'fan/#', target: declaredRef }],
      });
      const ref = await boot(sys, actor, 'mqtt-targeted-unsubscribe');
      ref.tell({ kind: 'subscribe', topic: 'fan/#', target: attachedRef });
      ref.tell({ kind: 'unsubscribe', topic: 'fan/#', target: declaredRef });
      ref.tell({ kind: 'unsubscribe', topic: 'fan/#', target: attachedRef });
      actor.module.last().fireMessage('fan/x', enc.encode('one'));
      await awaitCondition(() => declared.received.length >= 1, {
        timeoutMs: 4_000,
        label: 'the declared target survived the targeted unsubscribe',
      });
      await sleep(SETTLE_MS); // the detached target's copy is an absence; see SETTLE_MS
      expect(declared.received.map((m) => m.topic)).toEqual(['fan/x']);
      expect(attached.received).toHaveLength(0);
      expect(actor.module.last().unsubscribes).toEqual([]);

      // The subclass detaching its own declared target is the control: the rule
      // is about where the command came from, not about which ref it names.
      actor.doUnsubscribe('fan/#', { target: declaredRef });
      await awaitCondition(() => actor.module.last().unsubscribes.includes('fan/#'), {
        timeoutMs: 4_000,
        label: 'the emptied pattern was unsubscribed at the broker',
      });
      expect(actor.module.last().unsubscribes).toEqual(['fan/#']);
    } finally {
      await sys.terminate();
    }
  });

  /**
   * The bypass the rule above invites, and the reason the origin is written
   * once rather than on every attach.
   *
   * A target's origin is a claim about who put it there, and an external
   * `subscribe` naming a ref the subclass already declared is a second claim on
   * the same slot.  Letting the later one win costs the controller exactly one
   * extra message to walk back into the branch it was just refused: claim the
   * ref, then detach it.  `attachTarget` keeps `'own'` for that reason — a
   * controller may mirror a feed the subclass declared, and may take its own
   * mirror away again, but never acquires the subclass's copy by asking for it.
   */
  test('an external subscribe re-naming a declared target does not make it detachable', async () => {
    const sys = makeSystem();
    try {
      const worker = new InboxActor<unknown>();
      const workerRef = sys.spawn(() => worker, 'worker-reclaimed') as ActorRef<MqttMessage<unknown>>;
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({
        options: mqttOptions,
        ctorSubs: [{ topic: 'own/#', target: workerRef }],
      });
      const ref = await boot(sys, actor, 'mqtt-reclaimed-target');
      ref.tell({ kind: 'subscribe', topic: 'own/#', target: workerRef });
      ref.tell({ kind: 'unsubscribe', topic: 'own/#', target: workerRef });
      actor.module.last().fireMessage('own/x', enc.encode('mine'));
      await awaitCondition(() => worker.received.length >= 1, {
        timeoutMs: 4_000,
        label: 'the declared target survived the claim-then-detach pair',
      });
      await sleep(SETTLE_MS); // a second copy would mean two live entries; see SETTLE_MS
      expect(worker.received.map((m) => m.topic)).toEqual(['own/x']);
      expect(actor.module.last().unsubscribes).toEqual([]);
    } finally {
      await sys.terminate();
    }
  });
});

/* ----------------- external-subscribe visibility (#783) ------------- */

/**
 * The wildcard fan-out stays externally controllable on purpose — the class
 * JSDoc advertises it, the MQTT page shows it as ordinary usage, and a holder
 * of the ref can already publish anywhere — so narrowing it would break a
 * documented contract for no security gain.  What makes that answer
 * defensible rather than merely convenient is that an operator can *see* it
 * happen: #783's third suggested fix asks for an info record when an external
 * `subscribe` introduces a filter the actor did not already hold, so an
 * unexpected `#` shows up in the log rather than only in a heap dump.
 *
 * The two silences are as much of the contract as the record.  A join to a
 * filter the actor already holds is not news, and the subclass's own
 * `subscribe()` — constructor or runtime — is the operator's own declaration,
 * so logging it would put a line in the log for every actor that starts and
 * bury the one line that means something.
 */
describe('MqttActor external-subscribe visibility', () => {
  test('an external subscribe introducing a new filter is logged with its QoS and target', async () => {
    const { sys, log } = makeLoggingSystem();
    try {
      const inbox = new InboxActor<unknown>();
      const inboxRef = sys.spawn(() => inbox, 'inbox-visibility') as ActorRef<MqttMessage<unknown>>;
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withQos(1);
      const actor = new TestMqttActor({ options: mqttOptions });
      const ref = await boot(sys, actor, 'mqtt-visibility-new');
      ref.tell({ kind: 'subscribe', topic: 'tele/#', target: inboxRef });
      await awaitCondition(() => subscribeAdvisories(log).length >= 1, {
        timeoutMs: 4_000,
        label: 'the new external filter was logged',
      });
      await sleep(SETTLE_MS); // exactly one record; see SETTLE_MS
      const advisories = subscribeAdvisories(log);
      expect(advisories).toHaveLength(1);
      const message = advisories[0]!.message;
      expect(message).toContain('tele/#');
      // The QoS the broker was actually given — the command carried none, so
      // this is the actor's default resolving.  A record naming a QoS the
      // SUBSCRIBE did not carry would be worse than no record at all.
      expect(actor.module.last().subscribes).toContainEqual({ topic: 'tele/#', qos: 1 });
      expect(message).toContain('QoS 1');
      // Enough about the target to tell a foreign ref from the actor's own
      // handler — which of the two it is decides whether this is a fan-out to
      // somebody else or the actor simply widening its own feed.
      expect(message).toContain(inboxRef.path.toString());
    } finally {
      await sys.terminate();
    }
  });

  test('an external subscribe joining a filter the actor already holds is not logged', async () => {
    const { sys, log } = makeLoggingSystem();
    try {
      const inbox = new InboxActor<unknown>();
      const inboxRef = sys.spawn(() => inbox, 'inbox-join') as ActorRef<MqttMessage<unknown>>;
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withQos(2);
      const actor = new TestMqttActor({
        options: mqttOptions,
        ctorSubs: [{ topic: 'own/#', qos: 2 }],
      });
      const ref = await boot(sys, actor, 'mqtt-visibility-join');
      // The join first, then a filter that really is new.  Both commands ride
      // one mailbox in FIFO order, so the second record cannot arrive before
      // the first one would have: waiting for it makes the join's silence an
      // observation rather than a sleep that outran nothing.
      ref.tell({ kind: 'subscribe', topic: 'own/#', target: inboxRef });
      ref.tell({ kind: 'subscribe', topic: 'other/#', target: inboxRef });
      await awaitCondition(() => subscribeAdvisories(log).length >= 1, {
        timeoutMs: 4_000,
        label: 'the genuinely new external filter was logged',
      });
      await sleep(SETTLE_MS); // the join's record is an absence; see SETTLE_MS
      const advisories = subscribeAdvisories(log);
      expect(advisories).toHaveLength(1);
      expect(advisories[0]!.message).toContain('other/#');
      expect(advisories[0]!.message).not.toContain('own/#');
    } finally {
      await sys.terminate();
    }
  });

  /**
   * The join is silent because it changes nothing; a refused `qos` is a join
   * that asked for something and did not get it, which is not the same thing.
   *
   * The guard that keeps the QoS is right, and the sender still sees a
   * successful re-SUBSCRIBE — at a QoS it did not ask for.  A controller
   * legitimately retuning a filter therefore failed with no signal anywhere:
   * no log record, no dead letter, nothing in the reply.  That is the same
   * argument that put the introduced-filter record in (#783): the refusal is
   * defensible precisely because an operator can see it happen.
   */
  test('an external subscribe whose QoS the actor keeps says so once', async () => {
    const { sys, log } = makeLoggingSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withQos(1);
      const actor = new TestMqttActor({
        options: mqttOptions,
        ctorSubs: [{ topic: 'own/#', qos: 2 }],
      });
      const ref = await boot(sys, actor, 'mqtt-visibility-refused-qos');
      ref.tell({ kind: 'subscribe', topic: 'own/#', qos: 0 });
      await awaitCondition(() => subscribeAdvisories(log).length >= 1, {
        timeoutMs: 4_000,
        label: 'the kept QoS was recorded',
      });
      await sleep(SETTLE_MS); // exactly one record; see SETTLE_MS
      const advisories = subscribeAdvisories(log);
      expect(advisories).toHaveLength(1);
      const message = advisories[0]!.message;
      expect(message).toContain('own/#');
      expect(message).toContain('QoS 0'); // what the command asked for
      expect(message).toContain('QoS 2'); // what the SUBSCRIBE carried
      // The record has to agree with the wire, or it reads as an observation
      // of something that did not happen.
      expect(actor.module.last().subscribes).toEqual([
        { topic: 'own/#', qos: 2 },
        { topic: 'own/#', qos: 2 },
      ]);
    } finally {
      await sys.terminate();
    }
  });

  /**
   * What separates the record from the silence is whether the broker would
   * have seen a different number, not whether the two fields differ.
   *
   * An entry that named no QoS of its own resolves to the actor's default at
   * SUBSCRIBE time, so `{ qos: 1 }` against a default of 1 is a request
   * *granted* — comparing the stored values instead of the effective ones
   * would announce a refusal that did not occur, on a command that asked for
   * precisely what it got.
   */
  test('a join that would change nothing about the QoS stays silent', async () => {
    const { sys, log } = makeLoggingSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withQos(1);
      const actor = new TestMqttActor({
        options: mqttOptions,
        ctorSubs: [{ topic: 'explicit/#', qos: 2 }, { topic: 'default/#' }],
      });
      const ref = await boot(sys, actor, 'mqtt-visibility-granted-qos');
      // Asks for exactly what the entry holds.
      ref.tell({ kind: 'subscribe', topic: 'explicit/#', qos: 2 });
      // Asks for the actor's default, which is what this entry resolves to.
      ref.tell({ kind: 'subscribe', topic: 'default/#', qos: 1 });
      // And one that really is refused, so the two silences are measured
      // against a record that had to travel the same mailbox behind them.
      ref.tell({ kind: 'subscribe', topic: 'explicit/#', qos: 0 });
      await awaitCondition(() => subscribeAdvisories(log).length >= 1, {
        timeoutMs: 4_000,
        label: 'the refused QoS was recorded',
      });
      await sleep(SETTLE_MS); // the two granted joins are absences; see SETTLE_MS
      const advisories = subscribeAdvisories(log);
      expect(advisories).toHaveLength(1);
      expect(advisories[0]!.message).toContain('QoS 0');
      expect(advisories[0]!.message).not.toContain('default/#');
    } finally {
      await sys.terminate();
    }
  });

  /**
   * The new record is a second sender-drivable success path, so it inherits the
   * hostile-filter rule rather than being trusted because it is a refusal.
   *
   * Nothing here needs a subclass to cooperate: a sender introduces the filter
   * itself and then joins its own filter at a different QoS, which reaches the
   * record with text it chose end to end.  A CR or LF in it forges a second
   * line that reads exactly like a genuine one — and a log line claiming a QoS
   * refusal is a more useful thing to forge than most.
   */
  test('the kept-QoS record escapes a filter the sender chose', async () => {
    const { sys, log } = makeLoggingSystem();
    try {
      const forged = 'forged\ninfo  MqttActor: external subscribe/#';
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({ options: mqttOptions });
      const ref = await boot(sys, actor, 'mqtt-visibility-kept-hostile');
      ref.tell({ kind: 'subscribe', topic: forged, qos: 0 }); // introduces it
      ref.tell({ kind: 'subscribe', topic: forged, qos: 2 }); // joins it, QoS kept
      await awaitCondition(() => subscribeAdvisories(log).length >= 2, {
        timeoutMs: 4_000,
        label: 'both records for the forged filter arrived',
      });
      await sleep(SETTLE_MS); // exactly two records; see SETTLE_MS
      const advisories = subscribeAdvisories(log);
      expect(advisories).toHaveLength(2);
      expect(advisories[1]!.message).toContain('QoS 2');
      expect(advisories[1]!.message).not.toContain('\n');
      expect(advisories[1]!.message).toContain('\\u000a');
    } finally {
      await sys.terminate();
    }
  });

  test("the subclass's own subscriptions are silent, in the constructor and at runtime", async () => {
    const { sys, log } = makeLoggingSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({
        options: mqttOptions,
        ctorSubs: [{ topic: 'own/#' }],
      });
      const ref = await boot(sys, actor, 'mqtt-visibility-internal');
      actor.doSubscribe('runtime/#');
      // A third, external filter gives the two absences something to be
      // measured against: it proves the recorder is wired and the internal
      // registrations really were silent rather than merely unobserved.
      ref.tell({ kind: 'subscribe', topic: 'external/#' });
      await awaitCondition(() => subscribeAdvisories(log).length >= 1, {
        timeoutMs: 4_000,
        label: 'the external filter was logged',
      });
      await sleep(SETTLE_MS); // the two internal records are absences; see SETTLE_MS
      const advisories = subscribeAdvisories(log);
      expect(advisories).toHaveLength(1);
      expect(advisories[0]!.message).toContain('external/#');
    } finally {
      await sys.terminate();
    }
  });

  test('an externally supplied filter is escaped and length-capped in the record', async () => {
    const { sys, log } = makeLoggingSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({ options: mqttOptions });
      const ref = await boot(sys, actor, 'mqtt-visibility-hostile');
      // The `topic` on a subscribe command is arbitrary text from whoever
      // holds the ref, and this record is the first success path that puts it
      // in the log on demand.  A CR or LF forges a second record that reads
      // exactly like a genuine one; an unbounded filter writes an unbounded
      // line.  Both are the sender's choice, so neither may be the log's.
      ref.tell({ kind: 'subscribe', topic: 'forged\ninfo  MqttActor: external subscribe/#' });
      ref.tell({ kind: 'subscribe', topic: `${'a'.repeat(4_000)}/#` });
      await awaitCondition(() => subscribeAdvisories(log).length >= 2, {
        timeoutMs: 4_000,
        label: 'both hostile filters were logged',
      });
      await sleep(SETTLE_MS); // exactly two records; see SETTLE_MS
      const advisories = subscribeAdvisories(log);
      expect(advisories).toHaveLength(2);
      expect(advisories[0]!.message).not.toContain('\n');
      expect(advisories[0]!.message).toContain('\\u000a');
      expect(advisories[1]!.message.length).toBeLessThan(300);
      expect(advisories[1]!.message).toContain('…');
    } finally {
      await sys.terminate();
    }
  });
});

/* ----------------------- reconnect / disconnected ------------------- */

describe('MqttActor reconnect + subscription persistence', () => {
  test('subscribe received while disconnected reaches the broker on reconnect (bug #2)', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withReconnect({ initialDelayMs: 10 });
      const actor = new TestMqttActor({
        options: mqttOptions,
      });
      const ref = await boot(sys, actor);
      // Drop the connection → disconnected, reconnect scheduled.
      actor.module.last().fireClose();
      // Subscribe arrives while disconnected: recorded, not yet on the broker.
      ref.tell({ kind: 'subscribe', topic: 'late/#', qos: 1 });
      await awaitCondition(() => actor.module.clients.length >= 2 && actor.module.last().subscribes.length >= 1, {
        timeoutMs: 4_000,
        label: 'the reconnect applied the registry to a second client',
      });
      // The subscribe list is asserted exactly; see SETTLE_MS.
      await sleep(SETTLE_MS);
      const latest = actor.module.last();
      expect(actor.module.clients.length).toBeGreaterThanOrEqual(2);
      expect(latest.subscribes).toEqual([{ topic: 'late/#', qos: 1 }]);
    } finally {
      await sys.terminate();
    }
  });

  test('runtime subscription is re-applied on the broker after a reconnect (bug #1)', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withQos(1).withReconnect({ initialDelayMs: 10 });
      const actor = new TestMqttActor({
        options: mqttOptions,
      });
      const ref = await boot(sys, actor);
      ref.tell({ kind: 'subscribe', topic: 'run/#' });
      await awaitCondition(() => actor.module.last().subscribes.some((s) => s.topic === 'run/#'), {
        timeoutMs: 4_000,
        label: 'the runtime subscribe reached the first client',
      });
      expect(actor.module.last().subscribes.map((s) => s.topic)).toContain('run/#');
      // Reconnect → the new client must re-receive the runtime subscription.
      actor.module.last().fireClose();
      await awaitCondition(
        () => actor.module.clients.length >= 2 && actor.module.last().subscribes.some((s) => s.topic === 'run/#'),
        { timeoutMs: 4_000, label: 'the second client re-received the runtime subscription' },
      );
      const latest = actor.module.last();
      expect(actor.module.clients.length).toBeGreaterThanOrEqual(2);
      expect(latest.subscribes.map((s) => s.topic)).toContain('run/#');
    } finally {
      await sys.terminate();
    }
  });

  test('onConnected / onDisconnected hooks fire across a reconnect', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withReconnect({ initialDelayMs: 10 });
      const actor = new TestMqttActor({
        options: mqttOptions,
      });
      await boot(sys, actor);
      expect(actor.connectedCount).toBe(1);
      actor.module.last().fireClose();
      await awaitCondition(() => actor.disconnectedCount >= 1 && actor.connectedCount >= 2, {
        timeoutMs: 4_000,
        label: 'both lifecycle hooks fired across the reconnect',
      });
      expect(actor.disconnectedCount).toBeGreaterThanOrEqual(1);
      expect(actor.connectedCount).toBeGreaterThanOrEqual(2);
    } finally {
      await sys.terminate();
    }
  });
});

/* --------------------------- Terminated cleanup --------------------- */

describe('MqttActor deathwatch cleanup (bug #3)', () => {
  test('stopping an external target prunes it and unsubscribes when the pattern empties', async () => {
    const sys = makeSystem();
    try {
      const inbox = new InboxActor<unknown>();
      const inboxRef = sys.spawn(() => inbox, 'inbox-term') as ActorRef<MqttMessage<unknown>>;
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({
        options: mqttOptions,
        ctorSubs: [{ topic: 'watched/#', target: inboxRef }],
      });
      await boot(sys, actor);
      expect(actor.module.last().subscribes.map((s) => s.topic)).toContain('watched/#');
      // Stop the target → Terminated flows to the actor → registry pruned.
      inboxRef.stop();
      await awaitCondition(() => actor.module.last().unsubscribes.includes('watched/#'), {
        timeoutMs: 4_000,
        label: 'the pruned pattern was unsubscribed at the broker',
      });
      expect(actor.module.last().unsubscribes).toContain('watched/#');
      // A subsequent message must not reach the stopped inbox.
      actor.module.last().fireMessage('watched/x', enc.encode('gone'));
      // An absence cannot be polled — `received` is already empty, so a
      // predicate over it returns at t=0 and proves nothing.  This is the turn
      // in which a message that should not be routed would arrive.
      await sleep(SETTLE_MS);
      expect(inbox.received).toHaveLength(0);
    } finally {
      await sys.terminate();
    }
  });
});

/* --------------------------- decode errors -------------------------- */

describe('MqttActor onInvalidMessage', () => {
  test('malformed payload in onMessage routes to onInvalidMessage without restarting', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({
        options: mqttOptions,
        ctorSubs: [{ topic: 'j/#' }],
      });
      actor.decodeOnReceive = true;
      await boot(sys, actor);
      actor.module.last().fireMessage('j/1', enc.encode('{ broken'));
      await awaitCondition(() => actor.decodeErrors.length >= 1, {
        timeoutMs: 4_000,
        label: 'the malformed payload reached onInvalidMessage',
      });
      // One error, not one per restart attempt; see SETTLE_MS.
      await sleep(SETTLE_MS);
      expect(actor.decodeErrors).toHaveLength(1);
      expect(actor.decodeErrors[0]!.error.topic).toBe('j/1');
      // Actor is still alive and processing: a valid message still lands.
      actor.decodeOnReceive = false;
      actor.module.last().fireMessage('j/2', enc.encode('"ok"'));
      await awaitCondition(() => actor.inbound.some((m) => m.topic === 'j/2'), {
        timeoutMs: 4_000,
        label: 'the actor still delivers after the decode failure',
      });
      expect(actor.inbound.map((m) => m.topic)).toContain('j/2');
    } finally {
      await sys.terminate();
    }
  });
});

/* --------------------------- self messages -------------------------- */

describe('MqttActor onSelfMessage', () => {
  test('non-command app messages route to onSelfMessage; commands still dispatch', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor<unknown, { kind: 'tick'; n: number }>({
        options: mqttOptions,
      });
      const ref = await boot(sys, actor);
      ref.tell({ kind: 'tick', n: 7 });
      ref.tell({ kind: 'subscribe', topic: 's/#' });
      await awaitCondition(
        () => actor.selfMessages.length >= 1 && actor.module.last().subscribes.some((s) => s.topic === 's/#'),
        { timeoutMs: 4_000, label: 'the app message and the command were both dispatched' },
      );
      // The self-message list is asserted exactly; see SETTLE_MS.
      await sleep(SETTLE_MS);
      expect(actor.selfMessages).toEqual([{ kind: 'tick', n: 7 }]);
      expect(actor.module.last().subscribes.map((s) => s.topic)).toContain('s/#');
    } finally {
      await sys.terminate();
    }
  });
});

/** What an application might tell its MQTT actor — and must never find in a log line. */
const SECRET_PAYLOAD = 'session-token-7f3a9c';

/**
 * An MQTT actor with a `TSelf` and no `onSelfMessage` of its own, so the
 * default is what runs — `TestMqttActor` overrides it, which is why this is a
 * class of its own.  Counts its starts: for a broker actor a restart is a
 * disconnect and a reconnect, the one thing the default must not cause.
 */
class DefaultHookMqttActor extends MqttActor<unknown, string> {
  constructor(
    private readonly module: FakeMqttModule,
    private readonly starts: { count: number },
  ) {
    const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
    super(mqttOptions);
  }

  override async preStart(): Promise<void> {
    this.starts.count += 1;
    await super.preStart();
  }

  protected override mqttModule(): Promise<MqttModuleLike> {
    return Promise.resolve(this.module as unknown as MqttModuleLike);
  }

  override onMessage(_message: MqttMessage<unknown>): void {
    /* nothing is subscribed */
  }
}

/** Total across every series of `actor_unhandled_total` carrying `class = className`. */
function unhandledCountFor(registry: MetricsRegistry, className: string): number {
  return registry
    .collect()
    .filter((sample) => sample.name === 'actor_unhandled_total' && sample.labels['class'] === className)
    .reduce((total, sample) => total + sample.value, 0);
}

describe('MqttActor default onSelfMessage (#1442)', () => {
  test('declines through Actor.unhandled: a dead letter naming the actor, counted under its class', async () => {
    const log = new RecordingLogger();
    const kit = TestKit.create('mqtt-default-hook', TestKitOptions.create().withLogger(log));
    try {
      const registry = kit.system.extension(MetricsExtensionId).enable();
      const probe = kit.createTestProbe();
      kit.system.eventStream.subscribe(probe, DeadLetter);
      const mqtt = kit.system.spawn(() => new DefaultHookMqttActor(new FakeMqttModule(), { count: 0 }), 'mqtt');

      mqtt.tell(SECRET_PAYLOAD);

      const letter = (await probe.receiveOne(1_000)) as DeadLetter;
      expect(letter.message).toBe(SECRET_PAYLOAD);
      expect(letter.recipient.path.toString()).toBe(mqtt.path.toString());
      expect(unhandledCountFor(registry, 'DefaultHookMqttActor')).toBe(1);
      const warns = log.records
        .filter((record) => record.level === 'warn' && record.message.includes('unhandled self message'))
        .map((record) => record.message);
      expect(warns).toEqual(['MqttActor: unhandled self message: string']);
      expect(log.records.filter((record) => record.message.includes(SECRET_PAYLOAD))).toEqual([]);
    } finally {
      await kit.system.terminate();
    }
  });

  test('a body the old warn could not render does not restart the actor', async () => {
    const kit = TestKit.create(
      'mqtt-default-hook-hostile',
      TestKitOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off),
    );
    try {
      const probe = kit.createTestProbe();
      kit.system.eventStream.subscribe(probe, DeadLetter);
      const starts = { count: 0 };
      const module = new FakeMqttModule();
      const mqtt = kit.system.spawn(() => new DefaultHookMqttActor(module, starts), 'mqtt');

      // The shapes a decoded peer body takes: a plain object with the peer's
      // keys as its own.
      mqtt.tell({ kind: 'peer.FromTheFuture', toString: 0 } as never);
      mqtt.tell({ kind: 'peer.FromTheFuture', constructor: { name: { toString: 0 } } } as never);
      mqtt.tell('marker');

      const letters: DeadLetter[] = [];
      for (let index = 0; index < 3; index++) letters.push((await probe.receiveOne(1_000)) as DeadLetter);
      expect(letters.map((letter) => letter.recipient.path.toString())).toEqual([
        mqtt.path.toString(),
        mqtt.path.toString(),
        mqtt.path.toString(),
      ]);
      expect(letters[2]!.message).toBe('marker');
      expect(starts.count).toBe(1);
      // The broker-side face of the same fact: one client, never a reconnect.
      expect(module.clients).toHaveLength(1);
    } finally {
      await kit.system.terminate();
    }
  });
});

/* --------------------------- publish matrix ------------------------- */

describe('MqttActor publish', () => {
  test('string + Uint8Array pass through raw; objects are codec-encoded', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({ options: mqttOptions });
      await boot(sys, actor);
      actor.doPublish('t/str', 'hello');
      actor.doPublish('t/bin', enc.encode('bin'));
      actor.doPublish('t/obj', { a: 1 });
      await awaitCondition(() => actor.module.last().publishes.length >= 3, {
        timeoutMs: 4_000,
        label: 'all three publishes reached the client',
      });
      const byTopic = new Map(actor.module.last().publishes.map((publish) => [publish.topic, publish.payload]));
      expect(byTopic.get('t/str')).toBe('hello');
      expect(new TextDecoder().decode(byTopic.get('t/bin') as Uint8Array)).toBe('bin');
      expect(new TextDecoder().decode(byTopic.get('t/obj') as Uint8Array)).toBe('{"a":1}');
    } finally {
      await sys.terminate();
    }
  });

  test('escape hatch: encode a bare string as a JSON entity', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({ options: mqttOptions });
      await boot(sys, actor);
      actor.doPublish('t/entity', actor.encodeEntity('pong'));
      await awaitCondition(() => actor.module.last().publishes.some((x) => x.topic === 't/entity'), {
        timeoutMs: 4_000,
        label: 'the pre-encoded entity reached the client',
      });
      const publish = actor.module.last().publishes.find((x) => x.topic === 't/entity')!;
      expect(new TextDecoder().decode(publish.payload as Uint8Array)).toBe('"pong"');
    } finally {
      await sys.terminate();
    }
  });

  test('encode failure drops the publish and returns false', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({ options: mqttOptions });
      await boot(sys, actor);
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      const ok = actor.doPublish('t/bad', circular);
      // Both claims are absences — `ok` is already false when `doPublish`
      // returns, and the point of the second is that no publish EVER reaches
      // the client.  A predicate over either holds at t=0, so this is a turn
      // in which a wrongly-enqueued publish would surface, not a wait.
      await sleep(SETTLE_MS);
      expect(ok).toBe(false);
      expect(actor.module.last().publishes.find((x) => x.topic === 't/bad')).toBeUndefined();
    } finally {
      await sys.terminate();
    }
  });

  test('publishes while disconnected are buffered and flushed on reconnect in order', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withReconnect({ initialDelayMs: 10 });
      const actor = new TestMqttActor({
        options: mqttOptions,
      });
      const ref = await boot(sys, actor);
      actor.module.last().fireClose();
      // Buffered while disconnected.
      ref.tell({ kind: 'publish', publish: { topic: 'buf/1', payload: 'one' } });
      ref.tell({ kind: 'publish', publish: { topic: 'buf/2', payload: 'two' } });
      await awaitCondition(
        () => actor.module.last().publishes.filter((publish) => publish.topic.startsWith('buf/')).length >= 2,
        { timeoutMs: 4_000, label: 'the reconnect flushed both buffered publishes' },
      );
      // The flushed list is asserted exactly — a third copy is what a broken
      // drain produces; see SETTLE_MS.
      await sleep(SETTLE_MS);
      const flushed = actor.module.last().publishes.filter((publish) => publish.topic.startsWith('buf/'));
      expect(flushed.map((publish) => publish.topic)).toEqual(['buf/1', 'buf/2']);
    } finally {
      await sys.terminate();
    }
  });
});

/* ------------------- MQTT 5.0 publish-properties helper (#13) -------- */

describe('buildPublishProperties (MQTT 5.0)', () => {
  test('returns undefined on protocolVersion=4 even with userProperties set', () => {
    const publish: MqttPublish = { topic: 'sensor/1', payload: 'x', userProperties: { tenant: 't1' } };
    expect(buildPublishProperties(publish, 4)).toBeUndefined();
  });

  test('returns undefined when no v5 fields are set, regardless of version', () => {
    const publish: MqttPublish = { topic: 'sensor/1', payload: 'x' };
    expect(buildPublishProperties(publish, 4)).toBeUndefined();
    expect(buildPublishProperties(publish, 5)).toBeUndefined();
  });

  test('returns undefined when userProperties is an empty object on v5', () => {
    const publish: MqttPublish = { topic: 'sensor/1', payload: 'x', userProperties: {} };
    expect(buildPublishProperties(publish, 5)).toBeUndefined();
  });

  test('returns a properties block on v5 with populated userProperties', () => {
    const userProperties = { tenant: 't1', priority: ['high', 'audit'] };
    const publish: MqttPublish = { topic: 'sensor/1', payload: 'x', userProperties };
    expect(buildPublishProperties(publish, 5)).toEqual({ userProperties });
  });

  test('preserves multi-valued properties (string[]) verbatim', () => {
    const publish: MqttPublish = { topic: 'sensor/1', payload: 'x', userProperties: { tag: ['alpha', 'beta', 'gamma'] } };
    const props = buildPublishProperties(publish, 5);
    expect(props?.userProperties?.tag).toEqual(['alpha', 'beta', 'gamma']);
  });
});

/* ------------------- acknowledgment after processing (#977) ------------------- */

/** A fan-out target that answers a message carrying a `replyTo` as told. */
class ReplyingInbox<T> extends Actor<MqttMessage<T>> {
  readonly received: MqttMessage<T>[] = [];
  constructor(private readonly reply: 'acknowledge' | 'negative' | 'hold') {
    super();
  }
  override onReceive(m: MqttMessage<T>): void {
    this.received.push(m);
    if (this.reply === 'acknowledge') acknowledgeDelivery(m);
    else if (this.reply === 'negative') negativelyAcknowledgeDelivery(m, 'not today');
  }
}

const qos1: MqttInboundPacketLike = { qos: 1 };

describe('MqttActor acknowledges a message only once it was processed (#977)', () => {
  test('the PUBACK waits for onMessage to finish', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({ options: mqttOptions, ctorSubs: [{ topic: 'orders/#', qos: 1 }] });
      let finish: () => void = () => undefined;
      actor.gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      await boot(sys, actor);
      const client = actor.module.last();
      expect(client.handleMessage).toBeDefined();
      const packet = { ...qos1 };
      client.firePublish('orders/1', enc.encode('{}'), packet);
      await sleep(SETTLE_MS); // the claim is "not yet released"; see SETTLE_MS
      expect(client.released).toEqual([]);

      finish();
      await awaitCondition(() => client.released.length === 1, {
        timeoutMs: 4_000,
        label: 'the processed message was released for its PUBACK',
      });
      expect(client.released[0]).toBe(packet);
      expect(actor.inbound).toHaveLength(1);
      expect(actor.inbound[0]!.replyTo).toBeUndefined();
      expect(client.endedForcefully).toBe(false);
    } finally {
      await sys.terminate();
    }
  });

  test('onMessage throwing withholds the PUBACK and drops the connection for redelivery', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({ options: mqttOptions, ctorSubs: [{ topic: 'orders/#', qos: 1 }] });
      await boot(sys, actor);
      const client = actor.module.last();
      actor.failOnReceive = true;
      client.firePublish('orders/1', enc.encode('{}'), { ...qos1 });
      await awaitCondition(() => client.endedForcefully, {
        timeoutMs: 4_000,
        label: 'the failed message dropped the connection',
      });
      expect(client.released).toEqual([]);
    } finally {
      await sys.terminate();
    }
  });

  test('a fan-out target is asked, and the PUBACK waits for its acknowledgment', async () => {
    const sys = makeSystem();
    try {
      const inbox = new ReplyingInbox<unknown>('hold');
      const inboxRef = sys.spawn(() => inbox, 'inbox');
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({ options: mqttOptions, ctorSubs: [{ topic: 'orders/#', qos: 1, target: inboxRef }] });
      await boot(sys, actor);
      const client = actor.module.last();
      client.firePublish('orders/1', enc.encode('{}'), { ...qos1 });
      await awaitCondition(() => inbox.received.length === 1, { timeoutMs: 4_000, label: 'the target got the message' });
      await sleep(SETTLE_MS); // the claim is "not yet released"; see SETTLE_MS
      expect(client.released).toEqual([]);
      expect(inbox.received[0]!.replyTo).toBeDefined();

      acknowledgeDelivery(inbox.received[0]!);
      await awaitCondition(() => client.released.length === 1, {
        timeoutMs: 4_000,
        label: 'the acknowledged message was released',
      });
    } finally {
      await sys.terminate();
    }
  });

  test('a negative reply from a target withholds the PUBACK', async () => {
    const sys = makeSystem();
    try {
      const inbox = new ReplyingInbox<unknown>('negative');
      const inboxRef = sys.spawn(() => inbox, 'inbox');
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({ options: mqttOptions, ctorSubs: [{ topic: 'orders/#', qos: 1, target: inboxRef }] });
      await boot(sys, actor);
      const client = actor.module.last();
      client.firePublish('orders/1', enc.encode('{}'), { ...qos1 });
      await awaitCondition(() => client.endedForcefully, {
        timeoutMs: 4_000,
        label: 'the refused message dropped the connection',
      });
      expect(client.released).toEqual([]);
    } finally {
      await sys.terminate();
    }
  });

  test('no reply within acknowledgmentTimeoutMs withholds the PUBACK', async () => {
    const sys = makeSystem();
    try {
      const inbox = new ReplyingInbox<unknown>('hold');
      const inboxRef = sys.spawn(() => inbox, 'inbox');
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withAcknowledgmentTimeoutMs(50);
      const actor = new TestMqttActor({ options: mqttOptions, ctorSubs: [{ topic: 'orders/#', qos: 1, target: inboxRef }] });
      await boot(sys, actor);
      const client = actor.module.last();
      client.firePublish('orders/1', enc.encode('{}'), { ...qos1 });
      await awaitCondition(() => client.endedForcefully, {
        timeoutMs: 4_000,
        label: 'the unanswered message dropped the connection',
      });
      expect(client.released).toEqual([]);
    } finally {
      await sys.terminate();
    }
  });

  test('a target that never acknowledges is named once, across the reconnect its timeout causes (#1877)', async () => {
    const { sys, log } = makeLoggingSystem();
    try {
      const inbox = new ReplyingInbox<unknown>('hold');
      const inboxRef = sys.spawn(() => inbox, 'silent-inbox');
      const mqttOptions = MqttOptions.create()
        .withBrokerUrl('mqtt://x')
        .withAcknowledgmentTimeoutMs(50)
        .withReconnect({ initialDelayMs: 10 });
      const actor = new TestMqttActor({ options: mqttOptions, ctorSubs: [{ topic: 'orders/#', qos: 1, target: inboxRef }] });
      await boot(sys, actor);

      const first = actor.module.last();
      first.firePublish('orders/1', enc.encode('{}'), { ...qos1 });
      await awaitCondition(() => first.endedForcefully, { timeoutMs: 4_000, label: 'the first timeout dropped the connection' });
      await awaitCondition(() => actor.module.clients.length === 2 && actor.connectedCount === 2, {
        timeoutMs: 4_000,
        label: 'the actor reconnected',
      });
      const second = actor.module.last();
      second.firePublish('orders/1', enc.encode('{}'), { ...qos1 });
      await awaitCondition(() => second.endedForcefully, {
        timeoutMs: 4_000,
        label: 'the second timeout dropped the connection',
      });

      const silent = log.records.filter(
        (r) => r.level === 'warn' && r.message.includes('has not acknowledged a single delivery'),
      );
      expect(silent).toHaveLength(1);
      expect(silent[0]!.message).toContain(`MqttActor: target ${inboxRef.path.toString()} `);
      expect(silent[0]!.message).toContain('acknowledgeDelivery(delivery)');
    } finally {
      await sys.terminate();
    }
  });

  test('a QoS 0 message that fails is released — there is nothing to redeliver', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({ options: mqttOptions, ctorSubs: [{ topic: 'orders/#' }] });
      await boot(sys, actor);
      const client = actor.module.last();
      actor.failOnReceive = true;
      const packet: MqttInboundPacketLike = { qos: 0 };
      client.firePublish('orders/1', enc.encode('{}'), packet);
      await awaitCondition(() => client.released.length === 1, {
        timeoutMs: 4_000,
        label: 'the QoS 0 message was released despite the failure',
      });
      expect(client.endedForcefully).toBe(false);
    } finally {
      await sys.terminate();
    }
  });

  test('an undecodable payload onInvalidMessage declines is acknowledged, not redelivered forever', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({ options: mqttOptions, ctorSubs: [{ topic: 'orders/#', qos: 1 }] });
      actor.decodeOnReceive = true;
      await boot(sys, actor);
      const client = actor.module.last();
      client.firePublish('orders/1', enc.encode('{not json'), { ...qos1 });
      await awaitCondition(() => client.released.length === 1, {
        timeoutMs: 4_000,
        label: 'the undecodable message was released',
      });
      expect(actor.decodeErrors).toHaveLength(1);
      expect(client.endedForcefully).toBe(false);
    } finally {
      await sys.terminate();
    }
  });

  test('acknowledgment = on-delivery leaves the acknowledgment to mqtt.js and asks no target', async () => {
    const sys = makeSystem();
    try {
      const inbox = new ReplyingInbox<unknown>('hold');
      const inboxRef = sys.spawn(() => inbox, 'inbox');
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withAcknowledgment('on-delivery');
      const actor = new TestMqttActor({ options: mqttOptions, ctorSubs: [{ topic: 'orders/#', qos: 1, target: inboxRef }] });
      await boot(sys, actor);
      const client = actor.module.last();
      expect(client.handleMessage).toBeUndefined();
      client.firePublish('orders/1', enc.encode('{}'), { ...qos1 });
      expect(client.released).toHaveLength(1);
      await awaitCondition(() => inbox.received.length === 1, { timeoutMs: 4_000, label: 'the target got the message' });
      expect(inbox.received[0]!.replyTo).toBeUndefined();
    } finally {
      await sys.terminate();
    }
  });

  test('a QoS 0 message is not released before onMessage has finished with it', async () => {
    const sys = makeSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x');
      const actor = new TestMqttActor({ options: mqttOptions, ctorSubs: [{ topic: 'orders/#' }] });
      let finish: () => void = () => undefined;
      actor.gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      await boot(sys, actor);
      const client = actor.module.last();
      const packet: MqttInboundPacketLike = { qos: 0 };
      client.firePublish('orders/1', enc.encode('{}'), packet);
      await awaitCondition(() => actor.startedCount === 1, { timeoutMs: 4_000, label: 'onMessage began' });
      await sleep(SETTLE_MS); // the claim is "not yet released"; see SETTLE_MS
      expect(client.released).toEqual([]);

      finish();
      await awaitCondition(() => client.released.length === 1, {
        timeoutMs: 4_000,
        label: 'the processed QoS 0 message was released',
      });
      expect(client.released[0]).toBe(packet);
    } finally {
      await sys.terminate();
    }
  });
});

/* ------------- inbound acknowledgment: settle once, teardown (#977) ------------- */

/**
 * A system on virtual time, with its log kept: the acknowledgment deadline,
 * the reconnect backoff and every ask timeout run on `scheduler`, so a test
 * decides exactly when each one fires — and a deadline that must *not* fire
 * is proven by advancing past it.
 */
function makeVirtualSystem(): { sys: ActorSystem; scheduler: ManualScheduler; log: RecordingLogger } {
  const scheduler = new ManualScheduler();
  const log = new RecordingLogger();
  const sysOptions = ActorSystemOptions.create().withLogger(log).withScheduler(scheduler);
  return { sys: ActorSystem.create(`mqtt-unit-${++sysCounter}`, sysOptions), scheduler, log };
}

/** Warn lines `abandonForRedelivery` wrote — one per connection dropped to have a message redelivered. */
const abandonments = (log: RecordingLogger): RecordedLog[] =>
  log.records.filter((r) => r.level === 'warn' && r.message.includes('dropping the connection without acknowledging it'));

/**
 * The actor's per-connection set of unsettled inbound acknowledgments.  It is
 * private and nothing outside the actor reads it; a settled entry left in it
 * changes no behaviour and only grows the set for the connection's lifetime,
 * so its size is the only observation there is.
 */
function unsettledInboundAcknowledgments(actor: TestMqttActor): number {
  return (actor as unknown as { readonly inboundAcknowledgments: ReadonlySet<unknown> }).inboundAcknowledgments.size;
}

describe('MqttActor inbound acknowledgment settles once and dies with its connection (#977)', () => {
  test('a reply that arrives after the deadline dropped the connection releases nothing', async () => {
    const { sys, scheduler, log } = makeVirtualSystem();
    try {
      const mqttOptions = MqttOptions.create()
        .withBrokerUrl('mqtt://x')
        .withAcknowledgmentTimeoutMs(1_000)
        .withReconnect({ initialDelayMs: 60_000, randomFactor: 0 });
      const actor = new TestMqttActor({ options: mqttOptions, ctorSubs: [{ topic: 'orders/#', qos: 1 }] });
      let finish: () => void = () => undefined;
      actor.gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      await boot(sys, actor);
      const client = actor.module.last();
      client.firePublish('orders/1', enc.encode('{}'), { ...qos1 });
      await awaitCondition(() => actor.startedCount === 1, { timeoutMs: 4_000, label: 'onMessage began' });

      scheduler.advance(1_000);
      expect(client.endedForcefully).toBe(true);
      expect(abandonments(log)).toHaveLength(1);

      // The handler finishes after all: its outcome has already been decided.
      finish();
      await awaitCondition(() => actor.inbound.length === 1, { timeoutMs: 4_000, label: 'onMessage finished late' });
      await sleep(SETTLE_MS); // the claim is "nothing released"; see SETTLE_MS
      expect(client.released).toEqual([]);
      expect(abandonments(log)).toHaveLength(1);
    } finally {
      await sys.terminate();
    }
  });

  test('after the connection dropped and the actor reconnected, a late reply releases nothing on the old client', async () => {
    const { sys, scheduler } = makeVirtualSystem();
    try {
      const mqttOptions = MqttOptions.create()
        .withBrokerUrl('mqtt://x')
        .withAcknowledgmentTimeoutMs(10_000)
        .withReconnect({ initialDelayMs: 100, randomFactor: 0 });
      const actor = new TestMqttActor({ options: mqttOptions, ctorSubs: [{ topic: 'orders/#', qos: 1 }] });
      let finish: () => void = () => undefined;
      actor.gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      await boot(sys, actor);
      const old = actor.module.last();
      old.firePublish('orders/1', enc.encode('{}'), { ...qos1 });
      await awaitCondition(() => actor.startedCount === 1, { timeoutMs: 4_000, label: 'onMessage began' });

      old.fireClose();
      // The reconnect attempt tears the old connection down before it dials,
      // so a second client means the teardown has run.  (Its `connected`
      // signal waits in the mailbox behind the gated message.)
      scheduler.advance(100);
      await awaitCondition(() => actor.module.clients.length === 2, {
        timeoutMs: 4_000,
        label: 'the actor tore the old connection down and dialled again',
      });

      finish();
      await awaitCondition(() => actor.inbound.length === 1, { timeoutMs: 4_000, label: 'onMessage finished late' });
      await sleep(SETTLE_MS); // the claim is "nothing released"; see SETTLE_MS
      // A PUBACK on the old client would acknowledge on a connection the
      // broker has already given up on, for a message it is redelivering.
      expect(old.released).toEqual([]);
      expect(actor.module.last().released).toEqual([]);
    } finally {
      await sys.terminate();
    }
  });

  test('after the connection was torn down, the deadline neither fires an abandon nor warns', async () => {
    const { sys, scheduler, log } = makeVirtualSystem();
    let finish: () => void = () => undefined;
    try {
      const mqttOptions = MqttOptions.create()
        .withBrokerUrl('mqtt://x')
        .withAcknowledgmentTimeoutMs(10_000)
        .withReconnect({ initialDelayMs: 100, randomFactor: 0 });
      const actor = new TestMqttActor({ options: mqttOptions, ctorSubs: [{ topic: 'orders/#', qos: 1 }] });
      actor.gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      await boot(sys, actor);
      const old = actor.module.last();
      old.firePublish('orders/1', enc.encode('{}'), { ...qos1 });
      await awaitCondition(() => actor.startedCount === 1, { timeoutMs: 4_000, label: 'onMessage began' });

      old.fireClose();
      scheduler.advance(100);
      await awaitCondition(() => actor.module.clients.length === 2, {
        timeoutMs: 4_000,
        label: 'the actor tore the old connection down and dialled again',
      });
      expect(unsettledInboundAcknowledgments(actor)).toBe(0);

      // The handler is still running: only the deadline could settle it now.
      scheduler.advance(10_000);
      expect(old.endedForcefully).toBe(false);
      expect(actor.module.last().endedForcefully).toBe(false);
      expect(abandonments(log)).toEqual([]);
    } finally {
      finish();
      await sys.terminate();
    }
  });

  test('an onInvalidMessage that rethrows drops the connection at once, not at the deadline', async () => {
    const { sys } = makeVirtualSystem();
    try {
      const mqttOptions = MqttOptions.create()
        .withBrokerUrl('mqtt://x')
        .withAcknowledgmentTimeoutMs(30_000)
        .withReconnect({ initialDelayMs: 60_000, randomFactor: 0 });
      const actor = new TestMqttActor({ options: mqttOptions, ctorSubs: [{ topic: 'orders/#', qos: 1 }] });
      actor.decodeOnReceive = true;
      actor.rethrowInvalid = true;
      await boot(sys, actor);
      const client = actor.module.last();
      client.firePublish('orders/1', enc.encode('{not json'), { ...qos1 });
      // Virtual time never moves here, so the 30 s deadline cannot be what
      // drops the connection — only the failure itself can.
      await awaitCondition(() => client.endedForcefully, {
        timeoutMs: 1_000,
        label: 'the escalated decode error dropped the connection for redelivery',
      });
      expect(actor.decodeErrors).toHaveLength(1);
      expect(client.released).toEqual([]);
    } finally {
      await sys.terminate();
    }
  });

  test('a message dropped for redelivery takes the actor out of connected and reconnects, with no close from the client', async () => {
    const { sys, scheduler } = makeVirtualSystem();
    try {
      const inbox = new ReplyingInbox<unknown>('negative');
      const inboxRef = sys.spawn(() => inbox, 'inbox');
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withReconnect({ initialDelayMs: 100, randomFactor: 0 });
      const actor = new TestMqttActor({ options: mqttOptions, ctorSubs: [{ topic: 'orders/#', qos: 1, target: inboxRef }] });
      await boot(sys, actor);
      const client = actor.module.last();
      client.firePublish('orders/1', enc.encode('{}'), { ...qos1 });
      await awaitCondition(() => client.endedForcefully, {
        timeoutMs: 4_000,
        label: 'the refused message dropped the connection',
      });
      // The fake's forced `end` emits no `close`, so the actor has to report
      // the connection down itself rather than wait for the client to.
      await awaitCondition(() => actor.disconnectedCount === 1, {
        timeoutMs: 4_000,
        label: 'the actor saw its connection go down',
      });
      scheduler.advance(100);
      await awaitCondition(() => actor.module.clients.length === 2 && actor.connectedCount === 2, {
        timeoutMs: 4_000,
        label: 'the actor reconnected on a fresh client',
      });
    } finally {
      await sys.terminate();
    }
  });

  test('an acknowledged message leaves no deadline scheduled and nothing in the unsettled set', async () => {
    const { sys, scheduler } = makeVirtualSystem();
    try {
      const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withAcknowledgmentTimeoutMs(10_000);
      const actor = new TestMqttActor({ options: mqttOptions, ctorSubs: [{ topic: 'orders/#', qos: 1 }] });
      await boot(sys, actor);
      const client = actor.module.last();
      const scheduledBefore = scheduler.pendingCount;
      for (let i = 1; i <= 3; i++) {
        client.firePublish(`orders/${i}`, enc.encode('{}'), { ...qos1 });
      }
      await awaitCondition(() => client.released.length === 3, {
        timeoutMs: 4_000,
        label: 'every processed message was released',
      });
      expect(scheduler.pendingCount).toBe(scheduledBefore);
      expect(unsettledInboundAcknowledgments(actor)).toBe(0);
    } finally {
      await sys.terminate();
    }
  });
});

describe('MqttActor inbound acknowledgment handed over after it settled (#977)', () => {
  /** Fire `message` alone, let the outcome settle, then hand the packet over. */
  async function settleThenHandOver(
    sys: ActorSystem,
    qos: MqttQos,
    reply: 'acknowledge' | 'negative',
  ): Promise<{ readonly client: FakeMqttClient; readonly packet: MqttInboundPacketLike }> {
    const inbox = new ReplyingInbox<unknown>(reply);
    const inboxRef = sys.spawn(() => inbox, 'inbox');
    const mqttOptions = MqttOptions.create().withBrokerUrl('mqtt://x').withReconnect({ initialDelayMs: 60_000, randomFactor: 0 });
    const actor = new TestMqttActor({ options: mqttOptions, ctorSubs: [{ topic: 'orders/#', qos, target: inboxRef }] });
    await boot(sys, actor);
    const client = actor.module.last();
    const packet: MqttInboundPacketLike = { qos };
    client.fireMessage('orders/1', enc.encode('{}'), packet);
    await awaitCondition(() => inbox.received.length === 1, { timeoutMs: 4_000, label: 'the target got the message' });
    await awaitCondition(() => unsettledInboundAcknowledgments(actor) === 0, {
      timeoutMs: 4_000,
      label: "the target's reply settled the acknowledgment",
    });
    client.handOverLate(packet);
    return { client, packet };
  }

  test('an acknowledged message is released at once', async () => {
    const { sys } = makeVirtualSystem();
    try {
      const { client, packet } = await settleThenHandOver(sys, 1, 'acknowledge');
      expect(client.released).toEqual([packet]);
    } finally {
      await sys.terminate();
    }
  });

  test('a failed QoS 0 message is released at once — there is nothing to redeliver', async () => {
    const { sys } = makeVirtualSystem();
    try {
      const { client, packet } = await settleThenHandOver(sys, 0, 'negative');
      expect(client.released).toEqual([packet]);
    } finally {
      await sys.terminate();
    }
  });

  test('a failed QoS 1 message is never released', async () => {
    const { sys } = makeVirtualSystem();
    try {
      const { client } = await settleThenHandOver(sys, 1, 'negative');
      expect(client.released).toEqual([]);
      expect(client.endedForcefully).toBe(true);
    } finally {
      await sys.terminate();
    }
  });
});
