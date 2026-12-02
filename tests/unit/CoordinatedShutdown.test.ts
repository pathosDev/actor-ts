import { describe, expect, spyOn, test } from 'bun:test';
import { Actor } from '../../src/Actor.js';
import { ActorSystem } from '../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../src/ActorSystemOptions.js';
import {
  ActorSystemTerminateReason,
  ClusterDowningReason,
  ClusterJoinUnsuccessfulReason,
  ClusterLeavingReason,
  CoordinatedShutdown,
  CoordinatedShutdownId,
  Phases,
  ProcessTerminateReason,
  UnknownReason,
  type Reason,
} from '../../src/CoordinatedShutdown.js';
import type { ConfigObject } from '../../src/config/HoconParser.js';
import { EVENT_LOOP_KEEPALIVE_INTERVAL_MS } from '../../src/Constants.js';
import { LogLevel, NoopLogger } from '../../src/Logger.js';
import { MAX_TIMER_DELAY_MS } from '../../src/util/Constants.js';
import { awaitCondition, sleep } from '../util/AwaitCondition.js';
import { RecordingLogger } from '../util/RecordingLogger.js';

const newSystem = (name = 'cs-unit'): ActorSystem => {
  const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  return ActorSystem.create(name, sysOptions);
};

describe('CoordinatedShutdown basics', () => {
  test('is an Extension with a dedicated id', async () => {
    const sys = newSystem();
    const cs = sys.extension(CoordinatedShutdownId);
    expect(cs).toBeInstanceOf(CoordinatedShutdown);
    // Same id returns the same instance.
    expect(sys.extension(CoordinatedShutdownId)).toBe(cs);
    await sys.terminate();
  });

  test('run() eventually terminates the ActorSystem', async () => {
    const sys = newSystem();
    const cs = sys.extension(CoordinatedShutdownId);
    expect(sys.isTerminated).toBe(false);
    await cs.run(ActorSystemTerminateReason.instance);
    expect(sys.isTerminated).toBe(true);
    expect(cs.isComplete).toBe(true);
  });

  test('phases run in declared order with reason passed through', async () => {
    const sys = newSystem();
    const cs = sys.extension(CoordinatedShutdownId);
    const order: string[] = [];

    cs.addTask(Phases.BeforeServiceUnbind, 't-a', (r) => {
      order.push(`a:${r.name}`);
    });
    cs.addTask(Phases.ServiceUnbind, 't-b', (r) => {
      order.push(`b:${r.name}`);
    });
    cs.addTask(Phases.ClusterLeave, 't-c', (r) => {
      order.push(`c:${r.name}`);
    });
    cs.addTask(Phases.BeforeActorSystemTerminate, 't-d', (r) => {
      order.push(`d:${r.name}`);
    });

    await cs.run(new ProcessTerminateReason('SIGTERM'));

    expect(order).toEqual([
      'a:ProcessTerminateReason',
      'b:ProcessTerminateReason',
      'c:ProcessTerminateReason',
      'd:ProcessTerminateReason',
    ]);
  });

  test('tasks within a phase run in parallel', async () => {
    const sys = newSystem();
    const cs = sys.extension(CoordinatedShutdownId);
    // **One** trace, not a starts array and an ends array.  Two arrays cannot
    // tell the two schedules apart: run sequentially they read `['1', '2']` and
    // `['1', '2']`, exactly as they do run in parallel, because each records
    // only its own events in its own order.  Interleaving them is the whole
    // observation.
    const trace: string[] = [];

    // Equal delays are the fixture: both tasks have to be in flight at the same
    // time, or "within a phase run in parallel" has nothing to observe.
    cs.addTask(Phases.BeforeServiceUnbind, 'slow-1', async () => {
      trace.push('start-1');
      await sleep(30); // the overlap, not a wait — see above
      trace.push('end-1');
    });
    cs.addTask(Phases.BeforeServiceUnbind, 'slow-2', async () => {
      trace.push('start-2');
      await sleep(30); // the overlap, not a wait — see above
      trace.push('end-2');
    });

    await cs.run();

    // Parallelism as an ordering fact rather than a duration.  Sequential
    // execution produces `start-1, end-1, start-2, end-2`; parallel puts both
    // starts before either end.  The `elapsed < 500` this replaces established
    // the same thing by asserting the machine's speed against two 30 ms tasks,
    // and could only ever be the weaker version of it (#1338).
    expect(trace).toEqual(['start-1', 'start-2', 'end-1', 'end-2']);
  });

  test('the built-in terminate task stops the system even if user code is empty', async () => {
    const sys = newSystem();
    const cs = sys.extension(CoordinatedShutdownId);
    await cs.run();
    expect(sys.isTerminated).toBe(true);
  });
});

describe('CoordinatedShutdown task registration', () => {
  test('duplicate task name in a phase is rejected', async () => {
    const sys = newSystem();
    const cs = sys.extension(CoordinatedShutdownId);
    cs.addTask(Phases.ServiceUnbind, 'x', () => {});
    expect(() => cs.addTask(Phases.ServiceUnbind, 'x', () => {})).toThrow(/already registered/);
    await sys.terminate();
  });

  test('unknown phase is rejected', async () => {
    const sys = newSystem();
    const cs = sys.extension(CoordinatedShutdownId);
    expect(() => cs.addTask('imaginary-phase', 't', () => {})).toThrow(/unknown phase/i);
    await sys.terminate();
  });
});

describe('CoordinatedShutdown error handling', () => {
  test('a failing task does not stop the pipeline (default recover=true)', async () => {
    const sys = newSystem();
    const cs = sys.extension(CoordinatedShutdownId);
    const events: string[] = [];
    cs.addTask(Phases.ServiceUnbind, 'boom', () => {
      throw new Error('bad');
    });
    cs.addTask(Phases.ServiceRequestsDone, 'ok', () => {
      events.push('after-boom');
    });
    await cs.run();
    expect(events).toEqual(['after-boom']);
    expect(sys.isTerminated).toBe(true);
  });

  test('task timeout is enforced; remaining phases still run', async () => {
    const sys = newSystem();
    const cs = sys.extension(CoordinatedShutdownId);
    // Phase budget (5 ms) is shorter than the task's wall time (50 ms) —
    // the race must reject via timeout and the pipeline must continue.
    cs.setPhaseTimeout(Phases.ServiceUnbind, 5);
    const seen: string[] = [];
    // The 50 ms IS the assertion: it has to outrun the 5 ms phase budget set
    // above, which is what makes the timeout fire.
    cs.addTask(Phases.ServiceUnbind, 'slow', () => Bun.sleep(50));
    cs.addTask(Phases.ServiceRequestsDone, 'next', () => {
      seen.push('next');
    });
    await cs.run();
    expect(seen).toEqual(['next']);
    // Give the slow task a chance to settle naturally before the process exits.
    await Bun.sleep(80);
  });
});

describe('CoordinatedShutdown.run idempotency', () => {
  test('calling run twice returns the same promise', async () => {
    const sys = newSystem();
    const cs = sys.extension(CoordinatedShutdownId);
    const p1 = cs.run();
    const p2 = cs.run(new ActorSystemTerminateReason());
    expect(p1).toBe(p2);
    await p1;
  });

  test('isRunning / isComplete reflect state', async () => {
    const sys = newSystem();
    const cs = sys.extension(CoordinatedShutdownId);
    expect(cs.isRunning).toBe(false);
    expect(cs.isComplete).toBe(false);
    const shutdownPromise = cs.run();
    expect(cs.isRunning).toBe(true);
    await shutdownPromise;
    expect(cs.isComplete).toBe(true);
  });
});

describe('CoordinatedShutdown custom phases', () => {
  test('addPhase rejects duplicate and unknown dependencies', async () => {
    const sys = newSystem();
    const cs = sys.extension(CoordinatedShutdownId);
    expect(() =>
      cs.addPhase({
        name: Phases.ServiceUnbind, // already exists
        timeoutMs: 1_000,
        dependsOn: [],
        recover: true,
      }),
    ).toThrow(/already exists/);
    expect(() =>
      cs.addPhase({
        name: 'custom',
        timeoutMs: 1_000,
        dependsOn: ['unknown'],
        recover: true,
      }),
    ).toThrow(/unknown/);
    await sys.terminate();
  });

  test('a custom phase runs after its dependencies', async () => {
    const sys = newSystem();
    const cs = sys.extension(CoordinatedShutdownId);
    const order: string[] = [];
    cs.addPhase({
      name: 'custom-late',
      timeoutMs: 1_000,
      dependsOn: [Phases.ActorSystemTerminate],
      recover: true,
    });
    cs.addTask(Phases.ActorSystemTerminate, 'core', () => {
      order.push('core');
    });
    cs.addTask('custom-late', 'tail', () => {
      order.push('tail');
    });
    await cs.run();
    expect(order).toEqual(['core', 'tail']);
  });
});

describe('CoordinatedShutdown Reasons', () => {
  test('built-in reasons carry stable names', () => {
    expect(UnknownReason.instance.name).toBe('UnknownReason');
    expect(new ActorSystemTerminateReason().name).toBe('ActorSystemTerminateReason');
    const sig = new ProcessTerminateReason('SIGTERM');
    expect(sig.name).toBe('ProcessTerminateReason');
    expect(sig.toString()).toContain('SIGTERM');
  });
});

describe('CoordinatedShutdown — removing tasks', () => {
  test('a removed task does not run, and its name is free again', async () => {
    const system = newSystem('cs-remove');
    const shutdown = system.extension(CoordinatedShutdownId);
    const ran: string[] = [];

    shutdown.addTask(Phases.ServiceUnbind, 'release', async () => {
      ran.push('first');
    });
    expect(shutdown.removeTask(Phases.ServiceUnbind, 'release')).toBe(true);

    // The point of removal: the same name can be registered again, which
    // is what lets a component re-acquire a resource it gave back.
    shutdown.addTask(Phases.ServiceUnbind, 'release', async () => {
      ran.push('second');
    });

    await shutdown.run();
    expect(ran).toEqual(['second']);
  });

  test('removing something that is not there is not an error', () => {
    const system = newSystem('cs-remove-missing');
    const shutdown = system.extension(CoordinatedShutdownId);
    expect(shutdown.removeTask(Phases.ServiceUnbind, 'never-added')).toBe(false);
    expect(shutdown.removeTask('no-such-phase', 'never-added')).toBe(false);
    void system.terminate();
  });
});

// #644 / #764 — `removeProcessHooks()` called `process.removeAllListeners(sig)`,
// so detaching one ActorSystem's shutdown hooks tore out the application's
// own SIGTERM handling, every other library's, and any second system's.
describe('CoordinatedShutdown process hooks', () => {
  test('removing hooks leaves other listeners alone', () => {
    const applicationHandler = (): void => {};
    const before = process.listenerCount('SIGTERM');
    process.on('SIGTERM', applicationHandler);

    const system = newSystem('hooks-isolation');
    const shutdown = system.extension(CoordinatedShutdownId);
    shutdown.installProcessHooks(['SIGTERM']);
    expect(process.listenerCount('SIGTERM')).toBe(before + 2);

    shutdown.removeProcessHooks();

    // The application's handler survives; only ours went.
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);
    expect(process.listeners('SIGTERM')).toContain(applicationHandler);

    process.off('SIGTERM', applicationHandler);
    void system.terminate();
  });

  test('two systems detach independently', () => {
    // The second ActorSystem in a process used to be collateral damage.
    const before = process.listenerCount('SIGINT');
    const first = newSystem('hooks-first');
    const second = newSystem('hooks-second');
    first.extension(CoordinatedShutdownId).installProcessHooks(['SIGINT']);
    second.extension(CoordinatedShutdownId).installProcessHooks(['SIGINT']);
    expect(process.listenerCount('SIGINT')).toBe(before + 2);

    first.extension(CoordinatedShutdownId).removeProcessHooks();

    expect(process.listenerCount('SIGINT')).toBe(before + 1);

    second.extension(CoordinatedShutdownId).removeProcessHooks();
    expect(process.listenerCount('SIGINT')).toBe(before);

    void first.terminate();
    void second.terminate();
  });

  test('removing twice is harmless', () => {
    const before = process.listenerCount('SIGTERM');
    const system = newSystem('hooks-idempotent');
    system.extension(CoordinatedShutdownId).installProcessHooks(['SIGTERM']);
    system.extension(CoordinatedShutdownId).removeProcessHooks();
    system.extension(CoordinatedShutdownId).removeProcessHooks();
    expect(process.listenerCount('SIGTERM')).toBe(before);
    void system.terminate();
  });

  // The hooks now go through `src/runtime/signals/`, which skips a signal
  // the platform cannot deliver instead of registering it.  Nothing on Bun
  // or Node is skipped; the assertion is that the filter did not start
  // silently dropping ordinary ones.
  test('a signal no process can catch is skipped, not registered', () => {
    const system = newSystem('hooks-uncatchable');
    system.extension(CoordinatedShutdownId).installProcessHooks(['SIGKILL', 'SIGTERM']);
    expect(process.listenerCount('SIGKILL')).toBe(0);
    system.extension(CoordinatedShutdownId).removeProcessHooks();
    void system.terminate();
  });
});

// #549 — the one-liner that replaces a hand-rolled `process.on('SIGTERM', …)`
// in every service's `main`.
describe('ActorSystem.runUntilTerminated', () => {
  test('resolves once the system is down and detaches its handlers', async () => {
    const before = process.listenerCount('SIGTERM');
    const system = newSystem('run-until-terminated');

    const running = system.runUntilTerminated(['SIGTERM']);
    // Installed while it is waiting…
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);

    await system.extension(CoordinatedShutdownId).run(ActorSystemTerminateReason.instance);
    await running;

    expect(system.isTerminated).toBe(true);
    // …and gone once it returns.  Not housekeeping: on Deno a signal
    // listener holds the event loop open with no `unref`, so leaving one
    // behind means the process never exits.
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });

  test('holds the event loop open while it waits, and lets go on the way out', async () => {
    // The failure this pins cannot be observed from inside a process: Node
    // unrefs its signal handles, so an idle service that had installed
    // SIGTERM and nothing else drained its event loop and exited *instead of*
    // waiting for the signal it had just armed itself for.  Bun — which runs
    // this suite — refs its handles, so the suite could never have shown it;
    // only Node's smoke arm did, with `code=13`, an unsettled top-level await
    // and no shutdown at all.
    //
    // What is assertable here is the wiring, and it is the half that can
    // regress silently: a hold is taken for exactly as long as the promise is
    // pending.  That a *referenced timer* is what keeps all three runtimes
    // alive is the claim `tests/smoke/cases/28-graceful-shutdown-signals.mjs`
    // exists to prove, in a real process, per runtime.
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const held = new Set<unknown>();
    globalThis.setInterval = ((handler: () => void, delayMs?: number): unknown => {
      const timer = realSetInterval(handler, delayMs);
      // Only the keep-alive, identified by its interval: the system under
      // test is free to run timers of its own while this is patched.
      if (delayMs === EVENT_LOOP_KEEPALIVE_INTERVAL_MS) held.add(timer);
      return timer;
    }) as unknown as typeof globalThis.setInterval;
    globalThis.clearInterval = ((timer?: unknown): void => {
      held.delete(timer);
      realClearInterval(timer as Parameters<typeof globalThis.clearInterval>[0]);
    }) as unknown as typeof globalThis.clearInterval;

    try {
      const system = newSystem('run-until-terminated-keepalive');
      const running = system.runUntilTerminated(['SIGTERM']);
      expect(held.size).toBe(1);

      await system.terminate();
      await running;

      // Released in the same `finally` as the handlers.  A keep-alive that
      // outlived the wait would be the mirror image of the bug it fixes: a
      // process that can no longer exit.
      expect(held.size).toBe(0);
    } finally {
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    }
  });

  test('a plain terminate() also releases it', async () => {
    const before = process.listenerCount('SIGINT');
    const system = newSystem('run-until-terminated-direct');

    const running = system.runUntilTerminated(['SIGINT']);
    expect(process.listenerCount('SIGINT')).toBe(before + 1);

    await system.terminate();
    await running;

    expect(process.listenerCount('SIGINT')).toBe(before);
  });

  test('waits for tasks that share the final phase with the terminator', async () => {
    const system = newSystem('run-until-terminated-final-phase');
    let sibling = false;
    system.extension(CoordinatedShutdownId).addTask(Phases.ActorSystemTerminate, 'slow-sibling', async () => {
      // The delay is the fixture: it is what keeps the sibling in flight past
      // the point `whenTerminated()` alone would have resolved.
      await sleep(30);
      sibling = true;
    });

    const running = system.runUntilTerminated(['SIGTERM']);
    void system.extension(CoordinatedShutdownId).run(ActorSystemTerminateReason.instance);
    await running;

    // `whenTerminated()` alone would have resolved while this was still in
    // flight — the phase runs its tasks in parallel.
    expect(sibling).toBe(true);
  });

  test('returns immediately for a system that is already down', async () => {
    const before = process.listenerCount('SIGTERM');
    const system = newSystem('run-until-terminated-late');
    await system.terminate();

    await system.runUntilTerminated(['SIGTERM']);

    expect(process.listenerCount('SIGTERM')).toBe(before);
  });
});

describe('framework task auto-registration', () => {
  const withAutoRegister = (value: boolean): ActorSystem => {
    const sysOptions = ActorSystemOptions.create()
      .withLogger(new NoopLogger())
      .withLogLevel(LogLevel.Off)
      .withConfig({ 'actor-ts': { 'coordinated-shutdown': { 'auto-register-tasks': value } } });
    return ActorSystem.create('auto-register', sysOptions);
  };

  test('defaults to on', async () => {
    const system = newSystem('auto-register-default');
    const shutdown = system.extension(CoordinatedShutdownId);
    expect(shutdown.autoRegisterTasks).toBe(true);
    expect(shutdown.addFrameworkTask(Phases.ServiceStop, 'framework', () => {})).toBe(true);
    await system.terminate();
  });

  test('off drops the framework task and keeps the explicit one', async () => {
    const system = withAutoRegister(false);
    const shutdown = system.extension(CoordinatedShutdownId);
    const ran: string[] = [];

    expect(
      shutdown.addFrameworkTask(Phases.ServiceStop, 'framework', () => {
        ran.push('framework');
      }),
    ).toBe(false);
    shutdown.addTask(Phases.ServiceStop, 'mine', () => {
      ran.push('mine');
    });

    await shutdown.run(UnknownReason.instance);
    expect(ran).toEqual(['mine']);
  });

  test('off does not disable the phases themselves', async () => {
    const system = withAutoRegister(false);
    const shutdown = system.extension(CoordinatedShutdownId);
    await shutdown.run(UnknownReason.instance);
    // The built-in terminator is not a framework task — opting out of
    // auto-registration is not opting out of shutting down.
    expect(system.isTerminated).toBe(true);
  });
});

// #1455 — `terminate()` was only ever the bare teardown: a program that called
// it left its HTTP port bound and its cluster node up, because every framework
// task lives in a phase.  Asked to, it now runs the pipeline first.
//
// A phase budget above bun's 5 s per-test cap recurs below, and it is the
// point of those tests: a task that waits on the run it belongs to does not
// hang forever, it holds its phase until the budget abandons it with a WARN.
// "Does not hang" therefore passes against that defect at the default 5 s;
// a budget the runner gives up on first turns it into a red test.
const ABOVE_THE_TEST_TIMEOUT = '30s';

/** A system whose log a test can read, with `actor-ts.coordinated-shutdown` set to `settings`. */
const withRecordedLog = (name: string, settings: ConfigObject = {}): { system: ActorSystem; log: RecordingLogger } => {
  const log = new RecordingLogger();
  const systemOptions = ActorSystemOptions.create()
    .withLogger(log)
    .withConfig({ 'actor-ts': { 'coordinated-shutdown': settings } });
  return { system: ActorSystem.create(name, systemOptions), log };
};

/** What `runOneTask` logs when a phase budget abandons a task — the trace a self-await leaves. */
const timeoutWarnings = (log: RecordingLogger): string[] =>
  log.records.filter((record) => record.message.includes('timed out')).map((record) => record.message);

describe('system.terminate() and the pipeline', () => {
  test('the timeout probe sees a real phase timeout, so its silence below means something', async () => {
    // Every "no timeout warning" assertion in this file is only as good as
    // this filter: were the WARN reworded, `timeoutWarnings` would return []
    // for a stalled run too, and those assertions would pass on nothing.
    const { system, log } = withRecordedLog('timeout-probe', {
      phases: { 'service-unbind': { timeout: '5ms' } },
    });
    const shutdown = system.extension(CoordinatedShutdownId);
    shutdown.addTask(Phases.ServiceUnbind, 'never-settles', () => new Promise<void>(() => {}));

    await shutdown.run(ActorSystemTerminateReason.instance);

    expect(timeoutWarnings(log)).toHaveLength(1);
    expect(timeoutWarnings(log)[0]).toContain('never-settles');
  });

  test('a plain terminate() is still the bare teardown — no phase runs', async () => {
    for (const options of [undefined, {}, { runCoordinatedShutdown: false }]) {
      const { system } = withRecordedLog('terminate-bare');
      const shutdown = system.extension(CoordinatedShutdownId);
      const ran: string[] = [];
      shutdown.addTask(Phases.ServiceUnbind, 'unbind', () => {
        ran.push('service-unbind');
      });

      await system.terminate(options);

      expect(system.isTerminated).toBe(true);
      expect(ran).toEqual([]);
      expect(shutdown.isRunning).toBe(false);
    }
  });

  test('runCoordinatedShutdown runs the phases with ActorSystemTerminateReason, then the teardown', async () => {
    const { system } = withRecordedLog('terminate-runs-pipeline');
    const shutdown = system.extension(CoordinatedShutdownId);
    const seen: string[] = [];
    const record =
      (phase: string) =>
      (reason: Reason): void => {
        seen.push(`${phase} ${reason.name} terminated=${system.isTerminated}`);
      };
    shutdown.addTask(Phases.ServiceUnbind, 'unbind', record(Phases.ServiceUnbind));
    shutdown.addTask(Phases.ClusterLeave, 'leave', record(Phases.ClusterLeave));
    shutdown.addTask(Phases.BeforeActorSystemTerminate, 'last-call', record(Phases.BeforeActorSystemTerminate));

    await system.terminate({ runCoordinatedShutdown: true });

    expect(seen).toEqual([
      'service-unbind ActorSystemTerminateReason terminated=false',
      'cluster-leave ActorSystemTerminateReason terminated=false',
      'before-actor-system-terminate ActorSystemTerminateReason terminated=false',
    ]);
    expect(shutdown.isComplete).toBe(true);
    expect(system.isTerminated).toBe(true);
  });

  test("it finishes inside the terminator's budget, with no timeout warning", async () => {
    const { system, log } = withRecordedLog('terminate-no-self-await', {
      phases: { 'actor-system-terminate': { timeout: ABOVE_THE_TEST_TIMEOUT } },
    });
    const startedAt = performance.now();

    await system.terminate({ runCoordinatedShutdown: true });

    expect(system.isTerminated).toBe(true);
    expect(system.extension(CoordinatedShutdownId).isComplete).toBe(true);
    expect(timeoutWarnings(log)).toEqual([]);
    // Orders of magnitude, not a stopwatch: what this rules out is the whole
    // 30 s budget, and bun's own cap has already ruled it out at 5 s.
    expect(performance.now() - startedAt).toBeLessThan(15_000);
  });

  test('it resolves once the pipeline has finished, not merely once the system is down', async () => {
    const { system } = withRecordedLog('terminate-awaits-final-phase');
    let sibling = 'pending';
    system.extension(CoordinatedShutdownId).addTask(Phases.ActorSystemTerminate, 'outlives-the-teardown', async () => {
      await system.whenTerminated();
      // The delay is the fixture: it keeps this sibling of the terminator in
      // flight after the system is already down.
      await sleep(20);
      sibling = 'done';
    });

    await system.terminate({ runCoordinatedShutdown: true });

    expect(sibling).toBe('done');
  });

  test('with terminate-actor-system = false the teardown still follows the run', async () => {
    const { system } = withRecordedLog('terminate-without-terminator', { 'terminate-actor-system': false });
    const shutdown = system.extension(CoordinatedShutdownId);
    const seen: boolean[] = [];
    shutdown.addTask(Phases.ActorSystemTerminate, 'last', () => {
      seen.push(system.isTerminated);
    });

    await system.terminate({ runCoordinatedShutdown: true });

    // The run ended with the system up — there is no terminator in it…
    expect(seen).toEqual([false]);
    expect(shutdown.isComplete).toBe(true);
    // …and `terminate()` was still asked to take the system down.
    expect(system.isTerminated).toBe(true);
  });

  test('a pipeline that halts still ends in the teardown, and says so', async () => {
    const { system, log } = withRecordedLog('terminate-halted', {
      phases: { 'service-stop': { recover: false } },
    });
    const shutdown = system.extension(CoordinatedShutdownId);
    const ran: string[] = [];
    shutdown.addTask(Phases.ServiceStop, 'throws', () => {
      ran.push('service-stop');
      throw new Error('boom');
    });
    shutdown.addTask(Phases.ClusterLeave, 'after-the-halt', () => {
      ran.push('cluster-leave');
    });

    await system.terminate({ runCoordinatedShutdown: true });

    // The halt held — nothing after the failed phase ran…
    expect(ran).toEqual(['service-stop']);
    // …and the call still did what it is named for.
    expect(system.isTerminated).toBe(true);
    expect(log.records.some((record) => record.level === 'error' && record.message.includes('halted'))).toBe(true);
  });

  test('once a bare teardown has started, an opted-in terminate() joins it instead of starting the pipeline', async () => {
    const { system } = withRecordedLog('terminate-joins-teardown');
    const shutdown = system.extension(CoordinatedShutdownId);
    const ran: string[] = [];
    shutdown.addTask(Phases.ServiceUnbind, 'unbind', () => {
      ran.push('service-unbind');
    });

    const bare = system.terminate();
    await system.terminate({ runCoordinatedShutdown: true });
    await bare;

    // A pipeline started over a half-stopped tree would unbind and leave
    // after the actors it exists to protect have already gone.
    expect(ran).toEqual([]);
    expect(shutdown.isRunning).toBe(false);
    expect(system.isTerminated).toBe(true);
  });

  test('with run-by-actor-system-terminate on, a terminate() that does not choose runs the pipeline', async () => {
    const { system, log } = withRecordedLog('terminate-by-config', {
      'run-by-actor-system-terminate': true,
      phases: { 'actor-system-terminate': { timeout: ABOVE_THE_TEST_TIMEOUT } },
    });
    const shutdown = system.extension(CoordinatedShutdownId);
    const seen: string[] = [];
    shutdown.addTask(Phases.ServiceUnbind, 'unbind', (reason) => {
      seen.push(`service-unbind ${reason.name} terminated=${system.isTerminated}`);
    });

    await system.terminate();

    expect(seen).toEqual(['service-unbind ActorSystemTerminateReason terminated=false']);
    expect(shutdown.isComplete).toBe(true);
    expect(system.isTerminated).toBe(true);
    expect(timeoutWarnings(log)).toEqual([]);
  });

  test('an explicit runCoordinatedShutdown: false beats the switch — the bare teardown, no phase runs', async () => {
    const { system } = withRecordedLog('terminate-config-overridden', { 'run-by-actor-system-terminate': true });
    const shutdown = system.extension(CoordinatedShutdownId);
    const ran: string[] = [];
    shutdown.addTask(Phases.ServiceUnbind, 'unbind', () => {
      ran.push('service-unbind');
    });

    await system.terminate({ runCoordinatedShutdown: false });

    expect(system.isTerminated).toBe(true);
    expect(ran).toEqual([]);
    expect(shutdown.isRunning).toBe(false);
  });

  test('with the switch on, a terminate() from a task of the run still starts nothing', async () => {
    // The switch turns a bare `terminate()` into the opted-in form, and the
    // re-entrancy rule holds for that form too: inside a run it returns at once.
    const { system, log } = withRecordedLog('terminate-by-config-in-task', {
      'run-by-actor-system-terminate': true,
      phases: { 'service-unbind': { timeout: ABOVE_THE_TEST_TIMEOUT } },
    });
    const shutdown = system.extension(CoordinatedShutdownId);
    const seen: string[] = [];
    shutdown.addTask(Phases.ServiceUnbind, 'awaits-terminate', async () => {
      await system.terminate();
      seen.push(`returned terminated=${system.isTerminated}`);
    });
    shutdown.addTask(Phases.ClusterLeave, 'later', () => {
      seen.push(`later accepts spawns=${acceptsSpawns(system)}`);
    });

    await system.terminate();

    expect(seen).toEqual(['returned terminated=false', 'later accepts spawns=true']);
    expect(system.isTerminated).toBe(true);
    expect(timeoutWarnings(log)).toEqual([]);
  });

  test('a pipeline the extension refuses to build is reported, and the teardown runs without it', async () => {
    // Nothing built the extension before this call, so its config is read —
    // and refused — inside `terminate()`.  Throwing out of it would leave the
    // system running; tearing down without the pipeline is what was asked.
    const { system, log } = withRecordedLog('terminate-unbuildable', {
      phases: { 'flush-metrics': { timeout: '1s' } },
    });

    await system.terminate({ runCoordinatedShutdown: true });

    expect(system.isTerminated).toBe(true);
    expect(log.records.some((record) => record.level === 'error' && record.message.includes('could not be built'))).toBe(true);
  });
});

class Idle extends Actor<unknown> {
  override onReceive(): void {}
}

/**
 * Whether the system still takes a spawn — refused from the moment a teardown
 * starts, so it answers "did anything start one?" deterministically, where
 * `isTerminated` would only say whether that teardown had finished yet.
 */
const acceptsSpawns = (system: ActorSystem): boolean => {
  try {
    system.spawnAnonymous(Idle);
    return true;
  } catch {
    return false;
  }
};

// The re-entrancy rule: while a run is in flight, `terminate()` starts nothing
// and resolves at once, in either form.  Joining the run instead would make a
// task that awaits `terminate()` wait on the run it belongs to; tearing down
// on the spot — what a plain `terminate()` used to do — stops the actors in
// the middle of the pipeline and runs every later phase on a dead system.
describe('terminate() while a run is in flight', () => {
  test('a plain terminate() does not build the pipeline to ask whether one is running', async () => {
    // A block the extension refuses — a new phase with no `depends-on`.
    // Looking the extension up to ask for its run would build it, throwing
    // that refusal out of a call that has nothing to do with the pipeline.
    const { system } = withRecordedLog('terminate-unbuilt', {
      phases: { 'flush-metrics': { timeout: '1s' } },
    });

    await system.terminate();

    expect(system.isTerminated).toBe(true);
    expect(system.extensions.has(CoordinatedShutdownId)).toBe(false);
    // The fixture really is one the extension refuses, or the test above
    // proves nothing.
    expect(() => system.extension(CoordinatedShutdownId)).toThrow(/depends-on/);
  });

  test('awaited from a task, it starts nothing and returns at once', async () => {
    const { system, log } = withRecordedLog('terminate-in-task-awaited', {
      phases: { 'service-unbind': { timeout: ABOVE_THE_TEST_TIMEOUT } },
    });
    const shutdown = system.extension(CoordinatedShutdownId);
    const seen: string[] = [];
    shutdown.addTask(Phases.ServiceUnbind, 'awaits-terminate', async () => {
      await system.terminate();
      seen.push(`returned terminated=${system.isTerminated}`);
    });
    shutdown.addTask(Phases.ClusterLeave, 'later', () => {
      seen.push(`later terminated=${system.isTerminated}`);
    });

    await shutdown.run(ActorSystemTerminateReason.instance);

    expect(seen).toEqual(['returned terminated=false', 'later terminated=false']);
    expect(system.isTerminated).toBe(true);
    expect(timeoutWarnings(log)).toEqual([]);
  });

  test('fired from a task, it starts nothing either', async () => {
    const { system } = withRecordedLog('terminate-in-task-fired');
    const shutdown = system.extension(CoordinatedShutdownId);
    const seen: string[] = [];
    shutdown.addTask(Phases.ServiceUnbind, 'fires-terminate', () => {
      void system.terminate();
    });
    shutdown.addTask(Phases.ClusterLeave, 'later', () => {
      seen.push(`later accepts spawns=${acceptsSpawns(system)}`);
    });

    await shutdown.run(ActorSystemTerminateReason.instance);

    expect(seen).toEqual(['later accepts spawns=true']);
    expect(system.isTerminated).toBe(true);
  });

  test('an opted-in terminate() from a task neither starts a second run nor waits on this one', async () => {
    const { system, log } = withRecordedLog('terminate-in-task-opted-in', {
      phases: { 'service-unbind': { timeout: ABOVE_THE_TEST_TIMEOUT } },
    });
    const shutdown = system.extension(CoordinatedShutdownId);
    const seen: string[] = [];
    shutdown.addTask(Phases.ServiceUnbind, 'awaits-terminate', async () => {
      await system.terminate({ runCoordinatedShutdown: true });
      seen.push(`returned terminated=${system.isTerminated}`);
    });
    shutdown.addTask(Phases.ClusterLeave, 'later', () => {
      seen.push(`later terminated=${system.isTerminated}`);
    });

    await shutdown.run(ActorSystemTerminateReason.instance);

    expect(seen).toEqual(['returned terminated=false', 'later terminated=false']);
    expect(system.isTerminated).toBe(true);
    expect(timeoutWarnings(log)).toEqual([]);
  });

  test('from outside, it returns without joining the run — whenTerminated() is the wait', async () => {
    const { system } = withRecordedLog('terminate-beside-run', {
      phases: { 'service-unbind': { timeout: ABOVE_THE_TEST_TIMEOUT } },
    });
    const shutdown = system.extension(CoordinatedShutdownId);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    shutdown.addTask(Phases.ServiceUnbind, 'held-open', () => held);
    const run = shutdown.run(ActorSystemTerminateReason.instance);

    await system.terminate();
    expect(system.isTerminated).toBe(false);

    release();
    await system.whenTerminated();
    await run;
    expect(shutdown.isComplete).toBe(true);
  });

  test('beside the terminator it returns before the system is down — it joins the teardown no more than the run', async () => {
    const { system } = withRecordedLog('terminate-beside-terminator');
    const shutdown = system.extension(CoordinatedShutdownId);
    const order: string[] = [];
    void system.whenTerminated().then(() => {
      order.push('system down');
    });
    // Same phase as the terminator, which starts first and has already begun
    // the teardown by the time this asks.
    shutdown.addTask(Phases.ActorSystemTerminate, 'beside-the-terminator', async () => {
      await system.terminate();
      order.push('terminate() returned');
    });

    await shutdown.run(ActorSystemTerminateReason.instance);

    expect(order).toEqual(['terminate() returned', 'system down']);
  });

  test('the built-in terminator is not such a call: the system is down before the next phase', async () => {
    const { system } = withRecordedLog('terminator-inside-its-phase');
    const shutdown = system.extension(CoordinatedShutdownId);
    shutdown.addPhase({
      name: 'after-actor-system-terminate',
      timeoutMs: 1_000,
      dependsOn: [Phases.ActorSystemTerminate],
      recover: true,
    });
    const seen: boolean[] = [];
    shutdown.addTask('after-actor-system-terminate', 'observe', () => {
      seen.push(system.isTerminated);
    });

    await shutdown.run(ActorSystemTerminateReason.instance);

    expect(seen).toEqual([true]);
  });

  test('a run that ends without the terminator is followed by the teardown it was asked for', async () => {
    const { system } = withRecordedLog('terminate-behind-run', { 'terminate-actor-system': false });
    const shutdown = system.extension(CoordinatedShutdownId);
    const seen: boolean[] = [];
    shutdown.addTask(Phases.ServiceUnbind, 'asks-for-terminate', async () => {
      await system.terminate();
    });
    shutdown.addTask(Phases.ActorSystemTerminate, 'last', () => {
      seen.push(system.isTerminated);
    });

    await shutdown.run(ActorSystemTerminateReason.instance);

    expect(seen).toEqual([false]);
    await awaitCondition(() => system.isTerminated, {
      label: 'the terminate() asked for during the run took the system down after it',
    });
  });

  test('so is a run that halts', async () => {
    const { system } = withRecordedLog('terminate-behind-halt', {
      phases: { 'service-stop': { recover: false } },
    });
    const shutdown = system.extension(CoordinatedShutdownId);
    const seen: string[] = [];
    shutdown.addTask(Phases.ServiceUnbind, 'asks-for-terminate', () => {
      void system.terminate();
    });
    shutdown.addTask(Phases.ServiceRequestsDone, 'between', () => {
      seen.push(`accepts spawns=${acceptsSpawns(system)}`);
    });
    shutdown.addTask(Phases.ServiceStop, 'throws', () => {
      throw new Error('boom');
    });

    await expect(shutdown.run(ActorSystemTerminateReason.instance)).rejects.toThrow('boom');

    expect(seen).toEqual(['accepts spawns=true']);
    await awaitCondition(() => system.isTerminated, {
      label: 'the terminate() asked for during the halted run took the system down after it',
    });
  });

  test('once the run has settled, terminate() is the ordinary teardown again', async () => {
    const { system } = withRecordedLog('terminate-after-settled-run', { 'terminate-actor-system': false });
    const shutdown = system.extension(CoordinatedShutdownId);
    await shutdown.run(ActorSystemTerminateReason.instance);
    expect(system.isTerminated).toBe(false);

    await system.terminate();

    expect(system.isTerminated).toBe(true);
  });
});

// The same rule from the pipeline's first phase, which is where it did not
// hold.  `_run` is async, but the first phase's tasks start before its first
// `await` — inside `run()`, before `run()` had stored the promise that marks the
// run in flight — so a task there that called `terminate()` found no run and
// tore the system down in the middle of the pipeline.  Every case above puts
// its task one phase later, behind that first `await`, which is why none of
// them could see it.  The later task asks whether the system still takes a
// spawn rather than whether it is down: a teardown started mid-pipeline has
// not finished by `cluster-leave`, so `isTerminated` would still read false.
describe('terminate() from a task of the first phase', () => {
  test('fired, it starts nothing', async () => {
    const { system } = withRecordedLog('terminate-first-phase-fired');
    const shutdown = system.extension(CoordinatedShutdownId);
    const seen: string[] = [];
    shutdown.addTask(Phases.BeforeServiceUnbind, 'fires-terminate', () => {
      void system.terminate();
    });
    shutdown.addTask(Phases.ClusterLeave, 'later', () => {
      seen.push(`later accepts spawns=${acceptsSpawns(system)}`);
    });

    await shutdown.run(ActorSystemTerminateReason.instance);

    expect(seen).toEqual(['later accepts spawns=true']);
    expect(system.isTerminated).toBe(true);
  });

  test('awaited, it starts nothing and returns at once', async () => {
    const { system, log } = withRecordedLog('terminate-first-phase-awaited', {
      phases: { 'before-service-unbind': { timeout: ABOVE_THE_TEST_TIMEOUT } },
    });
    const shutdown = system.extension(CoordinatedShutdownId);
    const seen: string[] = [];
    shutdown.addTask(Phases.BeforeServiceUnbind, 'awaits-terminate', async () => {
      await system.terminate();
      seen.push(`returned terminated=${system.isTerminated}`);
    });
    shutdown.addTask(Phases.ClusterLeave, 'later', () => {
      seen.push(`later accepts spawns=${acceptsSpawns(system)}`);
    });

    await shutdown.run(ActorSystemTerminateReason.instance);

    expect(seen).toEqual(['returned terminated=false', 'later accepts spawns=true']);
    expect(system.isTerminated).toBe(true);
    expect(timeoutWarnings(log)).toEqual([]);
  });

  test('opted in, it neither starts a second run nor waits on this one', async () => {
    // Without a run in flight to find, the opted-in form asked the extension to
    // run — and `run()`, not having stored its promise yet either, started a
    // second pipeline inside the first, whose first phase called this task again.
    const { system, log } = withRecordedLog('terminate-first-phase-opted-in', {
      phases: { 'before-service-unbind': { timeout: ABOVE_THE_TEST_TIMEOUT } },
    });
    const shutdown = system.extension(CoordinatedShutdownId);
    const seen: string[] = [];
    shutdown.addTask(Phases.BeforeServiceUnbind, 'awaits-terminate', async () => {
      await system.terminate({ runCoordinatedShutdown: true });
      seen.push(`returned terminated=${system.isTerminated}`);
    });
    shutdown.addTask(Phases.ClusterLeave, 'later', () => {
      seen.push(`later accepts spawns=${acceptsSpawns(system)}`);
    });

    await shutdown.run(ActorSystemTerminateReason.instance);

    expect(seen).toEqual(['returned terminated=false', 'later accepts spawns=true']);
    expect(system.isTerminated).toBe(true);
    expect(timeoutWarnings(log)).toEqual([]);
  });

  test('whatever started the run: here an opted-in terminate() did', async () => {
    // Every trigger reaches the pipeline through `run()` — a signal, a direct
    // call, the downing decision, and this one — so the run is in flight from
    // its first task on whichever of them started it.
    const { system } = withRecordedLog('terminate-first-phase-trigger');
    const shutdown = system.extension(CoordinatedShutdownId);
    const seen: string[] = [];
    shutdown.addTask(Phases.BeforeServiceUnbind, 'fires-terminate', () => {
      void system.terminate();
    });
    shutdown.addTask(Phases.ClusterLeave, 'later', () => {
      seen.push(`later accepts spawns=${acceptsSpawns(system)}`);
    });

    await system.terminate({ runCoordinatedShutdown: true });

    expect(seen).toEqual(['later accepts spawns=true']);
    expect(system.isTerminated).toBe(true);
  });
});

/**
 * The SIGTERM handler that `install` added, to be called the way the runtime
 * would call it — a real signal would reach every other listener in the
 * process, the test runner's among them.
 */
const sigtermHandlerAddedBy = (install: () => void): (() => void) => {
  const before = process.listeners('SIGTERM');
  install();
  const added = process.listeners('SIGTERM').filter((listener) => !before.includes(listener));
  expect(added).toHaveLength(1);
  return () => {
    added[0]!('SIGTERM');
  };
};

/** A recorded ERROR saying a pipeline halted — what the signal path reports a halt with. */
const reportsHalt = (log: RecordingLogger): boolean =>
  log.records.some((record) => record.level === 'error' && record.message.includes('halted'));

// A signal starts the pipeline from a handler nobody awaits, so that handler is
// the only place a run that halts can be answered.  It was `void this.run(…)`:
// a failing phase with `recover = false` rejected a promise nobody held — an
// unhandled rejection, which ends a Node process with that stack — and stopped
// the pipeline short of its terminator, so the system stayed up and
// `runUntilTerminated()` waited on `whenTerminated()` for good.  An opted-in
// `terminate()` already tore down after such a halt; a signal now does too.
describe('a run a signal started that halts short of the terminator', () => {
  const halting = { phases: { 'service-stop': { recover: false } } };

  test('still ends in the teardown, says so, and leaves no rejection unhandled', async () => {
    const { system, log } = withRecordedLog('signal-run-halted', halting);
    const shutdown = system.extension(CoordinatedShutdownId);
    shutdown.addTask(Phases.ServiceStop, 'throws', () => {
      throw new Error('boom');
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      sigtermHandlerAddedBy(() => shutdown.installProcessHooks(['SIGTERM']))();
      await awaitCondition(() => system.isTerminated, {
        label: 'the halted run a signal started took the system down',
        timeoutMs: 3_000,
      });
    } finally {
      shutdown.removeProcessHooks();
      process.off('unhandledRejection', onUnhandled);
    }

    expect(unhandled).toEqual([]);
    expect(reportsHalt(log)).toBe(true);
  });

  test("runUntilTerminated() settles with the halt's error instead of waiting for good", async () => {
    const { system } = withRecordedLog('signal-run-halted-main', halting);
    system.extension(CoordinatedShutdownId).addTask(Phases.ServiceStop, 'throws', () => {
      throw new Error('boom');
    });
    let outcome = 'pending';
    const deliver = sigtermHandlerAddedBy(() => {
      void system.runUntilTerminated(['SIGTERM']).then(
        () => {
          outcome = 'resolved';
        },
        (error: unknown) => {
          outcome = `rejected: ${(error as Error).message}`;
        },
      );
    });

    deliver();
    await awaitCondition(() => outcome !== 'pending', {
      label: 'runUntilTerminated() settled after the halted run',
      timeoutMs: 3_000,
    });

    // A `main` that awaits it exits non-zero by itself, the halt being why.
    expect(outcome).toBe('rejected: boom');
    expect(system.isTerminated).toBe(true);
  });

  test('with terminate-actor-system = false the system stays up, and the halt is still reported', async () => {
    // Off, the pipeline never takes the system down — a host process that owns
    // it does not want a signal handler doing so — and a halt short of the
    // phase the terminator would have been in changes nothing about that.
    const { system, log } = withRecordedLog('signal-run-halted-no-terminator', {
      ...halting,
      'terminate-actor-system': false,
    });
    const shutdown = system.extension(CoordinatedShutdownId);
    shutdown.addTask(Phases.ServiceStop, 'throws', () => {
      throw new Error('boom');
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      sigtermHandlerAddedBy(() => shutdown.installProcessHooks(['SIGTERM']))();
      await awaitCondition(() => reportsHalt(log), { label: 'the halt was reported', timeoutMs: 3_000 });
    } finally {
      shutdown.removeProcessHooks();
      process.off('unhandledRejection', onUnhandled);
    }

    expect(unhandled).toEqual([]);
    expect(acceptsSpawns(system)).toBe(true);
    await system.terminate();
  });
});

// With exit-process on, a halted run exits where it halts — inside the run, so
// every trigger gets the same exit — and nothing after `process.exit` runs.  So
// the teardown a halt would otherwise get, the signal path's stand-in and an
// opted-in `terminate()`'s alike, never starts: the exit takes its place.  The
// stand-in for `process.exit` below records what held at the moment it was
// called; that it returns is the only reason those teardowns run here at all.
describe('with exit-process on, a halted run exits in place of the teardown', () => {
  const haltingAndExiting = { phases: { 'service-stop': { recover: false } }, 'exit-process': true };

  /** Replace `process.exit` until `body` is done, writing into `seen` what held when it was called. */
  async function recordingExit(
    system: ActorSystem,
    log: RecordingLogger,
    seen: string[],
    body: () => Promise<void>,
  ): Promise<void> {
    const realExit = process.exit;
    process.exit = ((code?: number): never => {
      seen.push(`exit ${code} accepts spawns=${acceptsSpawns(system)} halt logged=${reportsHalt(log)}`);
      return undefined as never;
    }) as typeof process.exit;
    try {
      await body();
    } finally {
      process.exit = realExit;
    }
  }

  test('a run a signal started exits before the stand-in teardown, with a failure status', async () => {
    const { system, log } = withRecordedLog('signal-run-halted-exits', haltingAndExiting);
    const shutdown = system.extension(CoordinatedShutdownId);
    shutdown.addTask(Phases.ServiceStop, 'throws', () => {
      throw new Error('boom');
    });
    const seen: string[] = [];

    await recordingExit(system, log, seen, async () => {
      try {
        sigtermHandlerAddedBy(() => shutdown.installProcessHooks(['SIGTERM']))();
        await awaitCondition(() => system.isTerminated, {
          label: 'the stand-in teardown ran once the replaced exit returned',
          timeoutMs: 3_000,
        });
      } finally {
        shutdown.removeProcessHooks();
      }
    });

    // No teardown had started when the process was told to exit, and the halt
    // was already on record — the line the process would otherwise end without.
    expect(seen).toEqual(['exit 1 accepts spawns=true halt logged=true']);
  });

  test('an opted-in terminate() exits before its teardown, with a failure status', async () => {
    const { system, log } = withRecordedLog('terminate-halted-exits', haltingAndExiting);
    system.extension(CoordinatedShutdownId).addTask(Phases.ServiceStop, 'throws', () => {
      throw new Error('boom');
    });
    const seen: string[] = [];

    await recordingExit(system, log, seen, () => system.terminate({ runCoordinatedShutdown: true }));

    expect(seen).toEqual(['exit 1 accepts spawns=true halt logged=true']);
    expect(system.isTerminated).toBe(true);
  });
});

// One `setTimeout` holds at most ~24.9 days, and Bun and Node fire a longer
// delay after 1 ms behind a `TimeoutOverflowWarning` instead of refusing it, so
// `default-phase-timeout = 30d` — a value the config accepts — timed every task
// out the moment it started, the terminator included.
describe('a phase budget longer than one host timer holds', () => {
  test('is waited out rather than fired at once', async () => {
    const { system, log } = withRecordedLog('budget-past-the-timer-ceiling', { 'default-phase-timeout': '30d' });
    const shutdown = system.extension(CoordinatedShutdownId);
    const order: string[] = [];
    shutdown.addTask(Phases.ServiceUnbind, 'takes-a-moment', async () => {
      // The delay is the fixture: the task is still running when a budget
      // misarmed at 1 ms gives up on it, and a budget that waits lets it end.
      await sleep(25);
      order.push('task finished');
    });
    shutdown.addTask(Phases.ServiceRequestsDone, 'next-phase', () => {
      order.push('next phase');
    });

    await shutdown.run(ActorSystemTerminateReason.instance);

    expect(order).toEqual(['task finished', 'next phase']);
    expect(timeoutWarnings(log)).toEqual([]);
    expect(system.isTerminated).toBe(true);
  });

  test('a first host timer running out is not the budget running out', async () => {
    // The case above passes against a budget clamped to the ceiling too, which
    // would fire 5 days early: 25 ms is under either.  So the first timer of
    // the chain is run by hand, the way 24.9 days passing would run it — a
    // clamped budget gives up on the task there, a chained one arms the rest.
    const { system, log } = withRecordedLog('budget-first-link', { 'default-phase-timeout': '30d' });
    const shutdown = system.extension(CoordinatedShutdownId);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    shutdown.addTask(Phases.ServiceUnbind, 'held-open', () => held);
    const spy = spyOn(globalThis, 'setTimeout');
    const run = shutdown.run(ActorSystemTerminateReason.instance);
    let firstLink: () => void = () => {};
    try {
      // `service-unbind` starts a microtask after `run()` returns.
      await awaitCondition(() => spy.mock.calls.some((call) => call[1] === MAX_TIMER_DELAY_MS), {
        label: "the task's budget was armed at the ceiling of one host timer",
      });
      // Copied out before the spy is restored, which clears what it recorded.
      firstLink = spy.mock.calls.find((call) => call[1] === MAX_TIMER_DELAY_MS)![0] as () => void;
    } finally {
      spy.mockRestore();
    }

    firstLink();
    release();
    await run;

    expect(timeoutWarnings(log)).toEqual([]);
  });
});

/** How `promise` settled: `resolved`, or `rejected: <message>`. */
async function settled(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
    return 'resolved';
  } catch (error) {
    return `rejected: ${(error as Error).message}`;
  }
}

/** Replace `process.exit` until `body` is done, and hand back every status it was called with. */
async function exitStatusesDuring(body: () => Promise<unknown>): Promise<number[]> {
  const statuses: number[] = [];
  const realExit = process.exit;
  process.exit = ((code?: number): never => {
    statuses.push(code ?? Number.NaN);
    return undefined as never;
  }) as typeof process.exit;
  try {
    await body();
  } finally {
    process.exit = realExit;
  }
  return statuses;
}

// A failure never exits 0 (D-M5 1).  A node that could not join — its join
// gave up, a `Cluster.bootstrap` readiness wait failed, or the bootstrap
// refused to start it — runs with `ClusterJoinUnsuccessfulReason`, and the
// reason is what makes the run one for a failure: the join give-up starts it
// from inside the cluster, where nothing else could say so.
describe('with exit-process on, a run for a node that could not join never exits 0', () => {
  test('a completed run exits 1 where exit-code is 0', async () => {
    const { system } = withRecordedLog('join-unsuccessful-exits-1', { 'exit-process': true });

    const statuses = await exitStatusesDuring(() =>
      system.extension(CoordinatedShutdownId).run(ClusterJoinUnsuccessfulReason.instance),
    );

    expect(statuses).toEqual([1]);
    expect(system.isTerminated).toBe(true);
  });

  test('an exit-code that already says "failed" is kept', async () => {
    const { system } = withRecordedLog('join-unsuccessful-keeps-its-code', { 'exit-process': true, 'exit-code': 17 });

    const statuses = await exitStatusesDuring(() =>
      system.extension(CoordinatedShutdownId).run(ClusterJoinUnsuccessfulReason.instance),
    );

    expect(statuses).toEqual([17]);
  });

  test.each([
    ['ActorSystemTerminateReason', ActorSystemTerminateReason.instance],
    // A node its own downing decision stands down is a clean stop too (#1456):
    // a supervisor that restarts only after a failure leaves it down, which the
    // coordinated-shutdown guide says.
    ['ClusterDowningReason', ClusterDowningReason.instance],
    ['ClusterLeavingReason', ClusterLeavingReason.instance],
    ['ProcessTerminateReason', new ProcessTerminateReason('SIGTERM')],
    ['UnknownReason', UnknownReason.instance],
  ] as const)('a run for a clean stop (%s) still exits with exit-code', async (name, reason) => {
    // The other half of the rule: the reason decides, not exit-process alone.
    const { system } = withRecordedLog(`clean-stop-exits-0-${name}`, { 'exit-process': true });

    const statuses = await exitStatusesDuring(() => system.extension(CoordinatedShutdownId).run(reason));

    expect(statuses).toEqual([0]);
  });

  test('the reason marks a run already in flight as failed, as a failed startup does', async () => {
    const { system } = withRecordedLog('join-unsuccessful-joins-a-run', { 'exit-process': true });
    const shutdown = system.extension(CoordinatedShutdownId);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    shutdown.addTask(Phases.ServiceUnbind, 'held-open', () => held);

    const statuses = await exitStatusesDuring(async () => {
      const first = shutdown.run(UnknownReason.instance);
      expect(shutdown.run(ClusterJoinUnsuccessfulReason.instance)).toBe(first);
      release();
      await first;
    });

    expect(statuses).toEqual([1]);
  });
});

// A run whose reason says this node was told to go — its own downing
// decision, a join that could not complete, a signal — is one nobody answers:
// the trigger fires it and moves on.  So when a phase with `recover = false`
// halts it short of the terminator, the run answers the halt itself, the way
// the signal path always has: an ERROR line, then the teardown the run never
// reached.  Left up, a node its own downing decision removed keeps its
// entities and singletons running beside the side that won (#1456).
describe('a halted run for a node that was told to go still ends in the teardown', () => {
  const halting = { phases: { 'service-stop': { recover: false } } };

  test.each([
    ['its own downing decision', ClusterDowningReason.instance],
    ['a join that could not complete', ClusterJoinUnsuccessfulReason.instance],
  ] as const)('%s: the halt is reported, and the system is torn down', async (_trigger, reason) => {
    const { system, log } = withRecordedLog(`halted-${reason.name}`, halting);
    const shutdown = system.extension(CoordinatedShutdownId);
    shutdown.addTask(Phases.ServiceStop, 'throws', () => {
      throw new Error('boom');
    });

    expect(await settled(shutdown.run(reason))).toBe('rejected: boom');

    await awaitCondition(() => system.isTerminated, {
      label: 'the halted run stood in for the terminator',
      timeoutMs: 3_000,
    });
    expect(reportsHalt(log)).toBe(true);
  });

  test('with terminate-actor-system = false the system stays up, and the halt is still reported', async () => {
    // The rule the signal path keeps: off, the pipeline never takes the system
    // down, and a halt on the way changes nothing about whose system it is.
    const { system, log } = withRecordedLog('halted-downing-no-terminator', {
      ...halting,
      'terminate-actor-system': false,
    });
    const shutdown = system.extension(CoordinatedShutdownId);
    shutdown.addTask(Phases.ServiceStop, 'throws', () => {
      throw new Error('boom');
    });

    expect(await settled(shutdown.run(ClusterDowningReason.instance))).toBe('rejected: boom');

    expect(reportsHalt(log)).toBe(true);
    expect(acceptsSpawns(system)).toBe(true);
    await system.terminate();
  });

  test('a run() of your own, with any other reason, leaves the system as the halt found it', async () => {
    const { system } = withRecordedLog('halted-own-run', halting);
    const shutdown = system.extension(CoordinatedShutdownId);
    shutdown.addTask(Phases.ServiceStop, 'throws', () => {
      throw new Error('boom');
    });

    expect(await settled(shutdown.run(UnknownReason.instance))).toBe('rejected: boom');

    expect(acceptsSpawns(system)).toBe(true);
    expect(system.isTerminated).toBe(false);
    await system.terminate();
  });
});

// The run stays in flight until its exit has happened — or will not happen.
// The exit flushes the dead-letter queue and the log sinks first, and a
// `terminate()` arriving during that flush must find the run in flight and
// start nothing: the exit takes the place of the teardown, so nothing may tear
// down in front of it (#1455).  A logger whose `flush` calls `terminate()`
// puts the call exactly there.
describe('with exit-process on, a run is in flight until it has exited', () => {
  /** Calls `onFlush` from inside its first `flush` — a plain `terminate()` here. */
  class FlushHookLogger extends NoopLogger {
    onFlush: () => void = () => {};

    flush(): Promise<void> {
      const hook = this.onFlush;
      this.onFlush = () => {};
      hook();
      return Promise.resolve();
    }
  }

  function systemWithFlushHook(name: string, settings: ConfigObject): ActorSystem {
    const logger = new FlushHookLogger();
    const systemOptions = ActorSystemOptions.create()
      .withLogger(logger)
      .withConfig({ 'actor-ts': { 'coordinated-shutdown': settings } });
    const system = ActorSystem.create(name, systemOptions);
    logger.onFlush = () => {
      void system.terminate();
    };
    return system;
  }

  /** Replace `process.exit` until `body` is done, writing what held when it was called. */
  async function seenAtExit(system: ActorSystem, body: () => Promise<unknown>): Promise<string[]> {
    const seen: string[] = [];
    const realExit = process.exit;
    process.exit = ((code?: number): never => {
      seen.push(`exit ${code} accepts spawns=${acceptsSpawns(system)}`);
      return undefined as never;
    }) as typeof process.exit;
    try {
      await body();
    } finally {
      process.exit = realExit;
    }
    return seen;
  }

  test("a terminate() during the halted exit's flush starts no teardown in front of the exit", async () => {
    const system = systemWithFlushHook('in-flight-until-halted-exit', {
      phases: { 'service-stop': { recover: false } },
      'exit-process': true,
    });
    system.extension(CoordinatedShutdownId).addTask(Phases.ServiceStop, 'throws', () => {
      throw new Error('boom');
    });

    const seen = await seenAtExit(system, () => settled(system.extension(CoordinatedShutdownId).run()));

    expect(seen).toEqual(['exit 1 accepts spawns=true']);
    // Not dropped either: it follows the run, which only a replaced exit lets end.
    await awaitCondition(() => system.isTerminated, {
      label: 'the teardown that terminate() asked for followed the run',
      timeoutMs: 3_000,
    });
  });

  test("nor during a completed run's, with terminate-actor-system = false", async () => {
    const system = systemWithFlushHook('in-flight-until-completed-exit', {
      'exit-process': true,
      'terminate-actor-system': false,
    });

    const seen = await seenAtExit(system, () => system.extension(CoordinatedShutdownId).run());

    expect(seen).toEqual(['exit 0 accepts spawns=true']);
    await awaitCondition(() => system.isTerminated, {
      label: 'the teardown that terminate() asked for followed the run',
      timeoutMs: 3_000,
    });
  });

  test('a run that halted is no longer in flight: a plain terminate() after it is the whole teardown again', async () => {
    // Without exit-process, the halt is where the run ends, and the rejection
    // is what tells the trigger; a run still "in flight" past it would turn
    // every later terminate() into a call that starts nothing.
    const { system } = withRecordedLog('halted-run-settled', { phases: { 'service-stop': { recover: false } } });
    const shutdown = system.extension(CoordinatedShutdownId);
    shutdown.addTask(Phases.ServiceStop, 'throws', () => {
      throw new Error('boom');
    });

    expect(await settled(shutdown.run(UnknownReason.instance))).toBe('rejected: boom');

    expect(shutdown._runInProgress).toBeNull();
    await system.terminate();
    expect(system.isTerminated).toBe(true);
  });
});

// The pre-exit flush's first step: the dead-letter queue's writes, each step
// bounded by `actor-ts.logger.close-timeout` and never rejecting.  A store
// that never answers must not hold the exit open, which is the hang
// `exit-process` exists to end, and one that fails must not skip the exit or
// put its own error in place of the task's (#1455).
describe('with exit-process on, the dead-letter flush before the exit is bounded', () => {
  /**
   * A halting run with a dead-letter store, a 50 ms flush budget, and the
   * queue's `flush` replaced by `flush` — put back before the case tears the
   * system down, so the teardown's own flush is the queue's again.
   */
  function haltingWithDeadLetterFlush(
    name: string,
    flush: () => Promise<void>,
  ): { system: ActorSystem; restoreFlush: () => void } {
    const systemOptions = ActorSystemOptions.create()
      .withLogger(new NoopLogger())
      .withConfig({
        'actor-ts': {
          logger: { 'close-timeout': '50ms' },
          'dead-letters': { store: 'memory' },
          'coordinated-shutdown': { phases: { 'service-stop': { recover: false } }, 'exit-process': true },
        },
      });
    const system = ActorSystem.create(name, systemOptions);
    system.extension(CoordinatedShutdownId).addTask(Phases.ServiceStop, 'close-the-broker', () => {
      throw new Error('the broker would not close');
    });
    const spy = spyOn(system.deadLetterQueue, 'flush').mockImplementation(flush);
    return {
      system,
      restoreFlush: () => {
        spy.mockRestore();
      },
    };
  }

  /**
   * Run the pipeline with `process.exit` and `console.error` replaced — the
   * budget reports a flush that timed out or failed on the console — until
   * the exit has been called or `timeoutMs` has passed.
   */
  async function exitOf(system: ActorSystem): Promise<{ atExit: string; outcome: Promise<string>; console: string[] }> {
    const consoleLines: string[] = [];
    const consoleError = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      consoleLines.push(args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(' '));
    });
    const realExit = process.exit;
    let atExit = 'not called';
    process.exit = ((code?: number): never => {
      atExit = `exit ${code}`;
      return undefined as never;
    }) as typeof process.exit;
    let outcome: Promise<string> = Promise.resolve('not started');
    try {
      outcome = settled(system.extension(CoordinatedShutdownId).run());
      await awaitCondition(() => atExit !== 'not called', {
        label: 'the halted run called process.exit past the dead-letter flush',
        timeoutMs: 3_000,
      });
    } finally {
      process.exit = realExit;
      consoleError.mockRestore();
    }
    return { atExit, outcome, console: consoleLines };
  }

  test('a dead-letter flush that never settles cannot hold the exit open', async () => {
    const { system, restoreFlush } = haltingWithDeadLetterFlush('dead-letter-flush-hangs', () => new Promise<void>(() => {}));

    const { atExit, console: consoleLines } = await exitOf(system);

    expect(atExit).toBe('exit 1');
    expect(consoleLines.some((line) => line.includes('dead-letter flush timed out'))).toBe(true);
    restoreFlush();
    await system.terminate();
  });

  test("a dead-letter flush that rejects neither skips the exit nor replaces the task's error", async () => {
    const { system, restoreFlush } = haltingWithDeadLetterFlush('dead-letter-flush-fails', () =>
      Promise.reject(new Error('the dead-letter store is gone')),
    );

    const { atExit, outcome, console: consoleLines } = await exitOf(system);

    expect(atExit).toBe('exit 1');
    expect(await outcome).toBe('rejected: the broker would not close');
    expect(consoleLines.some((line) => line.includes('dead-letter flush failed'))).toBe(true);
    restoreFlush();
    await system.terminate();
  });
});
