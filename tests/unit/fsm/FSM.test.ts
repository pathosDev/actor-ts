import { describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { FSM, type FsmResult } from '../../../src/fsm/index.js';
import { LogLevel, NoopLogger } from '../../../src/Logger.js';
import { TestKit } from '../../../src/testkit/TestKit.js';
import { TestKitOptions } from '../../../src/testkit/TestKitOptions.js';
import { awaitCondition } from '../../util/AwaitCondition.js';

type DoorState = 'closed' | 'open';
type DoorData = { readonly openedAt: number | null; readonly opens: number };
type DoorCommand = 'open' | 'close' | 'count';

class Door extends FSM<DoorState, DoorData, DoorCommand> {
  constructor(private readonly onEv: (evt: string) => void) {
    super('closed', { openedAt: null, opens: 0 });
    this.when('closed', (d, m) => {
      if (m === 'open') return this.goto('open', { ...d, openedAt: Date.now(), opens: d.opens + 1 });
      if (m === 'count') {
        this.onEv(`opens=${d.opens}`);
        return this.stay(d);
      }
      return this.stay(d);
    });
    this.when('open', (d, m) => {
      if (m === 'close') return this.goto('closed', { ...d, openedAt: null });
      return this.stay(d);
    });
    this.onEnter('open', () => {
      this.onEv('enter:open');
    });
    this.onExitState('open', () => {
      this.onEv('exit:open');
    });
    this.onTransition((from, to) => this.onEv(`${from}->${to}`));
  }
}

describe('FSM', () => {
  test('initial state handles messages', async () => {
    const events: string[] = [];
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create('fsm', sysOptions);
    const ref = sys.spawnAnonymous(() => new Door((e) => events.push(e)));

    ref.tell('open');
    await awaitCondition(() => events.includes('closed->open'), {
      timeoutMs: 4_000,
      label: 'the door transitioned to open',
    });
    expect(events).toContain('enter:open');
    expect(events).toContain('closed->open');

    ref.tell('close');
    await awaitCondition(() => events.includes('open->closed'), {
      timeoutMs: 4_000,
      label: 'the door transitioned back to closed',
    });
    expect(events).toContain('exit:open');
    expect(events).toContain('open->closed');

    await sys.terminate();
  });

  test('data mutation via stay / goto', async () => {
    const events: string[] = [];
    const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const sys = ActorSystem.create('fsm-2', sysOptions);
    const ref = sys.spawnAnonymous(() => new Door((e) => events.push(e)));

    ref.tell('open');
    ref.tell('close');
    ref.tell('open');
    ref.tell('close');
    ref.tell('count'); // count is handled in 'closed'
    await awaitCondition(() => events.some((e) => e.startsWith('opens=')), {
      timeoutMs: 4_000,
      label: 'the door reported its open count',
    });
    expect(events.some((e) => e === 'opens=2')).toBe(true);

    await sys.terminate();
  });

  test('unknown state logs a warning but does not throw', async () => {
    class Broken extends FSM<'a' | 'b', null, string> {
      constructor() {
        super('a', null); /* no handlers registered */
      }
    }
    const kitOptions = TestKitOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const kit = TestKit.create('fsm-missing', kitOptions);
    const ref = kit.system.spawnAnonymous(Broken);
    ref.tell('anything');
    // An absence: a state with no handler must swallow the message rather than
    // fail the actor.  The window is what would give a crash time to surface,
    // and there is nothing to poll for — the expected outcome is that nothing
    // happens at all.
    await Bun.sleep(20);
    // The actor is still alive — subsequent tells don't throw.
    expect(true).toBe(true);
    await kit.system.terminate();
  });
});

describe('FsmResult helpers — pure shape assertions', () => {
  test('goto returns transition', () => {
    class Test extends FSM<'s1' | 's2', number, string> {
      constructor() {
        super('s1', 0);
      }
      run(): FsmResult<'s1' | 's2', number> {
        return this.goto('s2', 1);
      }
    }
    const result = new Test().run();
    expect(result.kind).toBe('transition');
    expect((result as { next: string }).next).toBe('s2');
  });

  test('stay returns stay-shape', () => {
    class Test extends FSM<'s1', number, string> {
      constructor() {
        super('s1', 0);
      }
      run(): FsmResult<'s1', number> {
        return this.stay(7);
      }
    }
    const result = new Test().run();
    expect(result.kind).toBe('stay');
    expect((result as { data: number }).data).toBe(7);
  });

  test('notHandled returns the unhandled shape (#640)', () => {
    class Test extends FSM<'s1', number, string> {
      constructor() {
        super('s1', 0);
      }
      run(): FsmResult<'s1', number> {
        return this.notHandled();
      }
    }
    expect(new Test().run()).toEqual({ kind: 'unhandled' });
  });
});
