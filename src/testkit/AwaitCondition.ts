/**
 * Condition-based waiting for async tests (#418, shipped in the testkit by
 * #1374).
 *
 * The dominant flake shape in an actor test is a fixed delay followed by an
 * assertion on state that some background step was *expected* to have
 * produced by then.  The delay is picked from a passing local run, so it
 * encodes the idle-machine latency of that step; under load the step takes
 * longer and the assertion reads a value that was never written.  Raising the
 * delay hides the flake and lengthens every run, including the majority that
 * would have been fine with a fraction of it.
 *
 * {@link awaitCondition} inverts that trade-off: it polls the observable state
 * and returns as soon as it holds, so the fast path costs one poll interval
 * and the timeout can be set generously — it is a *failure* budget, not the
 * expected duration.  Which also makes the timeout a useful diagnostic:
 * reaching it means the condition genuinely never became true, not that the
 * machine was briefly busy.
 *
 * Wait on the strongest condition the test can actually observe — a probe
 * reply, a recovery callback, a spy array — not a proxy that a partially
 * completed step could already satisfy.
 *
 * There is deliberately no exported `sleep` beside these: a fixed delay is
 * the habit this module exists to replace, and the tool in reach should be
 * the good one.
 */
import { AWAIT_CONDITION_DEFAULT_INTERVAL_MS, AWAIT_CONDITION_DEFAULT_TIMEOUT_MS } from './Constants.js';
import { describeTimeFactor, scaledMs } from './TimeFactor.js';

/**
 * Options for {@link awaitCondition} and {@link awaitAssert}; every field has
 * a usable default.  Three plain fields, so an inline options type rather
 * than a builder.
 */
export type AwaitConditionOptions = {
  /**
   * Failure budget, not an expected duration — a passing test returns as
   * soon as the condition holds, so this only bounds the *broken* case.
   * Keep it comfortably above the worst plausible loaded latency, and below
   * the test runner's per-test timeout, so this message wins the race
   * against the runner's uninformative one.  Scaled by
   * `ACTOR_TS_TEST_TIME_FACTOR` (see `TimeFactor`).  Default 2 000 ms.
   */
  timeoutMs?: number;
  /** Poll cadence, and the floor on a passing wait's cost.  Default 5 ms. */
  intervalMs?: number;
  /** Named in the timeout message — describe the awaited state, not the call. */
  label?: string;
};

/** The resolved, checked form of {@link AwaitConditionOptions}. */
type ResolvedWait = {
  readonly timeoutMs: number;
  readonly intervalMs: number;
  readonly label: string;
};

/**
 * Poll `predicate` until it returns true, then resolve.  Throws a descriptive
 * `Error` naming `label` if the timeout elapses first.
 *
 *   ref.tell({ kind: 'increment' });
 *   await awaitCondition(() => recoveredState !== null, {
 *     label: 'actor recovered from the encrypted snapshot',
 *   });
 *   expect(recoveredState).toEqual({ count: 2 });
 *
 * The predicate may be async; it is awaited and never run concurrently with
 * itself.  A predicate that *throws* fails the wait immediately — a broken
 * check is a test bug, not a slow condition, so it is not retried until the
 * timeout buries the cause.  To retry an assertion that throws while it does
 * not hold yet, use {@link awaitAssert}.
 */
export async function awaitCondition(
  predicate: () => boolean | Promise<boolean>,
  options: AwaitConditionOptions = {},
): Promise<void> {
  const wait = resolveWait('awaitCondition', options, 'condition');
  const start = performance.now();
  let polls = 0;
  // Checked before the first pause: a condition that already holds must not
  // pay an interval, which is what makes a generous timeout free.
  for (;;) {
    polls++;
    if (await predicate()) return;
    if (performance.now() - start >= wait.timeoutMs) {
      throw new Error(
        `awaitCondition: ${wait.label} did not become true within ${wait.timeoutMs}ms`
          + `${describeTimeFactor()} `
          + `(waited ${(performance.now() - start).toFixed(0)}ms, ${polls} polls)`,
      );
    }
    await pause(wait.intervalMs);
  }
}

/**
 * Run `assertion` until it stops throwing, then resolve with what it
 * returned.  Throws once the timeout elapses, carrying the last failure as
 * its `cause` and in its message.
 *
 *   await awaitAssert(() => {
 *     expect(store.read('order-1')).toEqual({ status: 'shipped' });
 *   }, { label: 'the order projection caught up' });
 *
 * The sibling of {@link awaitCondition} for checks that are written as
 * assertions: the failure that finally surfaces is the assertion's own —
 * expected against received — rather than a bare "did not become true".
 */
export async function awaitAssert<T>(assertion: () => T | Promise<T>, options: AwaitConditionOptions = {}): Promise<T> {
  const wait = resolveWait('awaitAssert', options, 'assertion');
  const start = performance.now();
  let attempts = 0;
  for (;;) {
    attempts++;
    try {
      return await assertion();
    } catch (failure) {
      if (performance.now() - start >= wait.timeoutMs) {
        const detail = failure instanceof Error ? failure.message : String(failure);
        throw new Error(
          `awaitAssert: ${wait.label} still failed after ${wait.timeoutMs}ms`
            + `${describeTimeFactor()} `
            + `(waited ${(performance.now() - start).toFixed(0)}ms, ${attempts} attempts): ${detail}`,
          { cause: failure },
        );
      }
    }
    await pause(wait.intervalMs);
  }
}

function resolveWait(caller: string, options: AwaitConditionOptions, defaultLabel: string): ResolvedWait {
  // Scaled, because this is a failure budget: nothing is asserted on it, it
  // exists to turn a hang into a message, and on a slower machine it should
  // be longer.  A runner's per-test cap does not scale, which is why the
  // repository's own budget guard measures the scaled value against it.
  const timeoutMs = scaledMs(options.timeoutMs ?? AWAIT_CONDITION_DEFAULT_TIMEOUT_MS);
  const intervalMs = options.intervalMs ?? AWAIT_CONDITION_DEFAULT_INTERVAL_MS;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`${caller}: timeoutMs must be a positive finite number, got ${timeoutMs}`);
  }
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error(`${caller}: intervalMs must be a positive finite number, got ${intervalMs}`);
  }
  return { timeoutMs, intervalMs, label: options.label ?? defaultLabel };
}

/** The poll interval — a portable timer, since `Bun.sleep` exists under Bun only. */
function pause(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
