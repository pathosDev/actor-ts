/**
 * `startTimerWithFixedDelay` measures its interval from the end of the
 * previous tick's handling, so a slow handler has one tick pending, never a
 * backlog (#921).  `startTimerAtFixedRate` keeps the wall-clock cadence the
 * fixed-delay name used to deliver by mistake.
 *
 * Under a `ManualScheduler` every interval is crossed on purpose; a gate the
 * case opens decides when a handler finishes.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Actor } from '../../src/Actor.js';
import { ActorOptions } from '../../src/ActorOptions.js';
import { TestKit } from '../../src/testkit/TestKit.js';
import type { ManualScheduler } from '../../src/testkit/ManualScheduler.js';
import { awaitCondition } from '../util/AwaitCondition.js';

const INTERVAL_MS = 100;

type Gate = { readonly promise: Promise<void>; readonly open: () => void };

function gate(): Gate {
  let open = (): void => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** What the actor handled, in order. */
const handled: string[] = [];
let kits: TestKit[] = [];

afterEach(async () => {
  for (const kit of kits) await kit.shutdown();
  kits = [];
  handled.length = 0;
});

function start(name: string): { kit: TestKit; scheduler: ManualScheduler } {
  const { kit, scheduler } = TestKit.withManualScheduler(name);
  kits.push(kit);
  return { kit, scheduler };
}

/** Let the turns already queued run; the scheduler is virtual, the mailbox is not. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  // An absence is asserted after this, so there is nothing to poll for; it
  // only lets the queued turns run.
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
}

const ticks = (): number => handled.filter((entry) => entry === 'tick').length;

/** Ticks on `mode`'s timer; the first tick blocks until `slow` opens. */
function slowTicker(mode: 'fixed-delay' | 'fixed-rate', slow: Gate): new () => Actor<'tick'> {
  return class SlowTicker extends Actor<'tick'> {
    override preStart(): void {
      if (mode === 'fixed-delay') this.context.timers.startTimerWithFixedDelay('t', 'tick', INTERVAL_MS);
      else this.context.timers.startTimerAtFixedRate('t', 'tick', INTERVAL_MS);
    }
    override async onReceive(): Promise<void> {
      handled.push('tick');
      if (ticks() === 1) await slow.promise;
    }
  };
}

describe('startTimerWithFixedDelay leaves at most one tick pending (#921)', () => {
  test('a handler slower than the interval does not accumulate ticks', async () => {
    const slow = gate();
    const { kit, scheduler } = start('fixed-delay-slow');
    kit.system.spawn(slowTicker('fixed-delay', slow), 'ticker');
    await settle();

    scheduler.advance(INTERVAL_MS);
    await awaitCondition(() => ticks() === 1, { timeoutMs: 2_000, label: 'the first tick is being handled' });
    // Five intervals pass while the first tick is still being handled.
    scheduler.advance(INTERVAL_MS * 5);
    slow.open();
    await settle();
    expect(ticks()).toBe(1);

    // The next tick comes one interval after the first was handled.
    scheduler.advance(INTERVAL_MS);
    await awaitCondition(() => ticks() === 2, { timeoutMs: 2_000, label: 'the next tick, an interval later' });
  });

  test('startTimerAtFixedRate keeps the wall-clock cadence and its backlog', async () => {
    const slow = gate();
    const { kit, scheduler } = start('fixed-rate-slow');
    kit.system.spawn(slowTicker('fixed-rate', slow), 'ticker');
    await settle();

    scheduler.advance(INTERVAL_MS);
    await awaitCondition(() => ticks() === 1, { timeoutMs: 2_000, label: 'the first tick is being handled' });
    scheduler.advance(INTERVAL_MS * 5);
    slow.open();

    await awaitCondition(() => ticks() === 6, { timeoutMs: 2_000, label: 'the five ticks that queued up meanwhile' });
  });

  test('a tick a bounded mailbox drops does not stop the timer', async () => {
    const busy = gate();
    class Bounded extends Actor<string> {
      override preStart(): void {
        this.context.timers.startTimerWithFixedDelay('t', 'tick', INTERVAL_MS);
      }
      override async onReceive(message: string): Promise<void> {
        handled.push(message);
        if (message === 'work') await busy.promise;
      }
    }
    const { kit, scheduler } = start('fixed-delay-dropped');
    const boundedOptions = ActorOptions.create<string>().withMailboxCapacity(1).withMailboxOverflow('drop-new');
    const ref = kit.system.spawn(Bounded, 'bounded', boundedOptions);
    ref.tell('work');
    await awaitCondition(() => handled.includes('work'), { timeoutMs: 2_000, label: 'the work started' });
    ref.tell('filler');

    // The tick finds the mailbox full and is dropped.
    scheduler.advance(INTERVAL_MS);
    busy.open();
    await awaitCondition(() => handled.includes('filler'), { timeoutMs: 2_000, label: 'the queue drained' });
    expect(ticks()).toBe(0);

    scheduler.advance(INTERVAL_MS);
    await awaitCondition(() => ticks() === 1, { timeoutMs: 2_000, label: 'the timer carried on after the drop' });
  });

  test('a stashed tick replayed later does not start a second chain of ticks', async () => {
    // The tick passes the dispatch tail twice — once when it is stashed, once
    // when it is replayed — and only the first may arm the next one.
    class Stasher extends Actor<string> {
      private stashedOnce = false;
      override preStart(): void {
        this.context.timers.startTimerWithFixedDelay('t', 'tick', INTERVAL_MS);
      }
      override onReceive(message: string): void {
        if (message === 'release') {
          this.context.unstashAll();
          return;
        }
        if (!this.stashedOnce) {
          this.stashedOnce = true;
          this.context.stash();
          return;
        }
        handled.push('tick');
      }
    }
    const { kit, scheduler } = start('fixed-delay-stash');
    const ref = kit.system.spawn(Stasher, 'stasher');
    await settle();

    scheduler.advance(INTERVAL_MS);
    await settle();
    ref.tell('release');
    await awaitCondition(() => ticks() === 1, { timeoutMs: 2_000, label: 'the stashed tick was replayed' });

    scheduler.advance(INTERVAL_MS);
    await awaitCondition(() => ticks() === 2, { timeoutMs: 2_000, label: 'the next tick' });
    await settle();
    expect(ticks()).toBe(2);
  });

  test('cancelling while a tick is being handled stops the timer', async () => {
    class Canceller extends Actor<'tick'> {
      override preStart(): void {
        this.context.timers.startTimerWithFixedDelay('t', 'tick', INTERVAL_MS);
      }
      override onReceive(): void {
        handled.push('tick');
        this.context.timers.cancel('t');
      }
    }
    const { kit, scheduler } = start('fixed-delay-cancel');
    kit.system.spawn(Canceller, 'canceller');
    await settle();

    scheduler.advance(INTERVAL_MS);
    await awaitCondition(() => ticks() === 1, { timeoutMs: 2_000, label: 'the tick was handled' });
    scheduler.advance(INTERVAL_MS * 3);
    await settle();

    expect(ticks()).toBe(1);
  });
});
