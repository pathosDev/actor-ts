/**
 * #1241: `Behaviors.supervise(child).onFailure(strategy)` builds a new node on
 * every call, and the typed actor keyed a supervision scope on node identity.
 * A behavior that returns a fresh wrapper per state therefore got a full
 * restart allowance per message — a work/crash alternation never escalated —
 * and pushed a scope per message onto a stack nothing pops.  A rebuilt wrapper
 * that carries the strategy object of a scope already on the stack is now that
 * scope, keeping its tally.  The decision is recorded on the issue.
 */
import { describe, expect, test } from 'bun:test';
import { ActorOptions } from '../../../src/ActorOptions.js';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { LocalActorRef } from '../../../src/internal/LocalActorRef.js';
import { LogLevel, NoopLogger } from '../../../src/Logger.js';
import { Directive, OneForOneStrategy } from '../../../src/Supervision.js';
import { Behaviors, typedActor, type Behavior } from '../../../src/typed/index.js';
import { awaitCondition } from '../../util/AwaitCondition.js';

const newSystem = (name: string): ActorSystem => {
  const systemOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  return ActorSystem.create(name, systemOptions);
};

/** The cell's own strategy records what escalated to it, and stops the actor. */
const cellRecordsAndStops = (escalated: string[]): ActorOptions<string> =>
  ActorOptions.create<string>().withSupervisorStrategy(
    new OneForOneStrategy((error) => {
      escalated.push(error.message);
      return Directive.Stop;
    }),
  );

/** How many scopes the actor behind `ref` holds — read through the cell's inspection seam. */
function scopeCount(ref: unknown): number {
  if (!(ref instanceof LocalActorRef)) throw new Error('expected a local ref');
  const actor = ref.getCell()._actorForInspection() as unknown as { supervisionScopes: unknown[] };
  return actor.supervisionScopes.length;
}

describe('a rebuilt supervise wrapper with the same strategy object is the same scope (#1241)', () => {
  test('a work/crash alternation escalates once the budget is spent', async () => {
    const system = newSystem('1241-budget');
    const escalated: string[] = [];
    const handled: string[] = [];
    // Defined once, as the docs ask: the rebuilt wrappers share it.
    const strategy = new OneForOneStrategy(() => Directive.Restart, { maxRetries: 2, withinTimeRangeMs: 60_000 });
    const state = (): Behavior<string> =>
      Behaviors.supervise(
        Behaviors.receiveMessage<string>((message) => {
          if (message === 'boom') throw new Error('crash');
          handled.push(message);
          return state();
        }),
      ).onFailure(strategy);

    const ref = system.spawn(typedActor(state()), 'alternating', cellRecordsAndStops(escalated));
    for (const message of ['w1', 'boom', 'w2', 'boom', 'w3', 'boom']) ref.tell(message);

    await awaitCondition(() => escalated.length === 1, {
      timeoutMs: 4_000,
      label: 'the third crash escalated to the cell',
    });
    expect(handled).toEqual(['w1', 'w2', 'w3']);
    await system.terminate();
  });

  test('the scope stack stays flat however many states the behavior moves through', async () => {
    const system = newSystem('1241-flat');
    const handled: string[] = [];
    const strategy = new OneForOneStrategy(() => Directive.Restart, { maxRetries: 3, withinTimeRangeMs: 60_000 });
    const state = (): Behavior<string> =>
      Behaviors.supervise(
        Behaviors.receiveMessage<string>((message) => {
          handled.push(message);
          return state();
        }),
      ).onFailure(strategy);

    const ref = system.spawn(typedActor(state()), 'flat');
    for (let n = 0; n < 50; n++) ref.tell(`m${n}`);
    await awaitCondition(() => handled.length === 50, { timeoutMs: 4_000, label: 'all fifty were handled' });

    expect(scopeCount(ref)).toBe(1);
    await system.terminate();
  });

  test('two wrappers nested in one behavior stay two scopes, even with one strategy object', async () => {
    const system = newSystem('1241-nested-same-strategy');
    const handled: string[] = [];
    const strategy = new OneForOneStrategy(() => Directive.Restart, { maxRetries: 3, withinTimeRangeMs: 60_000 });
    const behavior = Behaviors.supervise(
      Behaviors.supervise(
        Behaviors.receiveMessage<string>((message) => {
          handled.push(message);
          return Behaviors.same;
        }),
      ).onFailure(strategy),
    ).onFailure(strategy);

    const ref = system.spawn(typedActor(behavior), 'nested');
    ref.tell('ping');
    await awaitCondition(() => handled.length === 1, { timeoutMs: 4_000, label: 'the message was handled' });

    expect(scopeCount(ref)).toBe(2);
    await system.terminate();
  });
});
