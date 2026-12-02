/**
 * #58 — `ReplicatedEventSourcedActor` enforces single-writer per
 * `persistenceId` per ActorSystem.  Two actors on the same node
 * sharing a pid race their journal appends; this test confirms the
 * second one fails loudly at preStart instead of silently dropping
 * writes.
 */
import { describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../../../src/ActorSystemOptions.js';
import { Cluster } from '../../../../../src/cluster/Cluster.js';
import { ClusterOptions } from '../../../../../src/cluster/ClusterOptions.js';
import { InMemoryTransport } from '../../../../../src/cluster/Transport.js';
import { NodeAddress } from '../../../../../src/cluster/NodeAddress.js';
import { LogLevel, NoopLogger } from '../../../../../src/Logger.js';
import { ReplicatedEventSourcedActor } from '../../../../../src/persistence/ReplicatedEventSourcedActor.js';
import { gracefulStop } from '../../../../../src/pattern/GracefulStop.js';
import { awaitCondition } from '../../../../util/AwaitCondition.js';

type Command = { kind: 'add'; n: number };
type Event = { kind: 'added'; n: number };
type State = { value: number };

/** Static counter so the test can assert preStart actually ran on
 *  the surviving actor and threw on the duplicate. */
let preStartFailures = 0;
/**
 * Its counterpart: the tests whose claim is "no failure" need a signal
 * that preStart *ran at all*, otherwise a wait that ends too early reads
 * `preStartFailures === 0` from an actor that never started and passes
 * for the wrong reason (#418).
 */
let preStartSuccesses = 0;

class Counter extends ReplicatedEventSourcedActor<Command, Event, State> {
  readonly persistenceId = 'shared-counter';
  initialState(): State {
    return { value: 0 };
  }
  onEvent(s: State, e: Event): State {
    return { value: s.value + e.n };
  }
  async onCommand(_s: State, c: Command): Promise<void> {
    if (c.kind === 'add') await this.persist({ kind: 'added', n: c.n });
  }
  override async preStart(): Promise<void> {
    try {
      await super.preStart();
      preStartSuccesses += 1;
    } catch (err) {
      preStartFailures += 1;
      throw err;
    }
  }
}

describe('ReplicatedEventSourcedActor — single-writer per pid (#58)', () => {
  test('spawning two actors with the same persistenceId on one node — second fails loudly', async () => {
    preStartFailures = 0;
    preStartSuccesses = 0;
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create('single-writer', sysOptions);
    const clusterOptions = ClusterOptions.create()
      .withHost('h')
      .withPort(80_001)
      .withTransport(new InMemoryTransport(new NodeAddress('single-writer', 'h', 80_001)))
      .withGossipIntervalMs(30);
    const cluster = await Cluster.join(sys, clusterOptions);
    try {
      // First actor — succeeds.  It has to own the registration *before*
      // the duplicate is spawned, or there is nothing to conflict with.
      const a1 = sys.spawn(Counter, 'a1');
      await awaitCondition(() => preStartSuccesses === 1, {
        timeoutMs: 4_000,
        label: 'the first actor registered its persistenceId',
      });

      // Second actor with the SAME pid — its preStart should throw.
      // The actor goes into supervision-restart loop; we let it
      // settle and then verify the registry blocked it consistently
      // (every restart attempt re-throws because a1 is still live).
      const a2 = sys.spawn(Counter, 'a2');
      await awaitCondition(() => preStartFailures >= 1, {
        timeoutMs: 4_000,
        label: 'the duplicate persistenceId was refused at preStart',
      });

      expect(preStartFailures).toBeGreaterThanOrEqual(1);

      // Stop both — a1 cleanly, a2 is already in a failed state.
      a1.stop();
      a2.stop();
    } finally {
      await cluster.leave();
      await sys.terminate();
    }
  }, 5_000);

  test('after a clean stop, a fresh actor with the same pid can be spawned', async () => {
    preStartFailures = 0;
    preStartSuccesses = 0;
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create('single-writer-restart', sysOptions);
    const clusterOptions = ClusterOptions.create()
      .withHost('h')
      .withPort(80_002)
      .withTransport(new InMemoryTransport(new NodeAddress('single-writer-restart', 'h', 80_002)))
      .withGossipIntervalMs(30);
    const cluster = await Cluster.join(sys, clusterOptions);
    try {
      const a1 = sys.spawn(Counter, 'a1');
      await awaitCondition(() => preStartSuccesses === 1, {
        timeoutMs: 4_000,
        label: 'the first actor registered its persistenceId',
      });
      // The registration is released in `postStop`, so the re-spawn below needs
      // the termination itself — `gracefulStop` waits for exactly that, which is
      // what the 50 ms was guessing at (#418).
      expect(await gracefulStop(a1, 4_000)).toBe(true);

      // Fresh spawn with the same pid — no failure.  Waiting for the *second*
      // success is what makes `preStartFailures === 0` mean anything; a wait
      // that ended early would read zero from an actor that never started.
      const a2 = sys.spawn(Counter, 'a2');
      await awaitCondition(() => preStartSuccesses === 2, {
        timeoutMs: 4_000,
        label: 'the re-spawned actor registered the freed persistenceId',
      });
      expect(preStartFailures).toBe(0);

      a2.stop();
    } finally {
      await cluster.leave();
      await sys.terminate();
    }
  }, 5_000);

  test('different ActorSystems can reuse the same persistenceId (registry is per-system)', async () => {
    // The PID registry is WeakMap-keyed by ActorSystem, so isolated
    // test fixtures with disposable systems don't trip over each
    // other's registrations.  Pin this — a future bug that promotes
    // the registry to a module-level Set would break test isolation.
    preStartFailures = 0;
    preStartSuccesses = 0;
    const sys1Options = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys1 = ActorSystem.create('sw-isolated-1', sys1Options);
    const sys2Options = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys2 = ActorSystem.create('sw-isolated-2', sys2Options);
    const cluster1Options = ClusterOptions.create()
      .withHost('h')
      .withPort(80_010)
      .withTransport(new InMemoryTransport(new NodeAddress('sw-isolated-1', 'h', 80_010)))
      .withGossipIntervalMs(30);
    const cluster1 = await Cluster.join(sys1, cluster1Options);
    const cluster2Options = ClusterOptions.create()
      .withHost('h')
      .withPort(80_011)
      .withTransport(new InMemoryTransport(new NodeAddress('sw-isolated-2', 'h', 80_011)))
      .withGossipIntervalMs(30);
    const cluster2 = await Cluster.join(sys2, cluster2Options);
    try {
      // Both spawn with persistenceId='shared-counter' — different systems.
      const a1 = sys1.spawn(Counter, 'a-in-sys1');
      const a2 = sys2.spawn(Counter, 'a-in-sys2');
      await awaitCondition(() => preStartSuccesses === 2, {
        timeoutMs: 4_000,
        label: 'both systems registered the same persistenceId',
      });
      // Neither preStart should have failed — the registry is per-system.
      expect(preStartFailures).toBe(0);
      a1.stop();
      a2.stop();
    } finally {
      await cluster1.leave();
      await cluster2.leave();
      await sys1.terminate();
      await sys2.terminate();
    }
  }, 5_000);

  test('preStart failure message names the conflicting persistenceId', async () => {
    // The message guides operators to the offending pid; pin the
    // shape so a refactor that drops the pid from the error doesn't
    // silently degrade debuggability.
    preStartFailures = 0;
    const errors: string[] = [];
    let registered = 0;
    class CapturingCounter extends ReplicatedEventSourcedActor<Command, Event, State> {
      readonly persistenceId = 'capture-pid';
      initialState(): State {
        return { value: 0 };
      }
      onEvent(s: State, e: Event): State {
        return { value: s.value + e.n };
      }
      async onCommand(): Promise<void> {
        /* noop */
      }
      override async preStart(): Promise<void> {
        try {
          await super.preStart();
          registered += 1;
        } catch (err) {
          errors.push((err as Error).message);
          throw err;
        }
      }
    }

    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create('sw-msg', sysOptions);
    const clusterOptions = ClusterOptions.create()
      .withHost('h')
      .withPort(80_020)
      .withTransport(new InMemoryTransport(new NodeAddress('sw-msg', 'h', 80_020)))
      .withGossipIntervalMs(30);
    const cluster = await Cluster.join(sys, clusterOptions);
    try {
      const a1 = sys.spawn(CapturingCounter, 'a1');
      await awaitCondition(() => registered === 1, {
        timeoutMs: 4_000,
        label: "the first actor registered 'capture-pid'",
      });
      const a2 = sys.spawn(CapturingCounter, 'a2');
      await awaitCondition(() => errors.length > 0, {
        timeoutMs: 4_000,
        label: 'the duplicate preStart threw and was captured',
      });
      expect(errors.some((m) => m.includes("'capture-pid'"))).toBe(true);
      a1.stop();
      a2.stop();
    } finally {
      await cluster.leave();
      await sys.terminate();
    }
  }, 5_000);
});
