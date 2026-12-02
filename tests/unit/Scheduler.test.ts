import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { ActorRef } from '../../src/ActorRef.js';
import { ActorPath } from '../../src/ActorPath.js';
import { Scheduler } from '../../src/Scheduler.js';
import { awaitCondition, sleep } from '../util/AwaitCondition.js';

/** Captures `tell` calls into an array for verification. */
class RecordingRef<T = unknown> extends ActorRef<T> {
  readonly path = new ActorPath('rec');
  readonly received: T[] = [];
  tell(message: T): void {
    this.received.push(message);
  }
}

describe('Scheduler.scheduleOnceFunction', () => {
  test('fires the callback after the delay', async () => {
    const scheduler = new Scheduler();
    let fired = false;
    scheduler.scheduleOnceFunction(20, () => {
      fired = true;
    });
    expect(fired).toBe(false);
    // The 20 ms lower bound is asserted by the `false` above; this half only
    // has to see the callback land.
    await awaitCondition(() => fired, {
      timeoutMs: 4_000,
      label: 'the one-shot callback fired',
    });
    expect(fired).toBe(true);
  });

  test('cancel prevents the callback', async () => {
    const scheduler = new Scheduler();
    let fired = false;
    const cancellable = scheduler.scheduleOnceFunction(20, () => {
      fired = true;
    });
    expect(cancellable.cancel()).toBe(true);
    expect(cancellable.isCancelled).toBe(true);
    // An absence, so it cannot be polled: the window has to outlast the 20 ms
    // the cancelled timer was armed for, and `fired === false` is already true
    // when the wait starts.
    await sleep(50);
    expect(fired).toBe(false);
  });

  test('cancel called twice returns false the second time', () => {
    const scheduler = new Scheduler();
    const cancellable = scheduler.scheduleOnceFunction(100, () => {});
    expect(cancellable.cancel()).toBe(true);
    expect(cancellable.cancel()).toBe(false);
  });

  test('shutdown prevents delivery for unfired timers', async () => {
    const scheduler = new Scheduler();
    let fired = false;
    scheduler.scheduleOnceFunction(30, () => {
      fired = true;
    });
    scheduler.shutdown();
    // An absence: the wait has to outlast the 30 ms delay so that a timer the
    // shutdown failed to clear would have fired by now.
    await sleep(60);
    expect(fired).toBe(false);
  });

  test('a throwing callback is reported to the sink instead of propagating', async () => {
    // The old shape of this test stubbed `console.error` to a no-op and then
    // asserted `expect(true).toBe(true)`, so it could not tell a working error
    // channel from no channel at all.  The destination is the claim (#678):
    // with a sink wired, the console branch is not taken and the failure is
    // observable.
    const scheduler = new Scheduler();
    const reported: unknown[] = [];
    scheduler.onError = (error) => {
      reported.push(error);
    };
    scheduler.scheduleOnceFunction(10, () => {
      throw new Error('boom');
    });
    await awaitCondition(() => reported.length === 1, {
      timeoutMs: 4_000,
      label: 'the throwing callback was reported to the scheduler error sink',
    });
    expect((reported[0] as Error).message).toBe('boom');
  });
});

describe('Scheduler.scheduleOnce (message to actor)', () => {
  test('delivers the message exactly once to the target', async () => {
    const scheduler = new Scheduler();
    const ref = new RecordingRef<string>();
    scheduler.scheduleOnce(10, ref, 'hi');
    await awaitCondition(() => ref.received.length === 1, {
      timeoutMs: 4_000,
      label: 'the scheduled message was delivered',
    });
    // "exactly once" is the other half of the claim, and polling returns on
    // the first delivery — so the settle is what would catch a second.
    await sleep(30);
    expect(ref.received).toEqual(['hi']);
  });

  test('cancel prevents delivery', async () => {
    const scheduler = new Scheduler();
    const ref = new RecordingRef<string>();
    const cancellable = scheduler.scheduleOnce(10, ref, 'hi');
    cancellable.cancel();
    // An absence: the wait outlasts the 10 ms delay so a `tell` the cancel
    // failed to prevent would have landed in `received` by now.
    await sleep(30);
    expect(ref.received).toEqual([]);
  });
});

describe('Scheduler.scheduleAtFixedRateFunction', () => {
  test('fires periodically until cancelled', async () => {
    const scheduler = new Scheduler();
    let count = 0;
    const cancellable = scheduler.scheduleAtFixedRateFunction(0, 20, () => {
      count++;
    });
    await awaitCondition(() => count >= 3, {
      timeoutMs: 4_000,
      label: 'the fixed-rate callback fired at least three times',
    });
    cancellable.cancel();
    const snapshot = count;
    // An absence: two further 20 ms periods would have elapsed, so a schedule
    // the cancel did not clear would have moved `count` past the snapshot.
    await sleep(50);
    expect(snapshot).toBeGreaterThanOrEqual(3);
    // After cancel the count must not grow further.
    expect(count).toBe(snapshot);
  });

  test('respects the initial delay', async () => {
    const scheduler = new Scheduler();
    let count = 0;
    const cancellable = scheduler.scheduleAtFixedRateFunction(40, 20, () => {
      count++;
    });
    await sleep(10); // inside initial delay — the elapsed time *is* the claim
    expect(count).toBe(0);
    await awaitCondition(() => count >= 1, {
      timeoutMs: 4_000,
      label: 'the schedule fired once the initial delay elapsed',
    });
    cancellable.cancel();
    expect(count).toBeGreaterThanOrEqual(1);
  });

  test('shutdown suppresses further firings', async () => {
    const scheduler = new Scheduler();
    let count = 0;
    scheduler.scheduleAtFixedRateFunction(0, 20, () => {
      count++;
    });
    // Without this the shutdown could land before the first firing and the
    // assertion would compare 0 against 0.
    await awaitCondition(() => count >= 1, {
      timeoutMs: 4_000,
      label: 'the schedule fired before the shutdown',
    });
    scheduler.shutdown();
    const snapshot = count;
    // An absence: four further 20 ms periods would have elapsed, so a schedule
    // the shutdown did not suppress would have moved `count` past the snapshot.
    await sleep(80);
    expect(count).toBe(snapshot);
  });

  /**
   * `fixedRate` runs the first tick *before* it arms its `setInterval`.  A
   * task that cancels its own handle on that tick settles the cancellable and
   * drops it from `live` while the interval handle is still `null` — so an
   * interval armed afterwards is one that neither `cancel()` nor `shutdown()`
   * can reach again, and it holds the event loop open for the life of the
   * process.  The seed-retry tick in `Cluster` cancels itself exactly like
   * this the moment the node is `up` (#1567).
   *
   * The interval primitives are spied on rather than the count polled: with
   * the defect the leaked interval's callback returns early on
   * `isCancelled`, so `count` stays at 1 either way and a count-based test
   * passes over the leak.  What discriminates is whether `setInterval` was
   * called at all.
   */
  test('a task that cancels itself on its first tick arms no interval (#1567)', async () => {
    const armed: unknown[] = [];
    const cleared: unknown[] = [];
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const handle = realSetInterval(...args);
      armed.push(handle);
      return handle;
    }) as typeof setInterval;
    globalThis.clearInterval = ((handle: Parameters<typeof clearInterval>[0]) => {
      cleared.push(handle);
      realClearInterval(handle);
    }) as typeof clearInterval;
    try {
      const scheduler = new Scheduler();
      let ticks = 0;
      const cancellable = scheduler.scheduleAtFixedRateFunction(5, 5, () => {
        ticks++;
        cancellable.cancel();
      });
      await awaitCondition(() => ticks >= 1, {
        timeoutMs: 4_000,
        label: 'the first tick fired',
      });
      expect(cancellable.isCancelled).toBe(true);
      expect(armed).toHaveLength(0);
      scheduler.shutdown();
      expect(armed).toHaveLength(0);
    } finally {
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    }
  });

  /**
   * The sibling case that always worked, pinned so the fix above cannot
   * regress it: a task that cancels itself on a *later* tick has an interval
   * by then, and that interval is cleared — once, and it is the one that was
   * armed.
   */
  test('a task that cancels itself on a later tick clears the interval it armed', async () => {
    const armed: unknown[] = [];
    const cleared: unknown[] = [];
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    globalThis.setInterval = ((...args: Parameters<typeof setInterval>) => {
      const handle = realSetInterval(...args);
      armed.push(handle);
      return handle;
    }) as typeof setInterval;
    globalThis.clearInterval = ((handle: Parameters<typeof clearInterval>[0]) => {
      cleared.push(handle);
      realClearInterval(handle);
    }) as typeof clearInterval;
    try {
      const scheduler = new Scheduler();
      let ticks = 0;
      const cancellable = scheduler.scheduleAtFixedRateFunction(5, 5, () => {
        ticks++;
        if (ticks === 2) cancellable.cancel();
      });
      await awaitCondition(() => cancellable.isCancelled, {
        timeoutMs: 4_000,
        label: 'the second tick cancelled the schedule',
      });
      expect(ticks).toBe(2);
      expect(armed).toHaveLength(1);
      expect(cleared).toEqual(armed);
    } finally {
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    }
  });

  /**
   * The property that actually failed, asserted the only way it can be: from
   * outside the process.  A leaked interval is invisible in-process — no
   * handle count on Bun, and the callback that would reveal it returns early
   * — but a process that does not exit is visible to whoever spawned it.
   * The fixture cancels a fixed-rate task from its first tick, shuts down,
   * and returns; before #1567 that process ran until the spawn timeout
   * killed it.
   */
  test('a process whose only fixed-rate task cancelled itself on its first tick exits (#1567)', () => {
    const fixture = join(import.meta.dir, '__fixtures__', 'scheduler-self-cancelling-fixed-rate.ts');
    const child = spawnSync(process.execPath, ['run', fixture], {
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1' },
      // Generous against a loaded runner; the fixture itself is done in
      // ~50 ms, so a run that reaches this limit is the leak, not slowness.
      timeout: 8_000,
    });
    expect(child.stdout, 'the fixture did not run to its shutdown').toContain('self-cancelled=true');
    expect(child.signal, 'the fixture had to be killed — its event loop never emptied').toBeNull();
    expect(child.status).toBe(0);
  }, 15_000);

  test('exceptions in the callback do not stop the schedule', async () => {
    const scheduler = new Scheduler();
    const reported: unknown[] = [];
    scheduler.onError = (error) => {
      reported.push(error);
    };
    let count = 0;
    const cancellable = scheduler.scheduleAtFixedRateFunction(0, 20, () => {
      count++;
      if (count === 2) throw new Error('transient');
    });
    await awaitCondition(() => count >= 3, {
      timeoutMs: 4_000,
      label: 'the schedule kept firing past the throwing tick',
    });
    cancellable.cancel();
    expect(count).toBeGreaterThanOrEqual(3);
    // Surviving the throw was this test's whole claim, and it stayed true
    // whether the error went anywhere or not.  The other half is that the tick
    // was reported exactly once (#678).
    expect(reported.length).toBe(1);
    expect((reported[0] as Error).message).toBe('transient');
  });
});

describe('Scheduler.scheduleAtFixedRate (message delivery)', () => {
  test('delivers messages repeatedly', async () => {
    const scheduler = new Scheduler();
    const ref = new RecordingRef<string>();
    const cancellable = scheduler.scheduleAtFixedRate(0, 20, ref, 'tick');
    await awaitCondition(() => ref.received.length >= 3, {
      timeoutMs: 4_000,
      label: 'the repeating schedule delivered at least three messages',
    });
    cancellable.cancel();
    expect(ref.received.length).toBeGreaterThanOrEqual(3);
    for (const message of ref.received) expect(message).toBe('tick');
  });
});

// #641 / #762 — `shutdown()` set a flag and stopped there.  That makes the
// callbacks no-ops but leaves the native handles armed, and an armed
// `setInterval` holds the event loop open: a terminated ActorSystem kept the
// whole process alive.
describe('Scheduler.shutdown', () => {
  test('clears the handles it created, not just their callbacks', async () => {
    const scheduler = new Scheduler();
    const fired: string[] = [];

    const once = scheduler.scheduleOnceFunction(20, () => fired.push('once'));
    const repeating = scheduler.scheduleAtFixedRateFunction(10, 10, () => fired.push('tick'));

    scheduler.shutdown();

    // Observable proxy for "the handle is gone": a cleared schedule reports
    // itself finished, where a suppressed one would still look pending.
    expect(once.isCancelled).toBe(true);
    expect(repeating.isCancelled).toBe(true);

    // An absence: the wait outlasts both the 20 ms one-shot and several 10 ms
    // periods, so anything the shutdown failed to clear would be in `fired`.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(fired).toEqual([]);
  });

  test('a schedule armed before shutdown cannot fire after it', async () => {
    const scheduler = new Scheduler();
    let fired = false;
    scheduler.scheduleOnceFunction(15, () => {
      fired = true;
    });
    scheduler.shutdown();
    // An absence: the wait outlasts the 15 ms the timer was armed for, so a
    // firing the shutdown did not prevent would have happened by now.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(fired).toBe(false);
  });

  test('shutdown is idempotent', () => {
    const scheduler = new Scheduler();
    scheduler.scheduleOnceFunction(50, () => {});
    scheduler.shutdown();
    expect(() => scheduler.shutdown()).not.toThrow();
  });
});

// #642 — a fired one-shot never flipped its own cancelled flag, so every
// consumer that asked "is this still pending?" got the wrong answer forever.
describe('Cancellable settlement', () => {
  test('a fired one-shot reports itself finished', async () => {
    const scheduler = new Scheduler();
    // The callback records the firing so the wait has an anchor that is not
    // `isCancelled` itself — that flag is the assertion, and polling it would
    // make the test pass by definition.
    let ran = false;
    const handle = scheduler.scheduleOnceFunction(5, () => {
      ran = true;
    });
    expect(handle.isCancelled).toBe(false);

    await awaitCondition(() => ran, {
      timeoutMs: 4_000,
      label: 'the one-shot ran',
    });
    expect(handle.isCancelled).toBe(true);
  });

  test('cancelling an already-fired one-shot returns false', async () => {
    // "Did I get there before it ran?" was unanswerable: cancel() always
    // claimed success.
    const scheduler = new Scheduler();
    let ran = false;
    const handle = scheduler.scheduleOnceFunction(5, () => {
      ran = true;
    });
    await awaitCondition(() => ran, {
      timeoutMs: 4_000,
      label: 'the one-shot ran',
    });

    expect(handle.cancel()).toBe(false);
  });

  test('cancelling before it fires returns true, and only once', () => {
    const scheduler = new Scheduler();
    const handle = scheduler.scheduleOnceFunction(1_000, () => {});
    expect(handle.cancel()).toBe(true);
    expect(handle.cancel()).toBe(false);
    scheduler.shutdown();
  });

  test('a repeating schedule stays pending across ticks', async () => {
    // Only cancellation ends a repeating schedule — it must not settle the
    // way a one-shot does after its first run.
    const scheduler = new Scheduler();
    let ticks = 0;
    const handle = scheduler.scheduleAtFixedRateFunction(5, 5, () => {
      ticks++;
    });

    await awaitCondition(() => ticks > 1, {
      timeoutMs: 4_000,
      label: 'the repeating schedule ticked more than once',
    });
    expect(ticks).toBeGreaterThan(1);
    expect(handle.isCancelled).toBe(false);

    handle.cancel();
    expect(handle.isCancelled).toBe(true);
    scheduler.shutdown();
  });
});
