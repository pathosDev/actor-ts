/**
 * Condition-based waiting for async tests (#418).
 *
 * The suite's dominant flake shape is a fixed `sleep(N)` followed by an
 * assertion on state that some background step was *expected* to have
 * produced by then.  N is picked from a passing local run, so it encodes
 * the idle-machine latency of that step; under parallel load the step
 * takes longer and the assertion reads a value that was never written.
 * Raising N hides the flake and lengthens every run, including the
 * (overwhelming) majority that would have been fine with a fraction of it.
 *
 * {@link awaitCondition} inverts that trade-off: it polls the observable
 * state and returns as soon as it holds, so the fast path costs one poll
 * interval and the timeout can be set generously — it is a *failure*
 * budget, not the expected duration.  Which also makes the timeout a
 * useful diagnostic: reaching it means the condition genuinely never
 * became true, not that the machine was briefly busy.
 *
 * Wait on the strongest condition the test can actually observe — a probe
 * reply, a recovery callback, a spy array — not a proxy that a partially
 * completed step could already satisfy.
 */
// The polling helpers are the testkit's own since #1374 — one copy, re-exported
// here so the suite's 400-odd imports keep their path.  `sleep` stays in this
// file on purpose: the testkit does not ship one.
export { awaitAssert, awaitCondition } from '../../src/testkit/AwaitCondition.js';
export type { AwaitConditionOptions } from '../../src/testkit/AwaitCondition.js';

/**
 * Portable `sleep` — `Bun.sleep` is re-declared per test file and does not
 * exist under the Node/Deno smoke runs.
 *
 * Prefer {@link awaitCondition}.  A bare sleep is only correct when the
 * elapsed time *is* the thing under test (a debounce window, a timer's
 * lower bound) or when the test must observe that nothing happened.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}
