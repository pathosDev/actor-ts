/**
 * An all-for-one restart leaves a sibling that is already stopping to stop
 * (#923).
 *
 * The strategy hands a `recreate` to every child it has, a terminating one
 * included, and the report was that `onRecreate` then revived it: its
 * `terminate` swallowed, its watchers never told, back `running` with a fresh
 * instance.  On the current tree the `recreate` still arrives, and three
 * separate mechanisms each keep it from reviving anything:
 *
 * - a sibling waiting in `terminating` for its own children parks the restart,
 *   and the parked-restart branch of `onChildTerminated` lets the `terminate`
 *   win once the last child is gone;
 * - a sibling that has finished stopping holds no instance any more (#1171),
 *   so `onRecreate` has nothing to restart;
 * - and a terminated cell does not act on a `recreate` even with an instance.
 *
 * So these cases pin the outcome the issue asked for rather than one of those
 * mechanisms: the sibling's watcher is told it terminated, and its `preStart`
 * ran once.  They drive the two shapes of "stopping": inside its own
 * `postStop`, and waiting for a child of its own that is slow to stop.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Actor } from '../../src/Actor.js';
import type { ActorRef } from '../../src/ActorRef.js';
import { ActorSystem } from '../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../src/ActorSystemOptions.js';
import { NoopLogger } from '../../src/Logger.js';
import { AllForOneStrategy, Directive, type SupervisorStrategy } from '../../src/Supervision.js';
import { Terminated } from '../../src/SystemMessages.js';
import { awaitCondition } from '../util/AwaitCondition.js';

/** What happened, in order. */
const events: string[] = [];

let releaseStop: () => void = () => {};

function holdStop(): Promise<void> {
  events.push('held');
  return new Promise<void>((resolve) => {
    releaseStop = resolve;
  });
}

/** A child that holds its parent in `terminating` until released. */
class SlowGrandchild extends Actor<string> {
  override async postStop(): Promise<void> {
    await holdStop();
  }
  override onReceive(): void {}
}

/** Stops slowly in its own `postStop`. */
class SlowToStop extends Actor<string> {
  override preStart(): void {
    events.push('sibling:start');
  }
  override async postStop(): Promise<void> {
    await holdStop();
  }
  override onReceive(): void {}
}

/** Stops slowly because its own child does. */
class WaitsForItsChild extends Actor<string> {
  override preStart(): void {
    events.push('sibling:start');
    this.context.spawn(SlowGrandchild, 'grandchild');
  }
  override onReceive(): void {}
}

class Failing extends Actor<string> {
  override preStart(): void {
    events.push('failing:start');
  }
  override onReceive(): void {
    throw new Error('boom');
  }
}

type ParentCommand = 'stop-sibling' | 'fail';

function parentOf(sibling: new () => Actor<string>): new () => Actor<ParentCommand> {
  return class Parent extends Actor<ParentCommand> {
    private stopping: ActorRef<string> | null = null;
    private failing: ActorRef<string> | null = null;

    override supervisorStrategy(): SupervisorStrategy {
      return new AllForOneStrategy(() => Directive.Restart, { maxRetries: -1 });
    }

    override preStart(): void {
      this.stopping = this.context.spawn(sibling, 'sibling');
      this.failing = this.context.spawn(Failing, 'failing');
      this.context.watch(this.stopping);
    }

    override onTerminated(_terminated: Terminated): void {
      events.push('sibling:terminated');
    }

    override onReceive(message: ParentCommand): void {
      if (message === 'stop-sibling') {
        this.context.stop(this.stopping!);
        return;
      }
      this.failing!.tell('go');
    }
  };
}

let system: ActorSystem | null = null;

afterEach(async () => {
  releaseStop();
  await system?.terminate();
  system = null;
  events.length = 0;
});

async function failWhileSiblingStops(name: string, sibling: new () => Actor<string>): Promise<void> {
  system = ActorSystem.create(name, ActorSystemOptions.create().withLogger(new NoopLogger()));
  const parent = system.spawn(parentOf(sibling), 'parent');
  await awaitCondition(() => events.includes('sibling:start') && events.includes('failing:start'), {
    timeoutMs: 2_000,
    label: 'both children started',
  });

  parent.tell('stop-sibling');
  await awaitCondition(() => events.includes('held'), {
    timeoutMs: 2_000,
    label: 'the sibling is stopping, and held there',
  });
  parent.tell('fail');
  await awaitCondition(() => events.filter((event) => event === 'failing:start').length === 2, {
    timeoutMs: 2_000,
    label: 'the failing child was restarted',
  });

  releaseStop();
  await awaitCondition(() => events.includes('sibling:terminated'), {
    timeoutMs: 2_000,
    label: "the sibling's watcher was told it terminated",
  });
  expect(events.filter((event) => event === 'sibling:start')).toHaveLength(1);
}

describe('an all-for-one restart and a sibling that is stopping (#923)', () => {
  test('a sibling inside its postStop finishes stopping and is not revived', async () => {
    await failWhileSiblingStops('all-for-one-post-stop', SlowToStop);
  });

  test('a sibling waiting for its own child finishes stopping and is not revived', async () => {
    await failWhileSiblingStops('all-for-one-child-wait', WaitsForItsChild);
  });
});
