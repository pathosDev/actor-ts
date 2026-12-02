/**
 * #1319, end to end: a death notification a typed behavior parks through
 * `Behaviors.withStash` must survive a load-shedding mailbox after the
 * replay.  `watchWith` is the case that round-trips at all (a bare
 * `Terminated` is dead-lettered on replay by the retired-watch gate, #1098),
 * and it is also the case no message-shaped test can recognise: the behavior
 * is handed the watcher's own protocol message, while only the envelope says
 * it is a death notification.
 *
 * The watcher sits on a two-slot `drop-head` mailbox.  After the replay puts
 * the notification at the head of the queue, a burst of filler arrives while
 * the watcher is still busy, which is exactly when `drop-head` evicts the
 * head.  Without the marker the notification is the first thing to go.
 */
import { describe, expect, test } from 'bun:test';
import { match } from 'ts-pattern';
import { Actor } from '../../../src/Actor.js';
import type { ActorRef } from '../../../src/ActorRef.js';
import { ActorOptions } from '../../../src/ActorOptions.js';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { LogLevel, NoopLogger } from '../../../src/Logger.js';
import { BoundedMailbox } from '../../../src/mailbox/BoundedMailbox.js';
import { Behaviors, typedActor, type Behavior, type StashBuffer, type TypedActorContext } from '../../../src/typed/index.js';
import { awaitCondition } from '../../util/AwaitCondition.js';

type DieMessage = { readonly kind: 'die' };

class DyingTarget extends Actor<DieMessage> {
  override onReceive(message: DieMessage): void {
    match(message)
      .with({ kind: 'die' }, () => this.onDie())
      .exhaustive();
  }

  private onDie(): void {
    this.self.stop();
  }
}

type WatchMessage = { readonly kind: 'watch'; readonly target: ActorRef<DieMessage> };
type TargetDiedMessage = { readonly kind: 'target-died' };
type ReplayMessage = { readonly kind: 'replay' };
type FillerMessage = { readonly kind: 'filler'; readonly n: number };
type WatcherMessage = WatchMessage | TargetDiedMessage | ReplayMessage | FillerMessage;

const seen = { watched: false, stashed: false, died: false, fillers: 0 };

/** A busy-wait, so the burst lands while the watcher is still in its handler. */
const busyFor = (ms: number): void => {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    /* hold the turn */
  }
};

const onWatch = (context: TypedActorContext<WatcherMessage>, message: WatchMessage): Behavior<WatcherMessage> => {
  context.watchWith(message.target, { kind: 'target-died' });
  seen.watched = true;
  return Behaviors.same;
};

const onTargetDied = (
  stash: StashBuffer<WatcherMessage>,
  message: TargetDiedMessage,
  replayed: { value: boolean },
): Behavior<WatcherMessage> => {
  if (!replayed.value) {
    stash.stash(message);
    seen.stashed = true;
    return Behaviors.same;
  }
  seen.died = true;
  return Behaviors.same;
};

const onReplay = (
  self: ActorRef<WatcherMessage>,
  stash: StashBuffer<WatcherMessage>,
  replayed: { value: boolean },
): Behavior<WatcherMessage> => {
  replayed.value = true;
  stash.unstashAll();
  // The burst, sent while this turn is still running: the notification now
  // heads a two-slot queue, and every filler past the second evicts the head.
  for (let n = 0; n < 8; n++) self.tell({ kind: 'filler', n });
  busyFor(20);
  return Behaviors.same;
};

const onFiller = (): Behavior<WatcherMessage> => {
  seen.fillers += 1;
  return Behaviors.same;
};

const watcher = (): Behavior<WatcherMessage> =>
  Behaviors.withStash<WatcherMessage>(4, (stash) => {
    const replayed = { value: false };
    return Behaviors.receive<WatcherMessage>((context, message) =>
      match(message)
        .with({ kind: 'watch' }, (m) => onWatch(context, m))
        .with({ kind: 'target-died' }, (m) => onTargetDied(stash, m, replayed))
        .with({ kind: 'replay' }, () => onReplay(context.self, stash, replayed))
        .with({ kind: 'filler' }, () => onFiller())
        .exhaustive(),
    );
  });

describe('a death notification parked in a typed stash survives a drop-head replay (#1319)', () => {
  test('the watchWith message is still handled after the burst', async () => {
    const systemOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const system = ActorSystem.create('1319-typed-stash-drop-head', systemOptions);
    try {
      const watcherOptions = ActorOptions.create<WatcherMessage>().withMailbox(
        () => new BoundedMailbox<WatcherMessage>({ capacity: 2, overflow: 'drop-head' }),
      );
      const watcherRef = system.spawnAnonymous(typedActor<WatcherMessage>(watcher()), watcherOptions);
      const target = system.spawn(DyingTarget, 'target');

      watcherRef.tell({ kind: 'watch', target });
      await awaitCondition(() => seen.watched, { timeoutMs: 4_000, label: 'the watcher watched' });
      target.tell({ kind: 'die' });
      await awaitCondition(() => seen.stashed, { timeoutMs: 4_000, label: 'the notification was stashed' });

      watcherRef.tell({ kind: 'replay' });
      await awaitCondition(() => seen.fillers > 0, { timeoutMs: 4_000, label: 'the burst was handled' });
      await awaitCondition(() => seen.died, { timeoutMs: 2_000, label: 'the replayed death notification was handled' });

      // The burst really did overflow: some filler was shed, the notification was not.
      expect(seen.fillers).toBeLessThan(8);
    } finally {
      await system.terminate();
    }
  });
});
