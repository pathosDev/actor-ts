import { describe, expect, test } from 'bun:test';
import { Actor } from '../../src/Actor.js';
import { ActorSelection } from '../../src/ActorSelection.js';
import { ActorSystem } from '../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../src/ActorSystemOptions.js';
import { LogLevel, NoopLogger } from '../../src/Logger.js';
import type { DeadLetter } from '../../src/SystemMessages.js';
import { TestKit } from '../../src/testkit/TestKit.js';
import { TestKitOptions } from '../../src/testkit/TestKitOptions.js';
import { awaitCondition } from '../util/AwaitCondition.js';

const newSys = (n = 'sel'): ActorSystem => {
  const sysOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  return ActorSystem.create(n, sysOptions);
};

describe('ActorSelection — basics', () => {
  test('resolveOne returns a ref for an existing actor', async () => {
    const sys = newSys();
    class Noop extends Actor<unknown> {
      override onReceive(): void {}
    }
    const ref = sys.spawn(Noop, 'foo');

    const sel = sys.actorSelection('/user/foo');
    const resolved = await sel.resolveOne(500);
    expect(resolved.path.toString()).toBe(ref.path.toString());
    await sys.terminate();
  });

  test('resolveOne works with a fully-qualified URI', async () => {
    const sys = newSys('uri-sys');
    class Noop extends Actor<unknown> {
      override onReceive(): void {}
    }
    sys.spawn(Noop, 'foo');

    const sel = sys.actorSelection(`actor-ts://uri-sys/user/foo`);
    const resolved = await sel.resolveOne(500);
    expect(resolved.path.name).toBe('foo');
    await sys.terminate();
  });

  test('resolveOne times out for missing paths', async () => {
    const sys = newSys();
    const sel = sys.actorSelection('/user/never-existed');
    let caught: unknown = null;
    try {
      await sel.resolveOne(50);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain('ActorSelection timed out');
    await sys.terminate();
  });

  test('tell delivers to a resolved actor', async () => {
    const kitOptions = TestKitOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const kit = TestKit.create('tell-sel', kitOptions);
    const probe = kit.createTestProbe();

    class Echo extends Actor<string> {
      override onReceive(m: string): void {
        probe.tell(m);
      }
    }
    kit.system.spawn(Echo, 'echo');

    kit.system.actorSelection('/user/echo').tell('hello');
    expect(await probe.expectMessage('hello', 500)).toBe('hello');
    await kit.system.terminate();
  });

  test('tell drops into dead letters when no match', async () => {
    const kitOptions = TestKitOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const kit = TestKit.create('dl-sel', kitOptions);
    const probe = kit.createTestProbe();
    const { DeadLetter } = await import('../../src/SystemMessages.js');
    kit.system.eventStream.subscribe(probe, DeadLetter);

    kit.system.actorSelection('/user/ghost').tell('boo');
    const dl = (await probe.receiveOne(500)) as DeadLetter;
    expect(dl.message).toBe('boo');
    // The recipient is the address that resolved to nothing, not the
    // dead-letter office.  Asserting only on `.message` passed before #433
    // precisely *because* the recipient was wrong — every letter named
    // `/deadLetters`, so nothing could tell one selection from another.
    expect(dl.recipient.path.toString()).toBe(`actor-ts://${kit.system.name}/user/ghost`);
    await kit.system.terminate();
  });
});

describe('ActorSelection — nested paths', () => {
  test('resolves grandchildren through context.actorSelection', async () => {
    const kitOptions = TestKitOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
    const kit = TestKit.create('nested-sel', kitOptions);
    const probe = kit.createTestProbe();

    class Leaf extends Actor<string> {
      override onReceive(m: string): void {
        probe.tell(m);
      }
    }
    const leafSpawned = { value: false };
    class Parent extends Actor<string> {
      override preStart(): void {
        this.context.spawn(Leaf, 'leaf');
        leafSpawned.value = true;
      }
      override onReceive(): void {}
    }
    kit.system.spawn(Parent, 'parent');

    // The selection resolves against the live tree, so the child has to exist
    // before the tell — otherwise it goes to dead letters and the probe waits
    // out its own timeout instead.
    await awaitCondition(() => leafSpawned.value, {
      timeoutMs: 4_000,
      label: 'the parent spawned its leaf child',
    });
    kit.system.actorSelection('/user/parent/leaf').tell('hi');
    expect(await probe.expectMessage('hi', 500)).toBe('hi');
    await kit.system.terminate();
  });
});

describe('ActorSelection — parseSelectionPath edge cases', () => {
  test('different system name returns null segments (no match)', async () => {
    const sys = newSys('right-sys');
    const sel = sys.actorSelection(`actor-ts://other-sys/user/foo`);
    let caught: unknown = null;
    try {
      await sel.resolveOne(50);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    await sys.terminate();
  });

  test('leading-slash and no-leading-slash parse the same', async () => {
    const sys = newSys();
    class Noop extends Actor<unknown> {
      override onReceive(): void {}
    }
    sys.spawn(Noop, 'x');
    const selectionA = sys.actorSelection('/user/x');
    const selectionB = sys.actorSelection('user/x');
    expect((await selectionA.resolveOne(500)).path.toString()).toBe((await selectionB.resolveOne(500)).path.toString());
    await sys.terminate();
  });
});

describe('ActorSelection — instance type', () => {
  test('returns an ActorSelection', () => {
    const sys = newSys();
    const sel = sys.actorSelection('/user/any');
    expect(sel).toBeInstanceOf(ActorSelection);
    void sys.terminate();
  });
});
