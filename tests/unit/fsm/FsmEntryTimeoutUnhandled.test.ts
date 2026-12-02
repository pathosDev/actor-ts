/**
 * The FSM enters its initial state like any other, and gains state timeouts
 * and an unhandled-message handler (#640).
 *
 * - The initial state's `onEnter` ran only on a transition back into it, so
 *   the same state behaved differently depending on how the FSM got there.
 * - `forMax(state, ms, handler)` leaves a state that went `ms` without a
 *   message; the window starts on entry and again after every handled message.
 * - `whenUnhandled` receives what a state does not handle — no `when` for the
 *   state, or a handler answering `notHandled()` — instead of a warn and drop.
 * - A throwing transition listener is logged, not swallowed.
 *
 * State timeouts run under a `ManualScheduler`, so each window is crossed on
 * purpose.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { FSM } from '../../../src/fsm/index.js';
import type { ManualScheduler } from '../../../src/testkit/ManualScheduler.js';
import { TestKit } from '../../../src/testkit/TestKit.js';
import { awaitCondition } from '../../util/AwaitCondition.js';
import { RecordingLogger } from '../../util/RecordingLogger.js';

type DoorState = 'closed' | 'open' | 'jammed';
type DoorCommand = 'open' | 'close' | 'kick' | 'poke';

/** What the door did, in order. */
const events: string[] = [];

const OPEN_FOR_MS = 1_000;

class Door extends FSM<DoorState, number, DoorCommand> {
  constructor() {
    super('closed', 0);
    this.when('closed', (opens, message) => {
      if (message === 'open') return this.goto('open', opens + 1);
      if (message === 'kick') return this.notHandled();
      if (message === 'poke') events.push(`timers:${this.context.timers.activeKeys().length}`);
      return this.stay(opens);
    });
    this.when('open', (opens, message) => (message === 'close' ? this.goto('closed', opens) : this.stay(opens)));
    // No `when('jammed')` at all.
    this.onEnter('closed', () => {
      events.push('enter:closed');
    });
    this.onEnter('open', () => {
      events.push('enter:open');
    });
    this.forMax('open', OPEN_FOR_MS, (opens) => {
      events.push('timeout:open');
      return this.goto('closed', opens);
    });
    this.whenUnhandled((opens, message) => {
      events.push(`unhandled:${message}`);
      return message === 'kick' ? this.goto('jammed', opens) : this.stay(opens);
    });
  }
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

/** Let the turns already queued run; the scheduler is virtual, the mailbox is not. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  // An absence is asserted after this, so there is nothing to poll for; it
  // only lets the queued turns run.
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
}

describe('FSM entry, state timeouts and unhandled messages (#640)', () => {
  test("the initial state's onEnter runs when the FSM starts", async () => {
    const { kit } = start('fsm-initial-enter');
    kit.system.spawn(Door, 'door');

    await awaitCondition(() => events.includes('enter:closed'), { timeoutMs: 2_000, label: 'the initial state was entered' });
    expect(events).toEqual(['enter:closed']);
  });

  test('forMax leaves a state that went its window without a message', async () => {
    const { kit, scheduler } = start('fsm-for-max');
    const door = kit.system.spawn(Door, 'door');
    door.tell('open');
    await awaitCondition(() => events.includes('enter:open'), { timeoutMs: 2_000, label: 'the door opened' });

    scheduler.advance(OPEN_FOR_MS);
    await awaitCondition(() => events.includes('timeout:open'), { timeoutMs: 2_000, label: 'the state timed out' });
    await awaitCondition(() => events.filter((event) => event === 'enter:closed').length === 2, {
      timeoutMs: 2_000,
      label: 'the timeout handler closed the door',
    });
  });

  test('a message in the state starts the window over', async () => {
    const { kit, scheduler } = start('fsm-for-max-reset');
    const door = kit.system.spawn(Door, 'door');
    door.tell('open');
    await awaitCondition(() => events.includes('enter:open'), { timeoutMs: 2_000, label: 'the door opened' });

    scheduler.advance(OPEN_FOR_MS - 1);
    door.tell('poke');
    await settle();
    scheduler.advance(OPEN_FOR_MS - 1);
    await settle();
    expect(events).not.toContain('timeout:open');

    scheduler.advance(1);
    await awaitCondition(() => events.includes('timeout:open'), { timeoutMs: 2_000, label: 'the restarted window ran out' });
  });

  test('leaving the state cancels its window', async () => {
    const { kit, scheduler } = start('fsm-for-max-left');
    const door = kit.system.spawn(Door, 'door');
    door.tell('open');
    door.tell('close');
    await awaitCondition(() => events.filter((event) => event === 'enter:closed').length === 2, {
      timeoutMs: 2_000,
      label: 'the door opened and closed',
    });

    scheduler.advance(OPEN_FOR_MS * 2);
    await settle();
    expect(events).not.toContain('timeout:open');
  });

  test('leaving the state stops its timer, not only its effect', async () => {
    const { kit } = start('fsm-for-max-timer-gone');
    const door = kit.system.spawn(Door, 'door');
    door.tell('open');
    door.tell('close');
    door.tell('poke');
    await awaitCondition(() => events.some((event) => event.startsWith('timers:')), {
      timeoutMs: 2_000,
      label: 'the closed door reported its timers',
    });
    expect(events).toContain('timers:0');
  });

  test('a timeout that fired for an earlier visit does not end the next one early', async () => {
    const { kit, scheduler } = start('fsm-for-max-stale');
    const door = kit.system.spawn(Door, 'door');
    door.tell('open');
    await awaitCondition(() => events.includes('enter:open'), { timeoutMs: 2_000, label: 'the door opened' });

    // Close and open again, and let the first visit's window run out while
    // both are still queued: its tick lands behind them, in the second visit.
    door.tell('close');
    door.tell('open');
    scheduler.advance(OPEN_FOR_MS);
    await awaitCondition(() => events.filter((event) => event === 'enter:open').length === 2, {
      timeoutMs: 2_000,
      label: 'the door opened a second time',
    });
    await settle();
    expect(events).not.toContain('timeout:open');

    scheduler.advance(OPEN_FOR_MS);
    await awaitCondition(() => events.includes('timeout:open'), { timeoutMs: 2_000, label: 'the second visit timed out' });
  });

  test('whenUnhandled receives what a handler passes on, and what a state has no handler for', async () => {
    const { kit } = start('fsm-unhandled');
    const door = kit.system.spawn(Door, 'door');
    door.tell('kick');
    await awaitCondition(() => events.includes('unhandled:kick'), { timeoutMs: 2_000, label: 'the handler passed the kick on' });

    // Jammed has no `when` handler, so everything goes to whenUnhandled.
    door.tell('open');
    await awaitCondition(() => events.includes('unhandled:open'), { timeoutMs: 2_000, label: 'the jammed door passed it on' });
  });

  test('a throwing transition listener is logged, not swallowed', async () => {
    const logger = new RecordingLogger();
    const system = ActorSystem.create('fsm-listener', ActorSystemOptions.create().withLogger(logger));
    class Noisy extends FSM<DoorState, number, DoorCommand> {
      constructor() {
        super('closed', 0);
        this.when('closed', (opens) => this.goto('open', opens + 1));
        this.when('open', (opens) => this.stay(opens));
        this.onTransition(() => {
          throw new Error('listener failed');
        });
      }
    }
    try {
      system.spawn(Noisy, 'noisy').tell('open');
      await awaitCondition(() => logger.records.some((record) => record.message.includes('onTransition listener threw')), {
        timeoutMs: 2_000,
        label: 'the listener failure was logged',
      });
    } finally {
      await system.terminate();
    }
  });
});
