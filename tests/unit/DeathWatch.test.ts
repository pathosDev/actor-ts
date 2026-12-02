import { describe, expect, test } from 'bun:test';
import { match } from 'ts-pattern';
import { Actor } from '../../src/Actor.js';
import { ActorPath } from '../../src/ActorPath.js';
import { ActorRef } from '../../src/ActorRef.js';
import { ActorSystem } from '../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../src/ActorSystemOptions.js';
import { LogLevel, NoopLogger } from '../../src/Logger.js';
import { DeathPactError, Directive, OneForOneStrategy, type SupervisorStrategy } from '../../src/Supervision.js';
import { gracefulStop } from '../../src/pattern/GracefulStop.js';
import { ActorStopped, Terminated } from '../../src/SystemMessages.js';
import { awaitCondition, sleep } from '../util/AwaitCondition.js';
import { RecordingLogger } from '../util/RecordingLogger.js';

const newSystem = (name = 'watch-unit'): ActorSystem => {
  const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  return ActorSystem.create(name, sysOptions);
};

describe('watch / unwatch', () => {
  test('watch delivers Terminated when the target stops', async () => {
    const seen: string[] = [];
    class Watched extends Actor<'die'> {
      override onReceive(_: 'die'): void {
        this.self.stop();
      }
    }
    class Watcher extends Actor<'go'> {
      private watcher?: ActorRef<'die'>;
      override onReceive(_: 'go'): void {
        this.watcher = this.context.spawn(Watched, 'wd') as ActorRef<'die'>;
        this.context.watch(this.watcher);
        this.watcher.tell('die');
      }
      override onTerminated(t: Terminated): void {
        seen.push(t.actor.path.name);
      }
    }
    const sys = newSystem();
    const watched = sys.spawn(Watcher, 'p');
    watched.tell('go');
    await awaitCondition(() => seen.length === 1, {
      timeoutMs: 4_000,
      label: 'the watcher received Terminated for its child',
    });
    expect(seen).toEqual(['wd']);
    await sys.terminate();
  });

  test('unwatch stops further Terminated delivery for that target', async () => {
    let terminatedReceived = 0;
    const targetStopped = { value: false };
    class Watched extends Actor<'die'> {
      override onReceive(_: 'die'): void {
        this.self.stop();
      }
      override postStop(): void {
        targetStopped.value = true;
      }
    }
    class Watcher extends Actor<'go' | 'unwatch' | 'kill'> {
      private watcher?: ActorRef<'die'>;
      override onReceive(m: 'go' | 'unwatch' | 'kill'): void {
        if (m === 'go') {
          this.watcher = this.context.spawn(Watched, 'wd') as ActorRef<'die'>;
          this.context.watch(this.watcher);
        } else if (m === 'unwatch') {
          this.context.unwatch(this.watcher!);
        } else {
          this.watcher!.tell('die');
        }
      }
      override onTerminated(_t: Terminated): void {
        terminatedReceived++;
      }
    }
    const sys = newSystem();
    const watched = sys.spawn(Watcher, 'p');
    watched.tell('go');
    watched.tell('unwatch');
    watched.tell('kill');
    // The assertion is that something does *not* arrive, so the wait has to be
    // anchored to the event that would have produced it: the target actually
    // stopping.  The old fixed 50 ms could expire before `kill` was even
    // handled, in which case the test passed without exercising anything.  The
    // short settle afterwards is the legitimate "and still nothing" window.
    await awaitCondition(() => targetStopped.value, {
      timeoutMs: 4_000,
      label: 'the unwatched target stopped',
    });
    // The settle window itself: an absence cannot be polled, so this is the span
    // in which a `Terminated` that should not exist would have arrived.
    await sleep(20);
    expect(terminatedReceived).toBe(0);
    await sys.terminate();
  });

  test('watching an already-terminated ref delivers Terminated immediately', async () => {
    const seen: string[] = [];
    class LateWatcher extends Actor<ActorRef> {
      override onReceive(m: ActorRef): void {
        this.context.watch(m);
      }
      override onTerminated(t: Terminated): void {
        seen.push(t.actor.path.name);
      }
    }
    class Target extends Actor<'nope'> {
      override onReceive(_: 'nope'): void {}
    }

    // "Already terminated" is the whole premise: if the target were still
    // running when the watcher watches it, `Terminated` would arrive by the
    // ordinary path and the test would pass without covering the late-watch
    // branch at all.  `ActorStopped` is published after the cell flips to
    // `terminated`, so it is the exact signal — a fixed sleep was a guess at it.
    const stopped: ActorStopped[] = [];
    const subscribed = { value: false };
    class StopWatcher extends Actor<ActorStopped> {
      override preStart(): void {
        this.system.eventStream.subscribe(this.self, ActorStopped);
        subscribed.value = true;
      }
      override onReceive(event: ActorStopped): void {
        stopped.push(event);
      }
    }

    const sys = newSystem();
    sys.spawn(StopWatcher, 'stops');
    await awaitCondition(() => subscribed.value, {
      timeoutMs: 4_000,
      label: 'the lifecycle listener subscribed',
    });

    // Create target, immediately stop it, wait until terminated.
    const target = sys.spawn(Target, 'dead');
    target.stop();
    await awaitCondition(() => stopped.some((event) => event.actor.equals(target)), {
      timeoutMs: 4_000,
      label: 'the target reached the terminated state',
    });

    // Now spin up a watcher that receives the (terminated) ref.
    const watcher = sys.spawn(LateWatcher, 'w');
    watcher.tell(target);
    await awaitCondition(() => seen.length === 1, {
      timeoutMs: 4_000,
      label: 'watching an already-terminated ref delivered Terminated',
    });
    expect(seen).toEqual(['dead']);
    await sys.terminate();
  });

  test('watch returns the same ref for chaining', async () => {
    class X extends Actor<string> {
      override onReceive(_: string): void {}
    }
    class Watcher extends Actor<'go'> {
      returnedSame?: boolean;
      override onReceive(_: 'go'): void {
        const child = this.context.spawn(X, 'x');
        const watched = this.context.watch(child);
        this.returnedSame = watched === child;
      }
    }
    const sys = newSystem();
    const instance = new Watcher();
    const ref = sys.spawn(() => instance, 'w');
    ref.tell('go');
    await awaitCondition(() => instance.returnedSame !== undefined, {
      timeoutMs: 4_000,
      label: 'the watcher handled `go`',
    });
    expect(instance.returnedSame).toBe(true);
    await sys.terminate();
  });
});

/* --------------------------- watchWith (#159) ---------------------------- */

/** Stops itself on request — the death every test below observes. */
class Worker extends Actor<'die'> {
  override onReceive(_: 'die'): void {
    this.self.stop();
  }
}

type StartCommand = { readonly kind: 'start' };
type WorkerLostMessage = { readonly kind: 'workerLost'; readonly name: string };
type SupervisorMessage = StartCommand | WorkerLostMessage;

describe('watch on a ref that is not a local actor (#918)', () => {
  /** A ref shape the framework cannot watch: no cell here, no node to ask. */
  class ForeignRef extends ActorRef<unknown> {
    readonly path = new ActorPath('foreign', null, 'elsewhere');
    tell(): void {
      /* goes nowhere */
    }
  }

  class Watching extends Actor<{ kind: 'watch'; subject: ActorRef }> {
    override onReceive(command: { kind: 'watch'; subject: ActorRef }): void {
      this.context.watch(command.subject);
    }
  }

  test('on a system that never joined a cluster, watch() says out loud that no Terminated can come', async () => {
    const logger = new RecordingLogger();
    const systemOptions = ActorSystemOptions.create().withLogger(logger).withLogLevel(LogLevel.Warn);
    const system = ActorSystem.create('dw-foreign', systemOptions);
    try {
      const watcher = system.spawn(Watching, 'watcher');
      const foreign = new ForeignRef();
      watcher.tell({ kind: 'watch', subject: foreign });
      await awaitCondition(
        () => logger.records.some((r) => r.level === 'warn' && r.message.includes('cannot deliver Terminated')),
        { timeoutMs: 4_000, label: 'the unsupported watch was reported' },
      );
      const warning = logger.records.find((r) => r.message.includes('cannot deliver Terminated'))!;
      expect(warning.message).toContain(foreign.path.toString());
      expect(warning.message).toContain('has not joined a cluster');
    } finally {
      await system.terminate();
    }
  });
});

describe('watchWith', () => {
  test('delivers the custom message instead of Terminated', async () => {
    const seen: string[] = [];
    class Supervisor extends Actor<SupervisorMessage> {
      // Recorded rather than left to the default death pact (#662), so a
      // stray plain `Terminated` would show up in `seen`.
      override onTerminated(terminated: Terminated): void {
        seen.push(`terminated:${terminated.actor.path.name}`);
      }
      override onReceive(message: SupervisorMessage): void {
        if (message.kind === 'start') {
          const worker = this.context.spawn(Worker, 'alice') as ActorRef<'die'>;
          this.context.watchWith(worker, { kind: 'workerLost', name: worker.path.name });
          worker.tell('die');
          return;
        }
        seen.push(`workerLost:${message.name}`);
      }
    }

    const sys = newSystem('watch-with');
    sys.spawn(Supervisor, 'supervisor').tell({ kind: 'start' });
    await awaitCondition(() => seen.length === 1, {
      timeoutMs: 4_000,
      label: 'the supervisor was told about the death',
    });
    // The point of the feature: `Terminated` never reaches the protocol.
    expect(seen).toEqual(['workerLost:alice']);
    await sys.terminate();
  });

  test('two watchWith registrations name their own subjects', async () => {
    const seen: string[] = [];
    class Supervisor extends Actor<SupervisorMessage> {
      // Recorded rather than left to the default death pact (#662), so a
      // stray plain `Terminated` would show up in `seen`.
      override onTerminated(_terminated: Terminated): void {
        seen.push('terminated');
      }
      override onReceive(message: SupervisorMessage): void {
        if (message.kind === 'start') {
          const alice = this.context.spawn(Worker, 'alice') as ActorRef<'die'>;
          const bob = this.context.spawn(Worker, 'bob') as ActorRef<'die'>;
          this.context.watchWith(alice, { kind: 'workerLost', name: 'alice' });
          this.context.watchWith(bob, { kind: 'workerLost', name: 'bob' });
          bob.tell('die');
          alice.tell('die');
          return;
        }
        seen.push(message.name);
      }
    }

    const sys = newSystem('watch-with-many');
    sys.spawn(Supervisor, 'supervisor').tell({ kind: 'start' });
    await awaitCondition(() => seen.length === 2, {
      timeoutMs: 4_000,
      label: 'both deaths were reported',
    });
    // Two deaths, two different domain messages — no ref comparison anywhere
    // in the handler.  Arrival order between two independent cells is not
    // determined, so compare as a set.
    expect(seen.slice().sort()).toEqual(['alice', 'bob']);
    await sys.terminate();
  });

  test('watchWith after watch replaces the Terminated (last call wins)', async () => {
    const seen: string[] = [];
    class Supervisor extends Actor<SupervisorMessage> {
      // Recorded rather than left to the default death pact (#662), so a
      // stray plain `Terminated` would show up in `seen`.
      override onTerminated(_terminated: Terminated): void {
        seen.push('terminated');
      }
      override onReceive(message: SupervisorMessage): void {
        if (message.kind === 'start') {
          const worker = this.context.spawn(Worker, 'alice') as ActorRef<'die'>;
          this.context.watch(worker);
          this.context.watchWith(worker, { kind: 'workerLost', name: 'alice' });
          worker.tell('die');
          return;
        }
        seen.push(`workerLost:${message.name}`);
      }
    }

    const sys = newSystem('watch-with-upgrade');
    sys.spawn(Supervisor, 'supervisor').tell({ kind: 'start' });
    await awaitCondition(() => seen.length === 1, {
      timeoutMs: 4_000,
      label: 'the supervisor was told about the death',
    });
    expect(seen).toEqual(['workerLost:alice']);
    await sys.terminate();
  });

  test('a plain watch after watchWith goes back to Terminated', async () => {
    // The direction that is easy to get wrong: `watch` sees the ref is already
    // being watched and could return early, leaving the custom message in
    // place and quietly ignoring the caller's downgrade.
    const seen: string[] = [];
    class Supervisor extends Actor<SupervisorMessage> {
      // Recorded rather than left to the default death pact (#662), so a
      // stray plain `Terminated` would show up in `seen`.
      override onTerminated(terminated: Terminated): void {
        seen.push(`terminated:${terminated.actor.path.name}`);
      }
      override onReceive(message: SupervisorMessage): void {
        if (message.kind === 'start') {
          const worker = this.context.spawn(Worker, 'alice') as ActorRef<'die'>;
          this.context.watchWith(worker, { kind: 'workerLost', name: 'alice' });
          this.context.watch(worker);
          worker.tell('die');
          return;
        }
        seen.push(`workerLost:${message.name}`);
      }
    }

    const sys = newSystem('watch-with-downgrade');
    sys.spawn(Supervisor, 'supervisor').tell({ kind: 'start' });
    await awaitCondition(() => seen.length === 1, {
      timeoutMs: 4_000,
      label: 'the supervisor was told about the death',
    });
    expect(seen).toEqual(['terminated:alice']);
    await sys.terminate();
  });

  test('unwatch drops a watchWith registration', async () => {
    const seen: string[] = [];
    const workerStopped = { value: false };
    class ObservedWorker extends Actor<'die'> {
      override onReceive(_: 'die'): void {
        this.self.stop();
      }
      override postStop(): void {
        workerStopped.value = true;
      }
    }
    class Supervisor extends Actor<SupervisorMessage> {
      // Recorded rather than left to the default death pact (#662), so a
      // stray plain `Terminated` would show up in `seen`.
      override onTerminated(_terminated: Terminated): void {
        seen.push('terminated');
      }
      override onReceive(message: SupervisorMessage): void {
        if (message.kind === 'start') {
          const worker = this.context.spawn(ObservedWorker, 'alice') as ActorRef<'die'>;
          this.context.watchWith(worker, { kind: 'workerLost', name: 'alice' });
          this.context.unwatch(worker);
          worker.tell('die');
          return;
        }
        seen.push(`workerLost:${message.name}`);
      }
    }

    const sys = newSystem('watch-with-unwatch');
    sys.spawn(Supervisor, 'supervisor').tell({ kind: 'start' });
    // Asserting that nothing arrives means anchoring on the event that would
    // have produced it, then allowing a short settle window.
    await awaitCondition(() => workerStopped.value, {
      timeoutMs: 4_000,
      label: 'the unwatched worker stopped',
    });
    // The settle window itself: an absence cannot be polled, so this is the span
    // in which a notification the `unwatch` should have cancelled would arrive.
    await sleep(20);
    expect(seen).toEqual([]);
    await sys.terminate();
  });

  test('watchWith on an already-terminated ref delivers the custom message immediately', async () => {
    // `_addWatcher` answers a dead target on the spot rather than through the
    // notification path, so it is a second entry point into delivery — and the
    // one that would still hand out a raw `Terminated` if the substitution
    // lived on the dying cell instead of on the watcher.
    const seen: string[] = [];
    const stopped: ActorStopped[] = [];
    const subscribed = { value: false };
    class StopWatcher extends Actor<ActorStopped> {
      override preStart(): void {
        this.system.eventStream.subscribe(this.self, ActorStopped);
        subscribed.value = true;
      }
      override onReceive(event: ActorStopped): void {
        stopped.push(event);
      }
    }
    class LateSupervisor extends Actor<ActorRef | WorkerLostMessage> {
      // Recorded rather than left to the default death pact (#662), so a
      // stray plain `Terminated` would show up in `seen`.
      override onTerminated(_terminated: Terminated): void {
        seen.push('terminated');
      }
      override onReceive(message: ActorRef | WorkerLostMessage): void {
        if (message instanceof ActorRef) {
          this.context.watchWith(message, { kind: 'workerLost', name: message.path.name });
          return;
        }
        seen.push(`workerLost:${message.name}`);
      }
    }

    const sys = newSystem('watch-with-late');
    sys.spawn(StopWatcher, 'stops');
    await awaitCondition(() => subscribed.value, {
      timeoutMs: 4_000,
      label: 'the lifecycle listener subscribed',
    });

    const worker = sys.spawn(Worker, 'alice');
    worker.stop();
    await awaitCondition(() => stopped.some((event) => event.actor.equals(worker)), {
      timeoutMs: 4_000,
      label: 'the worker reached the terminated state',
    });

    sys.spawn(LateSupervisor, 'supervisor').tell(worker);
    await awaitCondition(() => seen.length === 1, {
      timeoutMs: 4_000,
      label: 'the late watcher was told about the death',
    });
    expect(seen).toEqual(['workerLost:alice']);
    await sys.terminate();
  });

  test('a re-spawned name is a fresh subject and needs its own watchWith', async () => {
    // Watch bookkeeping is keyed by incarnation, not by address, so the
    // successor of a stopped name does not inherit the predecessor's
    // registration — which is also the answer to "does the custom message fire
    // again after a restart": only if you ask again.
    const seen: string[] = [];
    type GenerationStartCommand = { readonly kind: 'start'; readonly generation: number };
    type GenerationLostMessage = { readonly kind: 'workerLost'; readonly generation: number };
    type GenerationMessage = GenerationStartCommand | GenerationLostMessage;

    class Supervisor extends Actor<GenerationMessage> {
      // Recorded rather than left to the default death pact (#662), so a
      // stray plain `Terminated` would show up in `seen`.
      override onTerminated(_terminated: Terminated): void {
        seen.push('terminated');
      }
      override onReceive(message: GenerationMessage): void {
        if (message.kind === 'start') {
          const worker = this.context.spawn(Worker, 'alice') as ActorRef<'die'>;
          this.context.watchWith(worker, { kind: 'workerLost', generation: message.generation });
          worker.tell('die');
          return;
        }
        seen.push(`lost:${message.generation}`);
        // Same name, new incarnation — and a second registration, because the
        // first was consumed by the death that just arrived.
        if (message.generation === 1) this.self.tell({ kind: 'start', generation: 2 });
      }
    }

    const sys = newSystem('watch-with-incarnation');
    sys.spawn(Supervisor, 'supervisor').tell({ kind: 'start', generation: 1 });
    await awaitCondition(() => seen.length === 2, {
      timeoutMs: 4_000,
      label: 'both incarnations of the worker were reported',
    });
    expect(seen).toEqual(['lost:1', 'lost:2']);
    await sys.terminate();
  });

  test('a re-spawned parent hands its new child a fresh uid, so a racing watch is kept (#1833)', async () => {
    // The uid used to come from a counter on the parent's cell, so a parent
    // stopped and spawned again started over and issued its new child the
    // path#uid the previous incarnation's child had.  The watcher below calls
    // `watch(successor)` while the old child's `Terminated` is still in its
    // mailbox: with the two incarnations sharing one watch key, the new
    // registration was dropped as already present, the old `Terminated`
    // retired it, and the successor's death arrived as unwatched.
    const children: ActorRef[] = [];
    const seen: string[] = [];
    class Child extends Actor<'noop'> {
      override onReceive(_: 'noop'): void {}
    }
    class Parent extends Actor<'noop'> {
      override preStart(): void {
        children.push(this.context.spawn(Child, 'child'));
      }
      override onReceive(_: 'noop'): void {}
    }
    type RaceCommand = { readonly kind: 'race'; readonly respawn: () => Promise<ActorRef> };
    class Watcher extends Actor<RaceCommand> {
      override onTerminated(terminated: Terminated): void {
        seen.push(`terminated:${terminated.actor.path.uid}`);
      }
      override async onReceive(message: RaceCommand): Promise<void> {
        this.context.watch(children[0]!);
        // The handler is awaited, so the old child's Terminated queues behind
        // it while the parent is stopped and spawned again.
        const successor = await message.respawn();
        this.context.watch(successor);
        successor.stop();
      }
    }

    const sys = newSystem('watch-respawned-parent');
    const firstParent = sys.spawn(Parent, 'parent');
    await awaitCondition(() => children.length === 1, {
      timeoutMs: 4_000,
      label: 'the first child was spawned',
    });
    const respawn = async (): Promise<ActorRef> => {
      await gracefulStop(firstParent, 4_000);
      await awaitCondition(
        () => {
          try {
            sys.spawn(Parent, 'parent');
            return true;
          } catch {
            return false;
          }
        },
        { timeoutMs: 4_000, label: 'the parent name was free again' },
      );
      await awaitCondition(() => children.length === 2, {
        timeoutMs: 4_000,
        label: 'the second child was spawned',
      });
      return children[1]!;
    };
    sys.spawn(Watcher, 'watcher').tell({ kind: 'race', respawn });

    await awaitCondition(() => seen.length === 2, {
      timeoutMs: 4_000,
      label: 'both incarnations of the child were reported',
    });
    expect(children[0]!.path.toString()).toBe(children[1]!.path.toString());
    expect(children[0]!.path.uid).not.toBe(children[1]!.path.uid);
    expect(seen).toEqual([`terminated:${children[0]!.path.uid}`, `terminated:${children[1]!.path.uid}`]);
    await sys.terminate();
  });
});

/* ------------------------ death pact (#453, #662) ------------------------- */

/**
 * Since #662 the runtime is the producer of `DeathPactError`: a plain
 * `watch` hands the death to `onTerminated`, whose default throws it, so an
 * actor that watches and does not say what the death means fails and its
 * supervisor decides.  An actor that does not care overrides `onTerminated`
 * with a body that absorbs it.  (#453 pinned the opposite — "the runtime never
 * raises it" — and these tests replace that contract.)
 */
describe('death pact', () => {
  /** Records what supervision was asked to decide, then stops the actor. */
  const recordingStrategy = (decided: Error[]): SupervisorStrategy =>
    new OneForOneStrategy((error) => {
      decided.push(error);
      return Directive.Stop;
    });

  test('an unhandled Terminated is a death pact — the default onTerminated throws DeathPactError', async () => {
    // Changed by #662: this used to assert that ignoring a `Terminated` raised
    // nothing.  The default `onTerminated` now throws, so the same watcher
    // reaches supervision with a `DeathPactError` naming the dead worker.
    const decided: Error[] = [];

    class ObservedWorker extends Actor<'die'> {
      override onReceive(_: 'die'): void {
        this.self.stop();
      }
    }
    /** Watches, and says nothing about what the death means. */
    class SilentWatcher extends Actor<'go'> {
      override onReceive(_: 'go'): void {
        const worker = this.context.spawn(ObservedWorker, 'alice') as ActorRef<'die'>;
        this.context.watch(worker);
        worker.tell('die');
      }
    }

    const sys = newSystem('death-pact-default');
    sys.spawn(SilentWatcher, 'watcher', { supervisorStrategy: recordingStrategy(decided) }).tell('go');

    await awaitCondition(() => decided.length === 1, {
      timeoutMs: 4_000,
      label: 'the unhandled Terminated reached supervision as a death pact',
    });
    const failure = decided[0] as DeathPactError;
    expect(failure).toBeInstanceOf(DeathPactError);
    expect(failure.actorPath).toContain('alice');
    await sys.terminate();
  });

  test('an onTerminated override that ignores the death raises nothing', async () => {
    const decided: Error[] = [];
    const sawTerminated = { value: false };
    const pongs: string[] = [];

    class ObservedWorker extends Actor<'die'> {
      override onReceive(_: 'die'): void {
        this.self.stop();
      }
    }
    /**
     * Takes the death and does nothing with it.  Setting the flag is not
     * "handling" it in any sense the framework can observe — it is the anchor
     * proving the signal really was dispatched, so the assertions below cannot
     * pass vacuously on a Terminated that never arrived.
     */
    class SilentWatcher extends Actor<'go' | 'ping'> {
      override onReceive(message: 'go' | 'ping'): void {
        if (message === 'go') {
          const worker = this.context.spawn(ObservedWorker, 'alice') as ActorRef<'die'>;
          this.context.watch(worker);
          worker.tell('die');
          return;
        }
        pongs.push('pong');
      }
      override onTerminated(_terminated: Terminated): void {
        sawTerminated.value = true;
      }
    }

    const sys = newSystem('death-pact-silent');
    const watcher = sys.spawn(SilentWatcher, 'watcher', {
      supervisorStrategy: recordingStrategy(decided),
    });
    watcher.tell('go');
    await awaitCondition(() => sawTerminated.value, {
      timeoutMs: 4_000,
      label: 'the ignored Terminated reached the watcher',
    });

    // Sent only after the death was dispatched, so the answer proves the
    // watcher outlived it: a stopped actor never replies, and a restarted one
    // would have gone through the decider first.
    watcher.tell('ping');
    await awaitCondition(() => pongs.length === 1, {
      timeoutMs: 4_000,
      label: 'the watcher kept processing after the ignored Terminated',
    });
    expect(decided).toEqual([]);
    await sys.terminate();
  });

  test('an application may throw DeathPactError itself and supervision decides on it', async () => {
    const decided: Error[] = [];
    const watcherStopped = { value: false };

    class ObservedWorker extends Actor<'die'> {
      override onReceive(_: 'die'): void {
        this.self.stop();
      }
    }
    /** The manual death pact: this watcher has no purpose without its worker. */
    class PactWatcher extends Actor<'go'> {
      override onReceive(_: 'go'): void {
        const worker = this.context.spawn(ObservedWorker, 'alice') as ActorRef<'die'>;
        this.context.watch(worker);
        worker.tell('die');
      }
      override onTerminated(terminated: Terminated): void {
        throw new DeathPactError(terminated.actor.path.toString());
      }
      override postStop(): void {
        watcherStopped.value = true;
      }
    }

    const sys = newSystem('death-pact-manual');
    sys.spawn(PactWatcher, 'watcher', { supervisorStrategy: recordingStrategy(decided) }).tell('go');

    await awaitCondition(() => decided.length === 1, {
      timeoutMs: 4_000,
      label: 'supervision was asked to decide the death pact',
    });
    const failure = decided[0] as DeathPactError;
    expect(failure).toBeInstanceOf(DeathPactError);
    expect(failure.name).toBe('DeathPactError');
    // The path of the actor whose death broke the pact, not the watcher's.
    expect(failure.actorPath).toContain('alice');

    await awaitCondition(() => watcherStopped.value, {
      timeoutMs: 4_000,
      label: 'the directive the decider returned stopped the watcher',
    });
    await sys.terminate();
  });

  test('a Terminated never reaches an exhaustive() matcher — the death pact decides instead', async () => {
    // Changed by #662: the watcher's protocol never mentions `Terminated`, and
    // this used to assert that the death reached its matcher anyway and failed
    // as ts-pattern's `NonExhaustiveError`.  The cell now hands the death to
    // `onTerminated`, so the matcher never sees it and supervision gets the
    // default's `DeathPactError` instead.
    const decided: Error[] = [];

    class ObservedWorker extends Actor<'die'> {
      override onReceive(_: 'die'): void {
        this.self.stop();
      }
    }
    class ExhaustiveWatcher extends Actor<StartCommand> {
      override onReceive(message: StartCommand): void {
        match(message)
          .with({ kind: 'start' }, () => this.onStart())
          .exhaustive();
      }

      private onStart(): void {
        const worker = this.context.spawn(ObservedWorker, 'alice') as ActorRef<'die'>;
        this.context.watch(worker);
        worker.tell('die');
      }
    }

    const sys = newSystem('death-pact-exhaustive');
    sys.spawn(ExhaustiveWatcher, 'watcher', { supervisorStrategy: recordingStrategy(decided) }).tell({ kind: 'start' });

    await awaitCondition(() => decided.length === 1, {
      timeoutMs: 4_000,
      label: 'the unhandled Terminated reached supervision',
    });
    const failure = decided[0] as Error;
    expect(failure).toBeInstanceOf(DeathPactError);
    expect(failure.message).not.toContain('no pattern matches value');
    await sys.terminate();
  });
});
