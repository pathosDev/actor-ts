/**
 * Async handlers in the typed Behavior DSL (#660).
 *
 * A typed handler used to be strictly synchronous, so one that needed I/O had
 * to escape into an un-awaited promise — losing both one-message-at-a-time
 * processing and the route from a failure into supervision.  A handler, and an
 * `onSignal`, may now return a promise of the next behavior.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import type { ActorRef } from '../../../src/ActorRef.js';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { LogLevel, NoopLogger } from '../../../src/Logger.js';
import { Directive, OneForOneStrategy } from '../../../src/Supervision.js';
import { Behaviors } from '../../../src/typed/index.js';
import { awaitCondition } from '../../util/AwaitCondition.js';

const systems: ActorSystem[] = [];
afterEach(async () => {
  for (const system of systems.splice(0)) await system.terminate();
});

function newSystem(name: string): ActorSystem {
  const options = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  const system = ActorSystem.create(name, options);
  systems.push(system);
  return system;
}

/** A promise the test resolves by hand. */
function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

describe('async typed handlers (#660)', () => {
  test('a handler that awaits processes messages strictly in order', async () => {
    const system = newSystem('typed-async-order');
    const events: string[] = [];
    const first = gate();
    const ref = system.spawnTypedAnonymous(
      Behaviors.receive<string>(async (_context, message) => {
        events.push(`start:${message}`);
        if (message === 'a') await first.opened;
        events.push(`end:${message}`);
        return Behaviors.same;
      }),
    );

    ref.tell('a');
    ref.tell('b');
    await awaitCondition(() => events.length >= 1, { label: 'the first message started' });
    // `b` is queued behind an `a` that is still awaiting: it must not start.
    await Promise.resolve();
    expect(events).toEqual(['start:a']);

    first.open();
    await awaitCondition(() => events.length === 4, { label: 'both messages finished' });
    expect(events).toEqual(['start:a', 'end:a', 'start:b', 'end:b']);
  });

  test('the behavior an async handler resolves to handles the next message', async () => {
    const system = newSystem('typed-async-transition');
    const seen: string[] = [];
    const counting = (count: number): ReturnType<typeof Behaviors.receive<string>> =>
      Behaviors.receive<string>(async (_context, message) => {
        await Promise.resolve();
        seen.push(`${message}:${count}`);
        return counting(count + 1);
      });
    const ref = system.spawnTypedAnonymous(counting(0));
    ref.tell('x');
    ref.tell('y');
    await awaitCondition(() => seen.length === 2, { label: 'both messages were handled' });
    expect(seen).toEqual(['x:0', 'y:1']);
  });

  test('a rejection from an awaited handler reaches the supervise strategy', async () => {
    const system = newSystem('typed-async-supervise');
    const decided: string[] = [];
    let starts = 0;
    const behavior = Behaviors.supervise(
      Behaviors.setup<string>(() => {
        starts++;
        return Behaviors.receive<string>(async (_context, message) => {
          await Promise.resolve();
          if (message === 'fail') throw new Error('async failure');
          return Behaviors.same;
        });
      }),
    ).onFailure(
      new OneForOneStrategy(
        (error) => {
          decided.push(error.message);
          return Directive.Restart;
        },
        { maxRetries: 5, withinTimeRangeMs: 1_000 },
      ),
    );
    const ref = system.spawnTypedAnonymous(behavior);
    ref.tell('fail');
    await awaitCondition(() => decided.length === 1 && starts === 2, {
      label: 'the strategy saw the async failure and restarted the behavior',
    });
    expect(decided).toEqual(['async failure']);
  });

  test('an async onSignal is awaited and its behavior takes over', async () => {
    const system = newSystem('typed-async-signal');
    const seen: string[] = [];
    let child: ActorRef<string> | null = null;
    const parent = system.spawnTypedAnonymous(
      Behaviors.setup<string>((context) => {
        child = context.spawn(
          Behaviors.receiveMessage<string>(() => Behaviors.same),
          'kid',
        );
        context.watch(child);
        return Behaviors.receiveWithSignal<string>(
          (_context, message) => {
            seen.push(`before:${message}`);
            return Behaviors.same;
          },
          async (_context, signal) => {
            await Promise.resolve();
            if (signal.kind !== 'terminated') return Behaviors.same;
            seen.push('terminated');
            return Behaviors.receive<string>((_context, message) => {
              seen.push(`after:${message}`);
              return Behaviors.same;
            });
          },
        );
      }),
    );
    await awaitCondition(() => child !== null, { label: 'the parent spawned its child' });
    child!.stop();
    await awaitCondition(() => seen.includes('terminated'), { label: 'the async signal handler ran' });
    parent.tell('ping');
    await awaitCondition(() => seen.includes('after:ping'), { label: 'the new behavior handled the next message' });
  });
});
