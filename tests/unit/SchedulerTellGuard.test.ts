import { describe, expect, test } from 'bun:test';
import { ActorPath } from '../../src/ActorPath.js';
import { ActorRef } from '../../src/ActorRef.js';
import { Scheduler } from '../../src/Scheduler.js';
import { awaitCondition } from '../util/AwaitCondition.js';

/**
 * #1212: #678 routed a scheduled *function*'s throw into the scheduler's error
 * sink, but the two message variants handed `target.tell` to the timer
 * unguarded.  A ref whose `tell` throws — a custom ref, a closed transport
 * ref, a test double — escaped as an uncaught exception from a timer
 * callback, which is the shape #678 exists to remove.
 */

/** A ref whose `tell` throws, counting the attempts. */
class ThrowingRef extends ActorRef<string> {
  readonly path = new ActorPath('', null, 'scheduler-tell').child('throwing');
  attempts = 0;
  tell(): void {
    this.attempts += 1;
    throw new Error(`tell failed (${this.attempts})`);
  }
}

describe('a throwing tell from a scheduled message is reported, not thrown (#1212)', () => {
  test('scheduleOnce: the throw reaches the error sink', async () => {
    const scheduler = new Scheduler();
    const reported: unknown[] = [];
    scheduler.onError = (error) => {
      reported.push(error);
    };
    const uncaught: unknown[] = [];
    const onUncaught = (error: unknown): void => {
      uncaught.push(error);
    };
    process.on('uncaughtException', onUncaught);
    try {
      const target = new ThrowingRef();
      scheduler.scheduleOnce(1, target, 'tick');
      await awaitCondition(() => reported.length === 1, { timeoutMs: 2_000, intervalMs: 5, label: 'the throw was reported' });
      expect((reported[0] as Error).message).toBe('tell failed (1)');
      expect(uncaught).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
      scheduler.shutdown();
    }
  });

  test('scheduleAtFixedRate: each throw is reported and the schedule keeps firing', async () => {
    const scheduler = new Scheduler();
    const reported: unknown[] = [];
    scheduler.onError = (error) => {
      reported.push(error);
    };
    const target = new ThrowingRef();
    try {
      scheduler.scheduleAtFixedRate(1, 5, target, 'tick');
      await awaitCondition(() => target.attempts >= 3, { timeoutMs: 2_000, intervalMs: 5, label: 'three ticks fired' });
      expect(reported.length).toBeGreaterThanOrEqual(3);
    } finally {
      scheduler.shutdown();
    }
  });
});
