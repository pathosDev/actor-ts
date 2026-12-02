import { afterEach, describe, expect, test } from 'bun:test';
import {
  Actor,
  ActorInitializationError,
  ActorSystem,
  ActorSystemOptions,
  DeadLetter,
  Directive,
  JsonLogger,
  LogLevel,
  NoopLogger,
  OneForOneStrategy,
  PoisonPill,
  Terminated,
  type ActorRef,
  type Dispatcher,
  type Logger,
  type SupervisorStrategy,
} from '../../../src/index.js';
import type { LogContextData } from '../../../src/LogContext.js';
import { awaitCondition, sleep } from '../../util/AwaitCondition.js';
import { ThrowingLogger } from '../../util/ThrowingLogger.js';
import { TestKit } from '../../../src/testkit/TestKit.js';

/**
 * The failure paths through `ActorCell` that left an actor in a state nothing
 * would ever leave: a constructor that throws (#914), a terminating actor with
 * a message still queued (#915), a crash nobody hears about (#916), and a
 * logger that throws while the failure is being reported (#1749).
 */

const systems: ActorSystem[] = [];
afterEach(async () => {
  for (const system of systems.splice(0)) await system.terminate();
});

function quietSystem(name: string, logger: Logger = new NoopLogger()): ActorSystem {
  const options = ActorSystemOptions.create().withLogger(logger).withLogLevel(logger.level);
  const system = ActorSystem.create(name, options);
  systems.push(system);
  return system;
}

function collectDeadLetters(system: ActorSystem): unknown[] {
  const letters: unknown[] = [];
  system.eventStream.subscribeFunction(DeadLetter, (letter) => {
    letters.push(letter.message);
  });
  return letters;
}

/* ------------------------------------ #914 ----------------------------------- */

describe('an actor whose constructor throws is stopped, not left suspended (#914)', () => {
  class Unbuildable extends Actor<string> {
    constructor() {
      super();
      throw new Error('constructor boom');
    }
    override onReceive(): void {}
  }

  type ParentQuery = { kind: 'children'; replyTo: (count: number) => void } | string;

  /** Spawns the unbuildable child, watches it, and reports `Terminated`. */
  function parentClass(seen: string[], strategy: SupervisorStrategy | null) {
    return class Parent extends Actor<ParentQuery> {
      override supervisorStrategy(): SupervisorStrategy {
        return strategy ?? super.supervisorStrategy();
      }
      override preStart(): void {
        const child = this.context.spawn(Unbuildable, 'unbuildable');
        this.context.watch(child);
        // Queued behind the `create` that is about to fail.
        for (let i = 0; i < 3; i++) child.tell(`queued-${i}`);
      }
      override onReceive(message: ParentQuery): void {
        if (typeof message === 'object') {
          message.replyTo(this.context.child('unbuildable').isSome() ? 1 : 0);
        }
      }
      // A watch's `Terminated` reaches this hook, not `onReceive` (#662).
      override onTerminated(terminated: Terminated): void {
        seen.push(`terminated:${terminated.actor.path.name}`);
      }
    };
  }

  async function childCount(parent: ActorRef<ParentQuery>): Promise<number> {
    return new Promise((resolve) => parent.tell({ kind: 'children', replyTo: resolve }));
  }

  test('under the default strategy: watchers notified, child removed, queue dead-lettered', async () => {
    const system = quietSystem('constructor-failure-default');
    const letters = collectDeadLetters(system);
    const seen: string[] = [];
    const parent = system.spawn(parentClass(seen, null), 'parent');

    await awaitCondition(() => seen.includes('terminated:unbuildable'), {
      label: 'the watcher received Terminated for the child whose constructor threw',
    });
    expect(await childCount(parent)).toBe(0);
    expect(letters).toEqual(['queued-0', 'queued-1', 'queued-2']);
  });

  test('a strategy that answers Restart for an initialization failure still stops the actor', async () => {
    const system = quietSystem('constructor-failure-restart');
    const seen: string[] = [];
    const restartEverything = new OneForOneStrategy((error) => {
      expect(error).toBeInstanceOf(ActorInitializationError);
      return Directive.Restart;
    });
    const parent = system.spawn(parentClass(seen, restartEverything), 'parent');

    await awaitCondition(() => seen.includes('terminated:unbuildable'), {
      label: 'a Restart for an actor that never existed ended in a stop, not a zombie',
    });
    expect(await childCount(parent)).toBe(0);
  });
});

/**
 * The same family as #914: a decider that throws used to leave the failed
 * child suspended for good — `onFailure` threw before any directive went out,
 * so nothing resumed, restarted or stopped it, and the only trace was a
 * dispatcher error.  A throwing decider is a failure of the supervising
 * parent, so it escalates like one.
 */
describe('a supervisor strategy whose decider throws escalates instead of stranding the child', () => {
  test('the parent is supervised in turn, the child is not left suspended, and the error is logged', async () => {
    const logger = new CapturingLogger(LogLevel.Info);
    const system = quietSystem('throwing-decider', logger);
    let kidStarts = 0;
    let kidHandled = 0;
    class Kid extends Actor<string> {
      override preStart(): void {
        kidStarts++;
      }
      override onReceive(message: string): void {
        if (message === 'fail') throw new Error('kid failed');
        kidHandled++;
      }
    }
    const throwingDecider = new OneForOneStrategy(() => {
      throw new RangeError('decider boom');
    });
    class Parent extends Actor<string> {
      override supervisorStrategy(): SupervisorStrategy {
        return throwingDecider;
      }
      override preStart(): void {
        this.context.spawn(Kid, 'kid');
      }
      override onReceive(message: string): void {
        this.context.child('kid').forEach((kid) => kid.tell(message as never));
      }
    }
    const parent = system.spawn(Parent, 'parent');
    await awaitCondition(() => kidStarts === 1, { label: 'the child started' });

    parent.tell('fail');
    // The user guardian restarts the parent, whose restart stops the old
    // child and builds a new one in `preStart`.
    await awaitCondition(() => kidStarts === 2, { label: 'the escalated failure rebuilt the subtree' });
    parent.tell('ping');
    await awaitCondition(() => kidHandled === 1, { label: 'the new child handles messages' });

    // Two lines carry the decider's error: the parent's own, which says it was
    // the strategy that threw and on whose failure, and the guardian's
    // supervision line for the escalated failure of the parent.
    const carriesDeciderError = (record: CapturedLog): boolean =>
      record.level === 'error' && record.args.some((arg) => arg instanceof RangeError && arg.message === 'decider boom');
    expect(
      logger.records.some(
        (record) =>
          carriesDeciderError(record)
          && record.message.includes('supervisor strategy threw')
          && record.message.includes('/user/parent/kid'),
      ),
    ).toBe(true);
    expect(logger.records.some((record) => carriesDeciderError(record) && record.message.includes('/user/parent failed'))).toBe(
      true,
    );
  });
});

/* ------------------------------------ #915 ----------------------------------- */

describe('a terminating actor with a queued message does not spin the dispatcher (#915)', () => {
  test('dispatcher executions during a slow child stop stay O(1)', async () => {
    const system = quietSystem('terminating-no-spin');
    const letters = collectDeadLetters(system);
    let executions = 0;
    const counting: Dispatcher = {
      id: 'counting',
      execute(task) {
        executions++;
        setImmediate(() => {
          void task();
        });
      },
    };

    let childStarted = false;
    let childStopped = false;
    class SlowChild extends Actor<string> {
      override preStart(): void {
        childStarted = true;
      }
      override onReceive(): void {}
      override async postStop(): Promise<void> {
        // The fixture for the whole case: a child that takes this long to stop
        // is what keeps its parent in `terminating` with a message queued.
        await sleep(150);
        childStopped = true;
      }
    }
    let parentStopped = false;
    class Parent extends Actor<unknown> {
      override preStart(): void {
        this.context.spawn(SlowChild, 'slow');
      }
      override onReceive(): void {}
      override postStop(): void {
        parentStopped = true;
      }
    }

    const parent = system.spawn(Parent, 'parent', { dispatcher: counting });
    await awaitCondition(() => childStarted, { label: 'the parent and its slow child started' });
    // Lets the parent's start-up turns settle, so the count below is teardown only.
    await sleep(20);
    const before = executions;

    parent.tell(PoisonPill.instance);
    parent.tell('late');

    await awaitCondition(() => parentStopped, { label: 'the parent finished stopping after its slow child' });
    expect(childStopped).toBe(true);
    // A handful: the PoisonPill turn, the `childTerminated` turn, and the one
    // `late` itself schedules.  The spin measured ~120 000 in 300 ms.
    expect(executions - before).toBeLessThan(20);
    expect(letters).toContain('late');
  });
});

/* ------------------------------------ #916 ----------------------------------- */

type CapturedLog = { readonly level: string; readonly message: string; readonly args: readonly unknown[] };

/** Records level, message *and* arguments — the cause travels as an argument. */
class CapturingLogger implements Logger {
  readonly records: CapturedLog[] = [];
  constructor(
    readonly level: LogLevel = LogLevel.Info,
    private readonly root: CapturingLogger | null = null,
  ) {}
  private get sink(): CapturingLogger {
    return this.root ?? this;
  }
  private record(level: string, at: LogLevel, message: string, args: unknown[]): void {
    if (at >= this.level) this.sink.records.push({ level, message, args });
  }
  debug(message: string, ...args: unknown[]): void {
    this.record('debug', LogLevel.Debug, message, args);
  }
  info(message: string, ...args: unknown[]): void {
    this.record('info', LogLevel.Info, message, args);
  }
  warn(message: string, ...args: unknown[]): void {
    this.record('warn', LogLevel.Warn, message, args);
  }
  error(message: string, ...args: unknown[]): void {
    this.record('error', LogLevel.Error, message, args);
  }
  withSource(_source: string): Logger {
    return new CapturingLogger(this.level, this.sink);
  }
  withFields(_fields: LogContextData): Logger {
    return new CapturingLogger(this.level, this.sink);
  }
}

describe('a failure in onReceive is logged (#916)', () => {
  type WorkMessage = { kind: 'work' };

  class Crashing extends Actor<WorkMessage> {
    override onReceive(): void {
      throw new TypeError('handler boom');
    }
  }

  test('an ERROR line names the actor, the cause, the message type and the directive', async () => {
    const logger = new CapturingLogger(LogLevel.Info);
    const system = quietSystem('failure-logged', logger);
    let starts = 0;
    class Counted extends Crashing {
      override preStart(): void {
        starts++;
      }
    }
    const ref = system.spawn(Counted, 'crasher');
    ref.tell({ kind: 'work' });
    await awaitCondition(() => starts === 2, { label: 'the crashing actor was restarted' });

    const failures = logger.records.filter((record) => record.level === 'error' && record.message.includes('crasher'));
    expect(failures.length).toBe(1);
    const [line] = failures;
    expect(line!.message).toContain('/user/crasher');
    expect(line!.message).toContain('work');
    expect(line!.message).toContain('TypeError: handler boom');
    expect(line!.message).toContain('restart');
    // The cause itself rides along, so the logger can render its stack.
    expect(line!.args.some((arg) => arg instanceof TypeError && arg.message === 'handler boom')).toBe(true);
  });

  test('a Resume is reported at WARN', async () => {
    const logger = new CapturingLogger(LogLevel.Info);
    const system = quietSystem('failure-resume-logged', logger);
    const resume = new OneForOneStrategy(() => Directive.Resume);
    let handled = 0;
    class ResumedCrash extends Actor<WorkMessage> {
      override onReceive(): void {
        handled++;
        throw new TypeError('handler boom');
      }
    }
    const ref = system.spawn(ResumedCrash, 'resumed', { supervisorStrategy: resume });
    ref.tell({ kind: 'work' });
    await awaitCondition(() => logger.records.some((record) => record.message.includes('/user/resumed')), {
      label: 'the resumed failure was logged',
    });
    const lines = logger.records.filter((record) => record.message.includes('/user/resumed'));
    expect(handled).toBe(1);
    expect(lines.map((record) => record.level)).toEqual(['warn']);
    expect(lines[0]!.message).toContain('resume');
  });

  test('a crash loop is throttled per actor, and the next line counts what it held back', async () => {
    const logger = new CapturingLogger(LogLevel.Info);
    // A virtual clock, so "within one interval" is a fact of the test rather
    // than of how fast this machine runs fifty failures.
    const { kit } = TestKit.withManualScheduler('failure-throttled', { logger, logLevel: LogLevel.Info });
    try {
      const resume = new OneForOneStrategy(() => Directive.Resume);
      let handled = 0;
      class Looping extends Actor<WorkMessage> {
        override onReceive(): void {
          handled++;
          throw new TypeError('handler boom');
        }
      }
      const ref = kit.system.spawn(Looping, 'looping', { supervisorStrategy: resume });
      for (let i = 0; i < 50; i++) ref.tell({ kind: 'work' });
      await awaitCondition(() => handled === 50, { label: 'all fifty failures were handled' });

      // One interval later, one more failure: its line is the second of the
      // loop, and it counts the 49 the parent held back — which also proves
      // all of them reached the parent before it, since they queue in order.
      await kit.advance(1_001);
      ref.tell({ kind: 'work' });
      const looping = () => logger.records.filter((record) => record.message.includes('/user/looping'));
      await awaitCondition(() => looping().length === 2, { label: 'the failure after the interval was logged' });
      expect(looping()[0]!.message).not.toContain('not logged');
      expect(looping()[1]!.message).toContain('(49 further failures not logged since the last report)');
    } finally {
      await kit.shutdown();
    }
  });
});

/* ------------------------------------ #1749 ---------------------------------- */

describe('a logger that cannot render the failure never skips its supervision step (#1749)', () => {
  function unrenderable(): Error {
    const error = new Error('x');
    Object.defineProperty(error, 'message', {
      get() {
        throw new Error('message getter boom');
      },
    });
    return error;
  }

  /** Records JsonLogger output so the lifecycle line can be inspected. */
  function jsonSystem(name: string): { system: ActorSystem; lines: string[] } {
    const lines: string[] = [];
    const logger = new JsonLogger(
      LogLevel.Info,
      '',
      {},
      {
        write: (line) => {
          lines.push(line);
        },
      },
    );
    return { system: quietSystem(name, logger), lines };
  }

  test('preStart: the actor is restarted and the next message reaches the new instance', async () => {
    const { system, lines } = jsonSystem('unrenderable-prestart');
    let starts = 0;
    let received = 0;
    class Subject extends Actor<string> {
      override preStart(): void {
        starts++;
        if (starts === 1) throw unrenderable();
      }
      override onReceive(): void {
        received++;
      }
    }
    const subject = system.spawn(Subject, 'subject');
    await awaitCondition(() => starts === 2, { label: 'the failed start was supervised and restarted' });
    subject.tell('hello');
    await awaitCondition(() => received === 1, { label: 'the restarted instance handled the message' });
    expect(lines.some((line) => line.includes('Actor initialization failed'))).toBe(true);
  });

  test('postStop: watchers still receive Terminated', async () => {
    const { system, lines } = jsonSystem('unrenderable-poststop');
    class Subject extends Actor<string> {
      override onReceive(): void {}
      override postStop(): void {
        throw unrenderable();
      }
    }
    const seen: string[] = [];
    class Watcher extends Actor<never> {
      constructor(private readonly target: ActorRef) {
        super();
      }
      override preStart(): void {
        this.context.watch(this.target);
      }
      override onReceive(): void {
        /* nothing is sent to it */
      }
      // A watch's `Terminated` reaches this hook, not `onReceive` (#662).
      override onTerminated(terminated: Terminated): void {
        seen.push(terminated.actor.path.name);
      }
    }
    const subject = system.spawn(Subject, 'subject');
    system.spawn(() => new Watcher(subject), 'watcher');
    await sleep(20); // lets the watch register before the stop; the poll below is the assertion
    system.stop(subject);
    await awaitCondition(() => seen.includes('subject'), { label: 'Terminated reached the watcher' });
    expect(lines.some((line) => line.includes('postStop threw'))).toBe(true);
  });

  test('preRestart: a new instance is created and handles the next message', async () => {
    const { system, lines } = jsonSystem('unrenderable-prerestart');
    let starts = 0;
    let received = 0;
    class Subject extends Actor<string> {
      override preStart(): void {
        starts++;
      }
      override onReceive(message: string): void {
        if (message === 'crash') throw new Error('crash');
        received++;
      }
      override preRestart(): void {
        throw unrenderable();
      }
    }
    const subject = system.spawn(Subject, 'subject');
    subject.tell('crash');
    subject.tell('after');
    await awaitCondition(() => starts === 2 && received === 1, {
      label: 'the restart completed and the new instance handled the next message',
    });
    expect(lines.some((line) => line.includes('preRestart threw'))).toBe(true);
  });

  /**
   * A caller-supplied logger that throws on every call: each lifecycle hook
   * below fails, so each has a report to make, and none of the reports may
   * cost the step after it.
   */
  test('a logger that throws on every call costs no lifecycle step', async () => {
    const system = quietSystem('throwing-logger', new ThrowingLogger());
    let starts = 0;
    let received = 0;
    class Subject extends Actor<string> {
      override preStart(): void {
        starts++;
        if (starts === 1) throw new Error('first start');
      }
      override onReceive(message: string): void {
        if (message === 'crash') throw new Error('handler');
        received++;
      }
      override preRestart(): void {
        throw new Error('preRestart');
      }
      override postStop(): void {
        throw new Error('postStop');
      }
    }
    const seen: string[] = [];
    class Watcher extends Actor<never> {
      constructor(private readonly target: ActorRef) {
        super();
      }
      override preStart(): void {
        this.context.watch(this.target);
      }
      override onReceive(): void {
        /* nothing is sent to it */
      }
      // A watch's `Terminated` reaches this hook, not `onReceive` (#662).
      override onTerminated(terminated: Terminated): void {
        seen.push(terminated.actor.path.name);
      }
    }
    const subject = system.spawn(Subject, 'subject');
    await awaitCondition(() => starts === 2, { label: 'the failed start was restarted despite the logger' });

    subject.tell('crash');
    subject.tell('after');
    await awaitCondition(() => starts === 3 && received === 1, {
      label: 'the restart whose preRestart threw completed despite the logger',
    });

    system.spawn(() => new Watcher(subject), 'watcher');
    await sleep(20); // lets the watch register before the stop; the poll below is the assertion
    system.stop(subject);
    await awaitCondition(() => seen.includes('subject'), {
      label: 'Terminated reached the watcher although postStop threw and its report did too',
    });
  });
});

/* ----------------------- failure-path early returns ------------------------- */

/**
 * Two early returns on the failure path whose omission only shows in what is
 * logged afterwards: a restart of an actor whose constructor threw has no
 * instance to restart, and a strategy that threw leaves no strategy or
 * directive to act on.  Running on past either reaches code written for an
 * instance and a directive that do not exist.
 */
describe('the failure path stops where there is nothing left to act on', () => {
  test('a Restart for a constructor that threw ends in the stop alone', async () => {
    const logger = new CapturingLogger(LogLevel.Debug);
    const system = quietSystem('constructor-failure-restart-quiet', logger);
    class Unbuildable extends Actor<string> {
      constructor() {
        super();
        throw new Error('constructor boom');
      }
      override onReceive(): void {}
    }
    const restartEverything = new OneForOneStrategy(() => Directive.Restart);
    const seen: string[] = [];
    let handled = 0;
    class Parent extends Actor<string> {
      override supervisorStrategy(): SupervisorStrategy {
        return restartEverything;
      }
      override preStart(): void {
        this.context.watch(this.context.spawn(Unbuildable, 'unbuildable'));
      }
      override onReceive(): void {
        handled++;
      }
      // A watch's `Terminated` reaches this hook, not `onReceive` (#662).
      override onTerminated(terminated: Terminated): void {
        seen.push(terminated.actor.path.name);
      }
    }
    const parent = system.spawn(Parent, 'parent');
    await awaitCondition(() => seen.includes('unbuildable'), { label: 'the unbuildable child was stopped' });
    // One more turn through the parent, so anything the child's cell did after
    // its stop has been logged by the time the records are read.
    parent.tell('ping');
    await awaitCondition(() => handled === 1, { label: 'the parent handled a message after the stop' });

    expect(linesWith(logger, 'preRestart threw')).toEqual([]);
    const errors = logger.records.filter((record) => record.level === 'error');
    // Exactly the start failure and the supervision line for it: nothing from
    // a restart that had no instance to run on.
    expect(errors.map((record) => record.message)).toEqual([
      'Actor initialization failed',
      expect.stringMatching(/\/user\/parent\/unbuildable failed: ActorInitializationError: .* — restart$/),
    ]);
    expect(errors.some((record) => record.args.some((arg) => arg instanceof TypeError))).toBe(false);
  });

  test('a decider that throws escalates once and reports no directive for the child', async () => {
    const logger = new CapturingLogger(LogLevel.Info);
    const system = quietSystem('throwing-decider-once', logger);
    let kidStarts = 0;
    class Kid extends Actor<string> {
      override preStart(): void {
        kidStarts++;
      }
      override onReceive(): void {
        throw new Error('kid failed');
      }
    }
    const throwingDecider = new OneForOneStrategy(() => {
      throw new RangeError('decider boom');
    });
    class Parent extends Actor<string> {
      override supervisorStrategy(): SupervisorStrategy {
        return throwingDecider;
      }
      override preStart(): void {
        this.context.spawn(Kid, 'kid');
      }
      override onReceive(message: string): void {
        this.context.child('kid').forEach((kid) => kid.tell(message));
      }
    }
    const parent = system.spawn(Parent, 'parent');
    await awaitCondition(() => kidStarts === 1, { label: 'the child started' });
    parent.tell('fail');
    await awaitCondition(() => kidStarts === 2, { label: 'the escalated failure rebuilt the subtree' });

    expect(linesWith(logger, 'supervisor strategy threw')).toHaveLength(1);
    // The parent decided nothing for the kid, so no supervision line for the
    // kid may name a directive — least of all `undefined`.
    expect(linesWith(logger, '/user/parent/kid failed')).toEqual([]);
    expect(linesWith(logger, 'undefined')).toEqual([]);
  });

  test('a supervisorStrategy() that throws escalates once and nothing throws after it', async () => {
    const logger = new CapturingLogger(LogLevel.Info);
    const system = quietSystem('throwing-strategy-getter', logger);
    let kidStarts = 0;
    let parentStarts = 0;
    class Kid extends Actor<string> {
      override preStart(): void {
        kidStarts++;
      }
      override onReceive(): void {
        throw new Error('kid failed');
      }
    }
    class Parent extends Actor<string> {
      override supervisorStrategy(): SupervisorStrategy {
        throw new RangeError('strategy boom');
      }
      override preStart(): void {
        parentStarts++;
        this.context.spawn(Kid, 'kid');
      }
      override onReceive(message: string): void {
        this.context.child('kid').forEach((kid) => kid.tell(message));
      }
    }
    const parent = system.spawn(Parent, 'parent');
    await awaitCondition(() => kidStarts === 1, { label: 'the child started' });
    parent.tell('fail');
    await awaitCondition(() => parentStarts === 2 && kidStarts === 2, {
      label: 'the escalated failure restarted the parent and rebuilt the subtree',
    });

    expect(linesWith(logger, 'supervisor strategy threw')).toHaveLength(1);
    expect(linesWith(logger, '/user/parent/kid failed')).toEqual([]);
    const typeErrors = logger.records.filter((record) => record.args.some((arg) => arg instanceof TypeError));
    expect(typeErrors).toEqual([]);
  });
});

/* ------------------------- #916: the budget verdict -------------------------- */

describe('the #916 failure line says whether the restart budget was spent', () => {
  test('a granted restart is not reported as refused; the refused one is, with one threshold warning', async () => {
    const logger = new CapturingLogger(LogLevel.Info);
    const { kit } = TestKit.withManualScheduler('failure-budget-verdict', { logger, logLevel: LogLevel.Info });
    try {
      let starts = 0;
      class Crasher extends Actor<string> {
        override preStart(): void {
          starts++;
        }
        override onReceive(): void {
          throw new TypeError('handler boom');
        }
      }
      const once = new OneForOneStrategy(() => Directive.Restart, { maxRetries: 1, withinTimeRangeMs: 60_000 });
      const ref = kit.system.spawn(Crasher, 'crasher', { supervisorStrategy: once });
      const lines = () => logger.records.filter((record) => record.message.includes('/user/crasher failed'));
      const thresholds = () => logger.records.filter((record) => record.message.includes('Restart threshold exceeded'));

      ref.tell('first');
      await awaitCondition(() => starts === 2, { label: 'the first failure was restarted' });
      expect(lines()).toHaveLength(1);
      expect(lines()[0]!.message).toEndWith('— restart');
      expect(thresholds()).toEqual([]);

      // Past the per-child log throttle, so the second failure gets its own line.
      await kit.advance(1_001);
      ref.tell('second');
      await awaitCondition(() => lines().length === 2, { label: 'the refused restart was logged' });
      expect(lines()[1]!.message).toEndWith('— restart refused, restart budget spent — stop');
      expect(thresholds()).toHaveLength(1);
      expect(thresholds()[0]!.level).toBe('warn');
    } finally {
      await kit.shutdown();
    }
  });

  test('a Resume line is not reported as a spent budget', async () => {
    const logger = new CapturingLogger(LogLevel.Info);
    const system = quietSystem('failure-resume-verdict', logger);
    const resume = new OneForOneStrategy(() => Directive.Resume);
    let handled = 0;
    class ResumedCrash extends Actor<string> {
      override onReceive(): void {
        handled++;
        throw new TypeError('handler boom');
      }
    }
    const ref = system.spawn(ResumedCrash, 'resumed', { supervisorStrategy: resume });
    ref.tell('work');
    await awaitCondition(() => handled === 1 && linesWith(logger, '/user/resumed').length === 1, {
      label: 'the resumed failure was logged',
    });
    expect(linesWith(logger, '/user/resumed')[0]!.message).toEndWith('— resume');
    expect(linesWith(logger, 'Restart threshold exceeded')).toEqual([]);
  });
});

function linesWith(logger: CapturingLogger, fragment: string): CapturedLog[] {
  return logger.records.filter((record) => record.message.includes(fragment));
}
