/**
 * A stopped actor's cell lets go of its object graph (#1171).
 *
 * A `LocalActorRef` holds its cell for as long as the ref lives, and refs to
 * stopped actors are kept routinely — in an ask's closure, a router's routee
 * list, a stored sender.  The cell used to keep its actor instance, the
 * behaviour closures over it, its child map and its parent, so one such ref
 * pinned the actor's user state and every ancestor's cell and instance up the
 * tree.  The fields are read directly: what is under test is what the cell
 * still references, which a garbage-collector probe would only report
 * indirectly and not reliably.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Actor } from '../../../src/Actor.js';
import type { ActorRef } from '../../../src/ActorRef.js';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { LocalActorRef } from '../../../src/internal/LocalActorRef.js';
import { NoopLogger } from '../../../src/Logger.js';
import { gracefulStop } from '../../../src/pattern/GracefulStop.js';
import { awaitCondition } from '../../util/AwaitCondition.js';

/** The cell fields this suite reads. */
type CellInternals = {
  readonly actor: unknown;
  readonly behaviorStack: unknown[];
  readonly _children: Map<string, unknown>;
  readonly _parent: unknown;
  readonly state: string;
};

const cellOf = (ref: ActorRef<unknown>): CellInternals => {
  if (!(ref instanceof LocalActorRef)) throw new Error('expected a local ref');
  return ref.getCell() as unknown as CellInternals;
};

/** Holds a large piece of state, so retaining it would be a real cost. */
class Holder extends Actor<string> {
  readonly payload = new Uint8Array(1024);
  override onReceive(): void {}
}

class Parent extends Actor<'spawn'> {
  child: ActorRef<string> | null = null;
  override onReceive(): void {
    this.child = this.context.spawn(Holder, 'holder');
  }
}

let system: ActorSystem | null = null;

afterEach(async () => {
  await system?.terminate();
  system = null;
});

describe('a terminated cell releases its object graph (#1171)', () => {
  test('a retained ref to a stopped actor no longer reaches its instance, behaviour or parent', async () => {
    system = ActorSystem.create('released', ActorSystemOptions.create().withLogger(new NoopLogger()));
    const holder = system.spawn(Holder, 'holder');
    await awaitCondition(() => cellOf(holder).actor !== null, { timeoutMs: 2_000, label: 'the actor started' });
    expect(cellOf(holder)._parent).not.toBeNull();

    expect(await gracefulStop(holder, 2_000)).toBe(true);

    const cell = cellOf(holder);
    expect(cell.state).toBe('terminated');
    expect(cell.actor).toBeNull();
    expect(cell.behaviorStack).toEqual([]);
    expect(cell._parent).toBeNull();
  });

  test('a stopped parent holds neither its instance nor its children', async () => {
    // The child map is empty because termination waits for every child; the
    // instance is the part #1171 is about.
    system = ActorSystem.create('released-tree', ActorSystemOptions.create().withLogger(new NoopLogger()));
    const parent = system.spawn(Parent, 'parent');
    parent.tell('spawn');
    await awaitCondition(() => cellOf(parent)._children.size === 1, { timeoutMs: 2_000, label: 'the child exists' });

    expect(await gracefulStop(parent, 2_000)).toBe(true);

    expect(cellOf(parent)._children.size).toBe(0);
    expect(cellOf(parent).actor).toBeNull();
  });
});
