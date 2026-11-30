/**
 * Tuned values of the testkit — see the constants rule in AGENTS.md.  Imports
 * nothing from the testkit, so every module in it may depend on this one.
 */

/**
 * The failure budget of `awaitCondition` / `awaitAssert` when none is given.
 * Below the 5 s per-test timeout of `bun test`, so the wait's own message —
 * which names what was awaited — is the one a reader gets.
 */
export const AWAIT_CONDITION_DEFAULT_TIMEOUT_MS = 2_000;

/** How often `awaitCondition` / `awaitAssert` look again by default. */
export const AWAIT_CONDITION_DEFAULT_INTERVAL_MS = 5;

/**
 * The host `RouteTestKit` binds its in-process server under.  Not an address —
 * nothing listens — but the name `bind()` logs and keys its shutdown task on,
 * so it says where the server lives.
 */
export const ROUTE_TESTKIT_HOST = 'route-testkit';
