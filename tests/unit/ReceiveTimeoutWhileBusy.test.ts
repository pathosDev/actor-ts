/**
 * `ReceiveTimeout` measures idleness, so time spent handling a message, in
 * `preStart` or in a restart is not counted (#922).
 *
 * The timer used to run on through a handler and re-arm only once the
 * handler returned, and nothing invalidated a `receiveTimeout` command it had
 * already queued meanwhile: an actor busy for longer than its timeout was
 * told it had been idle the moment it finished — and, since that delivery is
 * itself a message, again on every interval after.  Under a `ManualScheduler`
 * the timer fires exactly when the case says, so each window is crossed on
 * purpose rather than waited for.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Actor } from '../../src/Actor.js';
import { ReceiveTimeout } from '../../src/SystemMessages.js';
import type { ManualScheduler } from '../../src/testkit/ManualScheduler.js';
import { TestKit } from '../../src/testkit/TestKit.js';
import { awaitCondition } from '../util/AwaitCondition.js';

const TIMEOUT_MS = 100;

/** What the actor saw, in order. */
const events: string[] = [];

/** A promise the case resolves when it wants the actor's work to finish. */
type Gate = { readonly promise: Promise<void>; readonly open: () => void };

function gate(): Gate {
  let open = (): void => {};
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

let kits: TestKit[] = [];

afterEach(async () => {
  for (const kit of kits) await kit.shutdown();
  kits = [];
  events.length = 0;
});

function start(name: string): { kit: TestKit; scheduler: ManualScheduler } {
  const { kit, scheduler } = TestKit.withManualScheduler(name);
  kits.push(kit);
  return { kit, scheduler };
}

/** Let every queued turn run: the scheduler is virtual, the mailbox is not. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  // An absence: the case asserts that nothing arrived, so there is nothing to
  // poll for; this only lets the turns already queued run.
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
}

describe('ReceiveTimeout does not count time spent working (#922)', () => {
  test('a handler longer than the timeout is not followed by ReceiveTimeout', async () => {
    const work = gate();
    class Busy extends Actor<unknown> {
      override preStart(): void { this.context.setReceiveTimeout(TIMEOUT_MS); }
      override async onReceive(message: unknown): Promise<void> {
        if (message === ReceiveTimeout.instance) { events.push('timeout'); return; }
        events.push('work');
        await work.promise;
        events.push('done');
      }
    }
    const { kit, scheduler } = start('rt-busy');
    const ref = kit.system.spawn(Busy, 'busy');
    ref.tell('work');
    await awaitCondition(() => events.includes('work'), { timeoutMs: 2_000, label: 'the handler started' });

    scheduler.advance(TIMEOUT_MS * 3);
    work.open();
    await awaitCondition(() => events.includes('done'), { timeoutMs: 2_000, label: 'the handler finished' });
    await settle();
    expect(events).toEqual(['work', 'done']);

    // The other direction: idle for the whole window after it, it fires.
    scheduler.advance(TIMEOUT_MS);
    await awaitCondition(() => events.includes('timeout'), { timeoutMs: 2_000, label: 'the idle window ran out' });
    expect(events).toEqual(['work', 'done', 'timeout']);
  });

  test('a preStart longer than the timeout does not trip it', async () => {
    const startup = gate();
    class SlowStart extends Actor<unknown> {
      override async preStart(): Promise<void> {
        this.context.setReceiveTimeout(TIMEOUT_MS);
        await startup.promise;
        events.push('started');
      }
      override onReceive(message: unknown): void {
        if (message === ReceiveTimeout.instance) events.push('timeout');
      }
    }
    const { kit, scheduler } = start('rt-slow-start');
    kit.system.spawn(SlowStart, 'slow');
    await settle();

    scheduler.advance(TIMEOUT_MS * 2);
    startup.open();
    await awaitCondition(() => events.includes('started'), { timeoutMs: 2_000, label: 'preStart finished' });
    await settle();
    expect(events).toEqual(['started']);

    scheduler.advance(TIMEOUT_MS);
    await awaitCondition(() => events.includes('timeout'), { timeoutMs: 2_000, label: 'the idle window ran out' });
  });

  test('a restart longer than the timeout does not trip it', async () => {
    const restart = gate();
    class SlowRestart extends Actor<unknown> {
      override preStart(): void { this.context.setReceiveTimeout(TIMEOUT_MS); }
      override async postRestart(): Promise<void> {
        this.preStart();
        await restart.promise;
        events.push('restarted');
      }
      override onReceive(message: unknown): void {
        if (message === ReceiveTimeout.instance) { events.push('timeout'); return; }
        throw new Error('boom');
      }
    }
    const { kit, scheduler } = start('rt-slow-restart');
    const ref = kit.system.spawn(SlowRestart, 'slow');
    await settle();
    ref.tell('fail');
    await settle();

    scheduler.advance(TIMEOUT_MS * 2);
    restart.open();
    await awaitCondition(() => events.includes('restarted'), { timeoutMs: 2_000, label: 'the restart finished' });
    await settle();
    expect(events).toEqual(['restarted']);

    scheduler.advance(TIMEOUT_MS);
    await awaitCondition(() => events.includes('timeout'), { timeoutMs: 2_000, label: 'the idle window ran out' });
  });
});
