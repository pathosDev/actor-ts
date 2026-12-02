import { afterEach, describe, expect, test } from 'bun:test';
import { match } from 'ts-pattern';
import { Actor } from '../../../../../src/Actor.js';
import { ActorOptions } from '../../../../../src/ActorOptions.js';
import type { ActorRef } from '../../../../../src/ActorRef.js';
import type { ActorSystem } from '../../../../../src/ActorSystem.js';
import type { Config } from '../../../../../src/config/Config.js';
import { BrokerActor } from '../../../../../src/io/broker/BrokerActor.js';
import type { BrokerCommonOptionsType } from '../../../../../src/io/broker/BrokerOptions.js';
import { PriorityMailbox } from '../../../../../src/mailbox/PriorityMailbox.js';
import { gracefulStop } from '../../../../../src/pattern/GracefulStop.js';
import { Terminated } from '../../../../../src/SystemMessages.js';
import { awaitCondition } from '../../../../util/AwaitCondition.js';
import { createTestActorSystem } from '../../../../util/TestActorSystem.js';

/**
 * A subscriber that stops and is re-spawned under the same name is a new
 * incarnation: same address, new uid.  The broker's registry is keyed by the
 * address, so the order in which it sees the predecessor's `Terminated` and the
 * successor's subscribe decides what happens (#1238).
 *
 * With the default FIFO mailbox the order is fixed: a cell tells its watchers
 * before its parent frees the name, so the `Terminated` is queued before a
 * successor can even exist.  A priority mailbox can rank the subscribe ahead
 * of the signal, and that is the order the registry used to get wrong — the
 * successor was never watched, its subscribe reused the dead ref, and the
 * late `Terminated` then removed the successor's subscription.
 */

type SubscribeCommand = {
  readonly kind: 'subscribe';
  readonly topic: string;
  readonly subscriber: ActorRef<unknown>;
};
type FanOutCommand = { readonly kind: 'fan-out'; readonly topic: string; readonly payload: string };
type GateCommand = { readonly kind: 'gate'; readonly open: Promise<void> };
type FlushCommand = { readonly kind: 'flush'; readonly done: () => void };
type IncarnationCommand = SubscribeCommand | FanOutCommand | GateCommand | FlushCommand;

type IncarnationOptions = BrokerCommonOptionsType & { readonly endpoint?: string };

class IncarnationBroker extends BrokerActor<IncarnationOptions, IncarnationCommand, string, string> {
  constructor(options: Partial<IncarnationOptions> = {}) {
    super(options);
  }

  protected configKey(): string {
    return 'actor-ts.io.broker.incarnation';
  }
  protected builtInDefaultOptions(): Partial<IncarnationOptions> {
    return { endpoint: 'incarnation:1' };
  }
  protected readOptionsFromConfig(_config: Config): Partial<IncarnationOptions> {
    return {};
  }
  protected requiredOptions(): ReadonlyArray<keyof IncarnationOptions> {
    return ['endpoint'];
  }
  protected endpointLabel(): string {
    return this.options.endpoint ?? '<none>';
  }
  protected async connectImplementation(): Promise<void> {
    /* nothing to open */
  }
  protected async disconnectImplementation(): Promise<void> {
    /* nothing to close */
  }
  protected async dispatchOutgoing(): Promise<void> {
    /* never sends */
  }

  protected override onCommand(command: IncarnationCommand): void | Promise<void> {
    return match(command)
      .with({ kind: 'subscribe' }, (c) => this.onSubscribe(c))
      .with({ kind: 'fan-out' }, (c) => this.onFanOut(c))
      .with({ kind: 'gate' }, (c) => this.onGate(c))
      .with({ kind: 'flush' }, (c) => this.onFlush(c))
      .exhaustive();
  }

  private onSubscribe(command: SubscribeCommand): void {
    this.subscribeRef(command.topic, command.subscriber);
  }

  private onFanOut(command: FanOutCommand): void {
    this.fanOutToTopic(command.topic, command.payload);
  }

  /** Holds the mailbox until the test opens it, so later messages queue up behind it. */
  private onGate(command: GateCommand): Promise<void> {
    return command.open;
  }

  /** Answers once everything queued ahead of it has been handled. */
  private onFlush(command: FlushCommand): void {
    command.done();
  }

  publicSubscriberCount(topic: string): number {
    return this.subscriberCountForTopic(topic);
  }
  publicPrune(ref: ActorRef<unknown>): boolean {
    return this.pruneTerminatedSubscriber(ref);
  }
}

class ProbeActor extends Actor<unknown> {
  static received: Array<{ readonly instance: number; readonly message: unknown }> = [];
  static instances = 0;
  private readonly instance = ++ProbeActor.instances;
  override onReceive(message: unknown): void {
    ProbeActor.received.push({ instance: this.instance, message });
  }
}

const systems: ActorSystem[] = [];
afterEach(async () => {
  await Promise.all(systems.splice(0).map((system) => system.terminate()));
});

/**
 * Subscribe a first incarnation, hold the broker, stop it, re-spawn the name,
 * subscribe the successor, release the broker — then fan out once and report
 * which incarnation heard it.
 */
async function respawnWhileBrokerIsHeld(
  name: string,
  brokerOptions?: ActorOptions<IncarnationCommand>,
): Promise<{ broker: IncarnationBroker; ref: ActorRef<IncarnationCommand>; first: ActorRef<unknown> }> {
  ProbeActor.received = [];
  ProbeActor.instances = 0;
  const system = createTestActorSystem({ name });
  systems.push(system);

  let broker!: IncarnationBroker;
  const ref = system.spawnAnonymous(
    () => {
      broker = new IncarnationBroker();
      return broker as unknown as Actor<IncarnationCommand>;
    },
    brokerOptions as ActorOptions<unknown> | undefined,
  ) as ActorRef<IncarnationCommand>;

  const first = system.spawn(ProbeActor, 'subscriber');
  ref.tell({ kind: 'subscribe', topic: 'a', subscriber: first });
  await awaitCondition(() => broker !== undefined && broker.publicSubscriberCount('a') === 1, {
    label: 'the first incarnation subscribed',
  });

  let open!: () => void;
  ref.tell({
    kind: 'gate',
    open: new Promise<void>((resolve) => {
      open = resolve;
    }),
  });
  try {
    expect(await gracefulStop(first, 5_000)).toBe(true);
    // A watcher hears of the death before the parent frees the name.
    let second: ActorRef<unknown> | undefined;
    await awaitCondition(
      () => {
        try {
          second = system.spawn(ProbeActor, 'subscriber');
          return true;
        } catch {
          return false;
        }
      },
      { label: 'the name was free again', timeoutMs: 5_000 },
    );
    expect(second!.path.toString()).toBe(first.path.toString());
    expect(second!.path.uid).not.toBe(first.path.uid);
    ref.tell({ kind: 'subscribe', topic: 'a', subscriber: second! });
  } finally {
    open();
  }
  return { broker, ref, first };
}

/**
 * Wait until the broker has handled everything queued ahead of a flush.  The
 * priority test ranks a flush below `Terminated`, so it is the last thing in
 * the queue there as well.
 */
function flush(ref: ActorRef<IncarnationCommand>): Promise<void> {
  return new Promise<void>((resolve) => {
    ref.tell({ kind: 'flush', done: resolve });
  });
}

async function expectOnlyTheSuccessorHears(broker: IncarnationBroker, ref: ActorRef<IncarnationCommand>): Promise<void> {
  // Both queued messages have to be through before the registry is read.
  await flush(ref);
  expect(broker.publicSubscriberCount('a')).toBe(1);
  ref.tell({ kind: 'fan-out', topic: 'a', payload: 'after' });
  await awaitCondition(() => ProbeActor.received.length >= 1, {
    label: 'the fan-out reached a subscriber',
  });
  // The predecessor is stopped, so a tell to it can only dead-letter: the
  // received list cannot grow behind this read.
  expect(ProbeActor.received).toEqual([{ instance: 2, message: 'after' }]);
}

describe('BrokerActor — a re-spawned subscriber at the same name (#1238)', () => {
  test("FIFO mailbox: the predecessor's Terminated is processed first, and the successor keeps its subscription", async () => {
    const { broker, ref } = await respawnWhileBrokerIsHeld('broker-incarnation-fifo');
    await expectOnlyTheSuccessorHears(broker, ref);
  });

  test("priority mailbox: the successor subscribes before the predecessor's Terminated, and keeps its subscription", async () => {
    // A death ranked last: the successor's subscribe overtakes it in the queue.
    const priorityMailbox = (): PriorityMailbox<IncarnationCommand> =>
      new PriorityMailbox<IncarnationCommand>({
        priorityFor: (message) => {
          if (message instanceof Terminated) return 9;
          return (message as IncarnationCommand).kind === 'flush' ? 10 : 0;
        },
      });
    const options = ActorOptions.create<IncarnationCommand>().withMailbox(priorityMailbox);
    const { broker, ref } = await respawnWhileBrokerIsHeld('broker-incarnation-priority', options);
    await expectOnlyTheSuccessorHears(broker, ref);
  });

  test('a subclass pruning with the ref of the predecessor leaves the successor registered', async () => {
    // The base class's own path never gets this far — it unwatches the
    // predecessor, so the cell dead-letters its late signal — but
    // `pruneTerminatedSubscriber` is protected and a subclass may call it with
    // whatever ref it holds.
    const { broker, ref, first } = await respawnWhileBrokerIsHeld('broker-incarnation-prune');
    await flush(ref);
    expect(broker.publicPrune(first)).toBe(false);
    await expectOnlyTheSuccessorHears(broker, ref);
  });
});
