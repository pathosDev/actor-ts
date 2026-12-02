import { describe, expect, test } from 'bun:test';
import { Actor } from '../../src/Actor.js';
import { ActorOptions } from '../../src/ActorOptions.js';
import { ActorSystem } from '../../src/ActorSystem.js';
import type { ActorFactory } from '../../src/Actor.js';
import { ActorSystemOptions } from '../../src/ActorSystemOptions.js';
import { JsonLogger, LogLevel, NoopLogger } from '../../src/Logger.js';
import { Directive } from '../../src/Supervision.js';
import { Behaviors, same } from '../../src/typed/Behaviors.js';
import { awaitCondition, sleep } from '../util/AwaitCondition.js';

function newSystem(name = 'actor-unit'): ActorSystem {
  const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  return ActorSystem.create(name, sysOptions);
}

describe('Actor lifecycle', () => {
  test('preStart runs before the first message', async () => {
    const events: string[] = [];
    class A extends Actor<string> {
      override preStart(): void {
        events.push('preStart');
      }
      override onReceive(m: string): void {
        events.push(`recv:${m}`);
      }
    }
    const sys = newSystem();
    const ref = sys.spawn(A, 'a');
    ref.tell('one');
    await awaitCondition(() => events.includes('recv:one'), {
      timeoutMs: 4_000,
      label: 'the actor handled its first message',
    });
    expect(events).toEqual(['preStart', 'recv:one']);
    await sys.terminate();
  });

  test('postStop runs after the last message when stopped via PoisonPill', async () => {
    const events: string[] = [];
    class A extends Actor<string> {
      override onReceive(m: string): void {
        events.push(`recv:${m}`);
      }
      override postStop(): void {
        events.push('postStop');
      }
    }
    const sys = newSystem();
    const ref = sys.spawn(A, 'a');
    ref.tell('one');
    ref.tell('two');
    ref.stop();
    // `postStop` is the last thing to happen, so waiting on it also covers
    // both message handlers — a strictly stronger condition than a length check.
    await awaitCondition(() => events.includes('postStop'), {
      timeoutMs: 4_000,
      label: 'postStop ran after the mailbox drained',
    });
    expect(events).toEqual(['recv:one', 'recv:two', 'postStop']);
    await sys.terminate();
  });

  test('preRestart runs postStop on the outgoing instance and the supervisor restarts', async () => {
    const events: string[] = [];
    class Parent extends Actor<'fail'> {
      override preStart(): void {
        events.push('parent:preStart');
      }
      override postStop(): void {
        events.push('parent:postStop');
      }
      override preRestart(r: Error): void {
        events.push(`parent:preRestart:${r.message}`);
        super.preRestart(r); // default: call postStop()
      }
      override onReceive(_: 'fail'): void {
        throw new Error('boom');
      }
    }
    const sys = newSystem();
    const ref = sys.spawn(Parent, 'p');
    ref.tell('fail');
    // The restarted instance's `preStart` is the last step of the sequence, so
    // waiting for the second one subsumes preRestart and postStop.
    await awaitCondition(() => events.filter((e) => e === 'parent:preStart').length >= 2, {
      timeoutMs: 4_000,
      label: 'the supervisor restarted the actor',
    });
    expect(events).toContain('parent:preRestart:boom');
    expect(events).toContain('parent:postStop');
    // A new instance must have started after the restart.
    expect(events.filter((e) => e === 'parent:preStart').length).toBeGreaterThanOrEqual(2);
    await sys.terminate();
  });

  test('postRestart default calls preStart on the new instance', async () => {
    const events: string[] = [];
    let instanceId = 0;
    class A extends Actor<'fail'> {
      id = ++instanceId;
      override preStart(): void {
        events.push(`start:${this.id}`);
      }
      override postRestart(reason: Error): void {
        events.push(`postRestart:${this.id}:${reason.message}`);
        super.postRestart(reason); // default: call preStart
      }
      override onReceive(_: 'fail'): void {
        throw new Error('x');
      }
    }
    const sys = newSystem();
    const ref = sys.spawn(A, 'a');
    // The first instance has to have started before the failure arrives, or the
    // restart under test is a start.  `events` is the array the assertion below
    // reads, so wait on it rather than on a duration.
    await awaitCondition(() => events.includes('start:1'), {
      label: 'the first instance ran preStart',
    });
    ref.tell('fail');
    // First instance starts, then fails, then a new instance (id=2) enters postRestart
    // and the default implementation calls preStart again.  `start:` arriving twice
    // is that final step, so it is the condition to wait on.
    await awaitCondition(() => events.filter((e) => e.startsWith('start:')).length >= 2, {
      timeoutMs: 4_000,
      label: 'the replacement instance ran preStart',
    });
    const startCalls = events.filter((e) => e.startsWith('start:'));
    expect(startCalls.length).toBeGreaterThanOrEqual(2);
    expect(events.find((e) => e.startsWith('postRestart:'))).toBeDefined();
    await sys.terminate();
  });

  test('supervisorStrategy() default resolves to defaultStrategy', () => {
    class A extends Actor<string> {
      override onReceive(_: string): void {}
    }
    const actorRef = new A();
    expect(actorRef.supervisorStrategy().decider(new Error())).toBe(Directive.Restart);
  });

  test('self/sender/system/log accessors are bound after attach', async () => {
    let capturedSelf: unknown;
    let capturedSystem: unknown;
    let capturedLog: unknown;
    class A extends Actor<string> {
      override onReceive(_: string): void {
        capturedSelf = this['self' as keyof this];
        capturedSystem = this['system' as keyof this];
        capturedLog = this['log' as keyof this];
      }
    }
    const sys = newSystem();
    const ref = sys.spawn(A, 'a');
    ref.tell('hi');
    // `capturedLog` is the last of the three assignments in the handler.
    await awaitCondition(() => capturedLog !== undefined, {
      timeoutMs: 4_000,
      label: 'the handler captured its bound accessors',
    });
    expect(capturedSelf).toBeDefined();
    expect(capturedSystem).toBe(sys);
    expect(capturedLog).toBeDefined();
    await sys.terminate();
  });

  test('onReceive may return a Promise — the cell awaits before the next message', async () => {
    const events: string[] = [];
    class A extends Actor<number> {
      override async onReceive(n: number): Promise<void> {
        events.push(`start:${n}`);
        // A fixture, not a wait: the handler has to still be running when the
        // next message could be dispatched, or "the cell awaits before the next
        // message" has nothing to observe.  The recorded start/end interleaving
        // is the assertion.
        await sleep(10);
        events.push(`end:${n}`);
      }
    }
    const sys = newSystem();
    const ref = sys.spawn(A, 'a');
    ref.tell(1);
    ref.tell(2);
    ref.tell(3);
    // Three messages × 10 ms of awaited work each: the 100 ms this used to wait
    // left ~70 ms of slack, which a loaded runner eats.  The interleaving is what
    // the assertion checks; the wait only has to reach the last handler's end.
    await awaitCondition(() => events.length === 6, {
      timeoutMs: 4_000,
      label: 'all three async handlers ran to completion',
    });
    expect(events).toEqual(['start:1', 'end:1', 'start:2', 'end:2', 'start:3', 'end:3']);
    await sys.terminate();
  });
});

/**
 * The counterpart to the `askResp-` naming tests in Ask.test.ts — same concern
 * (a framework-generated name that used to be a bare counter), same technique.
 */
describe('anonymous child names', () => {
  const ANONYMOUS = /^\$anonymous-\d+-[0-9a-f]{12}$/;

  class Idle extends Actor<string> {
    override onReceive(_: string): void {}
  }
  const idle = (): ActorFactory<string> => () => new Idle();

  test('every entry point that omits a name produces the same shape', async () => {
    const sys = newSystem();
    // `same<string>()` rather than `Behaviors.same`, which is `Behavior<never>`.
    const behavior = Behaviors.receiveMessage<string>(() => same<string>());

    const names: string[] = [sys.spawnAnonymous(idle()).path.name, sys.spawnTypedAnonymous(behavior).path.name];

    // The two context-level forms, plus the fallback in TypedActorContext.spawn
    // when the optional `name` is omitted — the one nobody thinks to cover.
    class Parent extends Actor<string> {
      override preStart(): void {
        names.push(this.context.spawnAnonymous(idle()).path.name);
        names.push(this.context.spawnTypedAnonymous(behavior).path.name);
      }
      override onReceive(_: string): void {}
    }
    sys.spawn(Parent, 'shapes-parent');

    const viaTypedContext = await new Promise<string>((resolve) => {
      sys.spawnTyped(
        Behaviors.setup<string>((context) => {
          resolve(context.spawn(behavior).path.name);
          return Behaviors.receiveMessage(() => same<string>());
        }),
        'typed-shapes-parent',
      );
    });
    names.push(viaTypedContext);

    // Four of the five are pushed synchronously; the two from `Parent.preStart`
    // land whenever that actor starts.
    await awaitCondition(() => names.length === 5, {
      timeoutMs: 4_000,
      label: 'all five anonymous spawns reported a name',
    });
    expect(names).toHaveLength(5);
    for (const name of names) expect(name).toMatch(ANONYMOUS);
    await sys.terminate();
  });

  test('names do not repeat and do not run in sequence', async () => {
    const sys = newSystem();
    const names: string[] = [];
    class Parent extends Actor<string> {
      override preStart(): void {
        for (let i = 0; i < 200; i++) names.push(this.context.spawnAnonymous(idle()).path.name);
      }
      override onReceive(_: string): void {}
    }
    sys.spawn(Parent, 'volume-parent');
    await awaitCondition(() => names.length === 200, {
      timeoutMs: 4_000,
      label: 'the parent spawned all 200 anonymous children',
    });

    expect(names).toHaveLength(200);
    expect(new Set(names).size).toBe(200);

    // The counter half is consecutive by design; the random half must not be.
    // Deliberately not "no suffix is all digits" — hex digits include 0-9, so a
    // legitimate suffix is all-digits about once in 139 draws, which over 200
    // samples would fail almost every run.
    const suffixes = names.map((name) => parseInt(name.slice(name.lastIndexOf('-') + 1), 16));
    const consecutive = suffixes.every((value, index) => index === 0 || value === suffixes[index - 1]! + 1);
    expect(consecutive).toBe(false);
    await sys.terminate();
  });

  test('two parents produce disjoint names even though both counters start at 1', async () => {
    // The property the random half actually buys: under the old scheme both
    // parents handed out `$1`, `$2`, … and only the full path told them apart.
    const sys = newSystem();
    const byParent = new Map<string, string[]>();
    class Parent extends Actor<string> {
      constructor(private readonly label: string) {
        super();
      }
      override preStart(): void {
        const names: string[] = [];
        for (let i = 0; i < 20; i++) names.push(this.context.spawnAnonymous(idle()).path.name);
        byParent.set(this.label, names);
      }
      override onReceive(_: string): void {}
    }
    sys.spawn(() => new Parent('left'), 'left');
    sys.spawn(() => new Parent('right'), 'right');
    // `byParent.set` is the last statement of each `preStart`, so two entries
    // means both name lists are complete.
    await awaitCondition(() => byParent.size === 2, {
      timeoutMs: 4_000,
      label: 'both parents finished spawning their children',
    });

    const left = byParent.get('left')!;
    const right = byParent.get('right')!;
    expect(left).toHaveLength(20);
    expect(right).toHaveLength(20);
    // Counter halves collide across parents; whole names must not.
    expect(left.map((n) => n.split('-')[1])).toEqual(right.map((n) => n.split('-')[1]));
    expect(left.filter((name) => right.includes(name))).toEqual([]);
    await sys.terminate();
  });

  test('a restart re-spawns an anonymous child without a name collision', async () => {
    // `preRestart`'s default only calls `postStop()` — children are NOT stopped —
    // so `preStart` runs again while the previous incarnation's anonymous child
    // is still in the parent's child map.  The old per-parent counter made that
    // safe by construction; this pins that the new scheme is too.
    const names: string[] = [];
    class Parent extends Actor<string> {
      override preStart(): void {
        names.push(this.context.spawnAnonymous(idle()).path.name);
      }
      override onReceive(m: string): void {
        if (m === 'boom') throw new Error('boom');
      }
    }
    const sys = newSystem();
    const ref = sys.spawn(Parent, 'restarting-parent');
    ref.tell('boom');
    await awaitCondition(() => names.length === 2, {
      timeoutMs: 4_000,
      label: 'the restarted parent spawned a second anonymous child',
    });

    expect(names).toHaveLength(2);
    expect(new Set(names).size).toBe(2);
    for (const name of names) expect(name).toMatch(ANONYMOUS);
    await sys.terminate();
  });
});

/**
 * The other half of the anonymous-naming rule (#900): the framework generates
 * `$`-prefixed names, so callers may not choose them.  Enforced at the spawn
 * call rather than in `ActorPath`, because paths are also rebuilt from
 * cluster-wire strings — see `RemoteActorRefPath.test.ts`.
 */
describe('the reserved `$` name prefix', () => {
  class Idle extends Actor<string> {
    override onReceive(_: string): void {}
  }
  const idle = (): ActorFactory<string> => () => new Idle();
  const RESERVED = /reserved for framework-generated names/;

  test('every named spawn entry point refuses a `$` name', async () => {
    const sys = newSystem();
    const behavior = Behaviors.receiveMessage<string>(() => same<string>());

    expect(() => sys.spawn(idle(), '$mine')).toThrow(RESERVED);
    expect(() => sys.spawnTyped(behavior, '$mine')).toThrow(RESERVED);

    const contextErrors: string[] = [];
    class Parent extends Actor<string> {
      override preStart(): void {
        for (const attempt of [
          (): unknown => this.context.spawn(idle(), '$child'),
          (): unknown => this.context.spawnTyped(behavior, '$child'),
        ]) {
          try {
            attempt();
          } catch (e) {
            contextErrors.push((e as Error).message);
          }
        }
      }
      override onReceive(_: string): void {}
    }
    sys.spawn(Parent, 'reserved-parent');
    await awaitCondition(() => contextErrors.length === 2, {
      timeoutMs: 4_000,
      label: 'both context spawn forms rejected the `$` name',
    });

    expect(contextErrors).toHaveLength(2);
    for (const message of contextErrors) expect(message).toMatch(RESERVED);
    await sys.terminate();
  });

  test('the rejection names the offending name and points at spawnAnonymous', () => {
    const sys = newSystem();
    // The message has to be actionable: which name, under which parent, and
    // what to do instead.
    expect(() => sys.spawn(idle(), '$anonymous-1-0123456789ab')).toThrow(/"\$anonymous-1-0123456789ab"/);
    expect(() => sys.spawn(idle(), '$x')).toThrow(/child of actor-ts:\/\//);
    expect(() => sys.spawn(idle(), '$x')).toThrow(/spawnAnonymous\(\)/);
    void sys.terminate();
  });

  test('only the prefix position is reserved — a `$` elsewhere is fine', async () => {
    const sys = newSystem();
    // The rule is about the framework's namespace, not about the character.
    for (const name of ['order$42', 'a$b', 'trailing$']) {
      expect(() => sys.spawn(idle(), name), `rejected ${name}`).not.toThrow();
    }
    await sys.terminate();
  });

  test('the framework can still name its own actors', async () => {
    // spawnAnonymous generates exactly what the rule reserves, so it must not
    // be caught by it — this is the regression the `nameSource` argument on
    // `_createChild` exists to prevent.
    const sys = newSystem();
    expect(() => sys.spawnAnonymous(idle())).not.toThrow();
    expect(() => sys.spawnTypedAnonymous(Behaviors.receiveMessage<string>(() => same<string>()))).not.toThrow();
    await sys.terminate();
  });
});

/* ------------------------- displayName (#891) ------------------------- */

type LogRecord = {
  readonly level: string;
  readonly msg: string;
  readonly source?: string;
  readonly displayName?: string;
};

/**
 * A system logging into an array.  `JsonLogger` rather than the console
 * one because it keeps `source` and `displayName` as named fields — the
 * rendered text would have to be parsed back apart to assert on them.
 */
function recordingSystem(name: string): { system: ActorSystem; records: () => LogRecord[] } {
  const lines: string[] = [];
  const sysOptions = ActorSystemOptions.create().withLogger(
    new JsonLogger(
      LogLevel.Debug,
      '',
      {},
      {
        write: (line) => {
          lines.push(line);
        },
      },
    ),
  );
  return {
    system: ActorSystem.create(name, sysOptions),
    records: () => lines.map((line) => JSON.parse(line) as LogRecord),
  };
}

const said = (records: LogRecord[], msg: string): LogRecord | undefined => records.find((record) => record.msg === msg);

class Talker extends Actor<string> {
  override onReceive(message: string): void {
    this.log.info(message);
  }
}

describe('Actor.displayName (#891)', () => {
  test('defaults to the path, which the source already is — so nothing is added', async () => {
    const { system, records } = recordingSystem('display-default');
    const ref = system.spawn(Talker, 'plain');
    ref.tell('hello');
    await awaitCondition(() => said(records(), 'hello') !== undefined, {
      timeoutMs: 4_000,
      label: 'the actor logged `hello`',
    });

    const record = said(records(), 'hello')!;
    expect(record.source).toBe(ref.path.toString());
    expect(Object.hasOwn(record, 'displayName')).toBe(false);
    await system.terminate();
  });

  test('an override rides alongside the path, never instead of it', async () => {
    class Named extends Talker {
      override displayName(): string {
        return 'Order(42)';
      }
    }
    const { system, records } = recordingSystem('display-override');
    const ref = system.spawn(Named, 'named');
    ref.tell('hello');
    await awaitCondition(() => said(records(), 'hello') !== undefined, {
      timeoutMs: 4_000,
      label: 'the actor logged `hello`',
    });

    const record = said(records(), 'hello')!;
    expect(record.displayName).toBe('Order(42)');
    expect(record.source).toBe(ref.path.toString());
    await system.terminate();
  });

  test('may be derived from state preStart set up', async () => {
    // The case that rules out resolving once at construction: at that
    // point `id` is still empty.
    class Late extends Actor<string> {
      private id = '';
      override preStart(): void {
        this.id = 'user-7';
        this.log.info('starting');
      }
      override displayName(): string {
        return this.id === '' ? '' : `User(${this.id})`;
      }
      override onReceive(message: string): void {
        this.log.info(message);
      }
    }
    const { system, records } = recordingSystem('display-late');
    system.spawn(Late, 'late').tell('hello');
    await awaitCondition(() => said(records(), 'hello') !== undefined, {
      timeoutMs: 4_000,
      label: 'the actor logged `hello` after preStart',
    });

    // Named already in preStart — the same call that set the state.
    expect(said(records(), 'starting')!.displayName).toBe('User(user-7)');
    expect(said(records(), 'hello')!.displayName).toBe('User(user-7)');
    await system.terminate();
  });

  test('a name equal to the path collapses back to nothing', async () => {
    class Redundant extends Talker {
      override displayName(): string {
        return this.context.path.toString();
      }
    }
    const { system, records } = recordingSystem('display-redundant');
    system.spawn(Redundant, 'redundant').tell('hello');
    await awaitCondition(() => said(records(), 'hello') !== undefined, {
      timeoutMs: 4_000,
      label: 'the actor logged `hello`',
    });

    expect(Object.hasOwn(said(records(), 'hello')!, 'displayName')).toBe(false);
    await system.terminate();
  });

  test('the spawn options outrank the method — the spawn site is the more specific statement', async () => {
    class Named extends Talker {
      override displayName(): string {
        return 'from-method';
      }
    }
    const { system, records } = recordingSystem('display-options-win');
    const namedOptions = ActorOptions.create().withDisplayName('from-options');
    system.spawn(Named, 'both', namedOptions).tell('hello');
    await awaitCondition(() => said(records(), 'hello') !== undefined, {
      timeoutMs: 4_000,
      label: 'the actor logged `hello`',
    });

    expect(said(records(), 'hello')!.displayName).toBe('from-options');
    await system.terminate();
  });

  test('setDisplayName outranks both, from the very next record', async () => {
    class Renamer extends Actor<string> {
      override displayName(): string {
        return 'from-method';
      }
      override onReceive(message: string): void {
        this.log.info(`before:${message}`);
        this.context.setDisplayName('from-runtime');
        this.log.info(`after:${message}`);
      }
    }
    const { system, records } = recordingSystem('display-runtime-wins');
    const renamerOptions = ActorOptions.create().withDisplayName('from-options');
    system.spawn(Renamer, 'renamer', renamerOptions).tell('x');
    // `after:x` is written last, so waiting on it also guarantees `before:x`.
    await awaitCondition(() => said(records(), 'after:x') !== undefined, {
      timeoutMs: 4_000,
      label: 'the handler logged both sides of setDisplayName',
    });

    expect(said(records(), 'before:x')!.displayName).toBe('from-options');
    expect(said(records(), 'after:x')!.displayName).toBe('from-runtime');
    await system.terminate();
  });

  test('a throwing hook falls back to the path and warns exactly once', async () => {
    class Broken extends Talker {
      override displayName(): string {
        throw new Error('boom');
      }
    }
    const { system, records } = recordingSystem('display-throws');
    const ref = system.spawn(Broken, 'broken');
    ref.tell('one');
    ref.tell('two');
    ref.tell('three');
    // The third record is the one the "warns exactly once" assertion counts
    // against; reaching it means all three passed through the resolver.
    await awaitCondition(() => said(records(), 'three') !== undefined, {
      timeoutMs: 4_000,
      label: 'all three messages were logged',
    });

    const all = records();
    expect(Object.hasOwn(said(all, 'three')!, 'displayName')).toBe(false);
    // Once per instance, however many records the actor wrote.
    expect(all.filter((r) => r.msg.startsWith('displayName() threw'))).toHaveLength(1);
    await system.terminate();
  });

  test('a restart asks the fresh instance again', async () => {
    class Generational extends Actor<string> {
      constructor(private readonly generation: number) {
        super();
      }
      override displayName(): string {
        return `worker-${this.generation}`;
      }
      override onReceive(message: string): void {
        if (message === 'boom') throw new Error('boom');
        this.log.info(message);
      }
    }
    let instances = 0;
    const { system, records } = recordingSystem('display-restart');
    const ref = system.spawn(() => new Generational(++instances), 'worker');
    ref.tell('before');
    ref.tell('boom');
    // `after` must reach the *second* instance, so wait for the factory to have
    // been called again rather than for a duration the restart usually fits in.
    await awaitCondition(() => instances === 2, {
      timeoutMs: 4_000,
      label: 'the supervisor built a replacement instance',
    });
    ref.tell('after');
    await awaitCondition(() => said(records(), 'after') !== undefined, {
      timeoutMs: 4_000,
      label: 'the replacement instance logged `after`',
    });

    expect(said(records(), 'before')!.displayName).toBe('worker-1');
    expect(said(records(), 'after')!.displayName).toBe('worker-2');
    await system.terminate();
  });

  test('an actor that never got built still logs its failure against the path', async () => {
    // There is no instance to ask at that point — the resolver has to
    // survive being called anyway.
    const { system, records } = recordingSystem('display-no-instance');
    const ref = system.spawn<string>(() => {
      throw new Error('nope');
    }, 'stillborn');
    await awaitCondition(() => said(records(), 'Actor initialization failed') !== undefined, {
      timeoutMs: 4_000,
      label: 'the failed initialization was logged',
    });

    const failure = said(records(), 'Actor initialization failed')!;
    expect(failure.source).toBe(ref.path.toString());
    expect(Object.hasOwn(failure, 'displayName')).toBe(false);
    await system.terminate();
  });
});
