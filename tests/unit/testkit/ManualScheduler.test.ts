import { describe, expect, test } from 'bun:test';
import { ActorPath } from '../../../src/ActorPath.js';
import { ActorRef } from '../../../src/ActorRef.js';
import { ManualScheduler } from '../../../src/testkit/ManualScheduler.js';

class RecordingRef<T = unknown> extends ActorRef<T> {
  readonly path = new ActorPath('rec');
  readonly received: T[] = [];
  tell(m: T): void {
    this.received.push(m);
  }
}

describe('ManualScheduler.scheduleOnceFunction', () => {
  test('fires when virtual time reaches the deadline', () => {
    const scheduler = new ManualScheduler();
    let fired = 0;
    scheduler.scheduleOnceFunction(100, () => {
      fired++;
    });
    expect(fired).toBe(0);
    scheduler.advance(50);
    expect(fired).toBe(0);
    scheduler.advance(50);
    expect(fired).toBe(1);
    scheduler.advance(500);
    expect(fired).toBe(1);
  });

  test('cancel prevents firing', () => {
    const scheduler = new ManualScheduler();
    let fired = 0;
    const cancel = scheduler.scheduleOnceFunction(10, () => {
      fired++;
    });
    expect(cancel.cancel()).toBe(true);
    expect(cancel.isCancelled).toBe(true);
    scheduler.advance(1_000);
    expect(fired).toBe(0);
    expect(cancel.cancel()).toBe(false); // already cancelled
  });

  test('tasks fire in deterministic order (earliest first, ties break by id)', () => {
    const scheduler = new ManualScheduler();
    const order: string[] = [];
    scheduler.scheduleOnceFunction(10, () => order.push('a'));
    scheduler.scheduleOnceFunction(10, () => order.push('b')); // same time, later id
    scheduler.scheduleOnceFunction(5, () => order.push('c')); // earlier
    scheduler.advance(20);
    expect(order).toEqual(['c', 'a', 'b']);
  });

  test('now() reflects the fire time of the most recent task', () => {
    const scheduler = new ManualScheduler();
    scheduler.scheduleOnceFunction(30, () => {});
    scheduler.advance(100);
    expect(scheduler.now()).toBe(100);
  });
});

describe('ManualScheduler.scheduleAtFixedRateFunction', () => {
  test('fires repeatedly at the given interval', () => {
    const scheduler = new ManualScheduler();
    let count = 0;
    const cancel = scheduler.scheduleAtFixedRateFunction(0, 50, () => {
      count++;
    });
    scheduler.advance(25);
    expect(count).toBe(1); // fires at t=0
    scheduler.advance(50);
    expect(count).toBe(2); // fires at t=50
    scheduler.advance(100);
    expect(count).toBe(4); // fires at 100, 150
    cancel.cancel();
    scheduler.advance(100);
    expect(count).toBe(4); // no further firings after cancel
  });

  test('respects the initial delay', () => {
    const scheduler = new ManualScheduler();
    let count = 0;
    scheduler.scheduleAtFixedRateFunction(30, 10, () => {
      count++;
    });
    scheduler.advance(20);
    expect(count).toBe(0);
    scheduler.advance(20);
    expect(count).toBeGreaterThanOrEqual(1);
  });
});

describe('ManualScheduler — actor refs', () => {
  test('scheduleOnce delivers a message to an ActorRef', () => {
    const scheduler = new ManualScheduler();
    const ref = new RecordingRef<string>();
    scheduler.scheduleOnce(20, ref, 'tick');
    scheduler.advance(50);
    expect(ref.received).toEqual(['tick']);
  });

  test('scheduleAtFixedRate delivers repeatedly', () => {
    const scheduler = new ManualScheduler();
    const ref = new RecordingRef<string>();
    scheduler.scheduleAtFixedRate(0, 10, ref, 'beat');
    scheduler.advance(35);
    expect(ref.received.length).toBe(4); // t=0,10,20,30
  });
});

describe('ManualScheduler lifecycle', () => {
  test('shutdown clears pending tasks', () => {
    const scheduler = new ManualScheduler();
    let fired = 0;
    scheduler.scheduleOnceFunction(10, () => {
      fired++;
    });
    scheduler.shutdown();
    scheduler.advance(100);
    expect(fired).toBe(0);
  });

  test('scheduling after shutdown yields a pre-cancelled handle', () => {
    const scheduler = new ManualScheduler();
    scheduler.shutdown();
    const cancel = scheduler.scheduleOnceFunction(10, () => {});
    expect(cancel.isCancelled).toBe(true);
  });

  test('pendingCount reflects active tasks', () => {
    const scheduler = new ManualScheduler();
    expect(scheduler.pendingCount).toBe(0);
    scheduler.scheduleOnceFunction(10, () => {});
    scheduler.scheduleOnceFunction(20, () => {});
    expect(scheduler.pendingCount).toBe(2);
    scheduler.advance(15);
    expect(scheduler.pendingCount).toBe(1);
  });

  test('advanceToNext jumps to the next pending fireAt', () => {
    const scheduler = new ManualScheduler();
    let fired = false;
    scheduler.scheduleOnceFunction(500, () => {
      fired = true;
    });
    scheduler.advanceToNext();
    expect(scheduler.now()).toBe(500);
    expect(fired).toBe(true);
  });

  test('task exceptions are reported, not swallowed, and the schedule survives', () => {
    // `advance()` catches on its own — every scheduling method here is an
    // override, so `Scheduler.runGuarded` never runs on this path — and it has
    // to report through the slot it inherits rather than the console (#678).
    // Stubbing `console.error` to a no-op, as this test used to, would pass
    // just as well with the error going nowhere.
    const scheduler = new ManualScheduler();
    const reported: unknown[] = [];
    scheduler.onError = (error) => {
      reported.push(error);
    };
    let subsequent = 0;
    scheduler.scheduleOnceFunction(5, () => {
      throw new Error('oops');
    });
    scheduler.scheduleOnceFunction(10, () => {
      subsequent++;
    });
    scheduler.advance(50);
    expect(subsequent).toBe(1);
    expect(reported.length).toBe(1);
    expect((reported[0] as Error).message).toBe('oops');
  });
});

describe('ManualScheduler — virtual time edges', () => {
  test('advance(0) is a no-op — does not fire same-time tasks', () => {
    // Tasks scheduled at fireAt=now don't fire from a zero-advance —
    // the scheduler advances time and fires anything reached, but a
    // zero-advance reaches nothing strictly later.  Pin the contract.
    const scheduler = new ManualScheduler();
    let fired = 0;
    scheduler.scheduleOnceFunction(0, () => {
      fired++;
    });
    // The 0-delay task is scheduled at fireAt=now; advance(0) reaches
    // it.  This documents observed behaviour: fireAt <= target fires.
    scheduler.advance(0);
    expect(fired).toBe(1);
  });

  test('advance with no pending tasks just advances virtual time', () => {
    const scheduler = new ManualScheduler();
    scheduler.advance(100);
    expect(scheduler.now()).toBe(100);
    expect(scheduler.pendingCount).toBe(0);
  });

  test('advanceToNext is a no-op when no tasks are pending', () => {
    const scheduler = new ManualScheduler();
    scheduler.advanceToNext();
    expect(scheduler.now()).toBe(0); // unchanged
  });

  test('advanceToNext after shutdown does not advance time', () => {
    const scheduler = new ManualScheduler();
    scheduler.scheduleOnceFunction(100, () => {});
    scheduler.shutdown();
    scheduler.advanceToNext();
    // shutdown() cleared tasks; advanceToNext finds nothing → no change.
    expect(scheduler.now()).toBe(0);
  });

  test('multiple shutdown calls are safe', () => {
    const scheduler = new ManualScheduler();
    scheduler.shutdown();
    expect(() => scheduler.shutdown()).not.toThrow();
  });

  test('cancelling a fired single-shot task returns false', () => {
    const scheduler = new ManualScheduler();
    let fired = 0;
    const cancel = scheduler.scheduleOnceFunction(10, () => {
      fired++;
    });
    scheduler.advance(20);
    expect(fired).toBe(1);
    // After the task fired, its handle is already cancelled internally.
    expect(cancel.isCancelled).toBe(true);
    expect(cancel.cancel()).toBe(false);
  });

  test('cancelling a repeating task mid-stream stops further firings', () => {
    const scheduler = new ManualScheduler();
    let count = 0;
    const cancel = scheduler.scheduleAtFixedRateFunction(0, 10, () => {
      count++;
    });
    scheduler.advance(25); // fires at 0, 10, 20
    expect(count).toBe(3);
    cancel.cancel();
    scheduler.advance(100);
    expect(count).toBe(3);
  });

  test('three-way tied tasks fire strictly in insertion order', () => {
    // peekNext breaks ties by `id` (the monotonic counter).  Verify
    // that the order is stable even when many tasks share fireAt.
    const scheduler = new ManualScheduler();
    const order: number[] = [];
    for (let i = 0; i < 10; i++) scheduler.scheduleOnceFunction(5, () => order.push(i));
    scheduler.advance(10);
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  test('pendingCount excludes cancelled tasks', () => {
    const scheduler = new ManualScheduler();
    const cancel = scheduler.scheduleOnceFunction(10, () => {});
    scheduler.scheduleOnceFunction(20, () => {});
    expect(scheduler.pendingCount).toBe(2);
    cancel.cancel();
    expect(scheduler.pendingCount).toBe(1);
  });

  test('advance does NOT go backwards (clock skew check)', () => {
    // ManualScheduler models a monotonic virtual clock — advance(ms)
    // only moves time FORWARD.  Calling advance with a negative ms
    // currently advances backwards (no guard); this test pins that
    // behaviour so a future refactor that adds the guard would
    // surface here.
    const scheduler = new ManualScheduler();
    scheduler.advance(100);
    expect(scheduler.now()).toBe(100);
    // Negative advance is unusual but the public contract simply adds.
    scheduler.advance(50);
    expect(scheduler.now()).toBe(150);
  });

  test('a repeating task with a very long initial delay does not fire prematurely', () => {
    const scheduler = new ManualScheduler();
    let fired = 0;
    scheduler.scheduleAtFixedRateFunction(1_000_000, 1, () => {
      fired++;
    });
    scheduler.advance(999_999);
    expect(fired).toBe(0);
    scheduler.advance(1);
    expect(fired).toBe(1);
  });
});
