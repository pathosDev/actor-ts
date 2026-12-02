import { OptionsBuilder } from '../util/OptionsBuilder.js';
import { OptionsValidator } from '../util/OptionsValidator.js';
import type { DurableStateStore } from './DurableStateStore.js';
import { persistenceIdRejection } from './storage/PersistenceIdValidator.js';

export type DurableStateOptionsType<S> = {
  readonly persistenceId: string;
  /**
   * The backing store.  **Optional since #872** — left unset, the actor uses
   * the store `PersistenceExtension` resolves from
   * `actor-ts.persistence.durable-state.plugin`, exactly as `PersistentActor`
   * has always resolved its journal.
   *
   * Naming one here is still the right call for a store the application owns
   * (a shared handle, a spy in a test, one of several stores in one process);
   * it simply stopped being the *only* way to have one, which is what kept
   * durable state out of the plug-in selection story.
   */
  readonly store?: DurableStateStore;
  /** Factory invoked when no record exists yet. */
  readonly emptyState: () => S;
};

/**
 * Fluent builder for {@link DurableStateOptionsType}.  A concrete
 * `DurableStateActor` subclass takes a `DurableStateOptions<S>` and hands
 * it to `super(...)`:
 *
 *     class KVActor extends DurableStateActor<Command, KV> {
 *       constructor(store: DurableStateStore) {
 *         super(DurableStateOptions.create<KV>()
 *           .withPersistenceId('kv-1')
 *           .withStore(store)
 *           .withEmptyState(() => ({ map: {} })));
 *       }
 *     }
 */
export class DurableStateOptionsBuilder<S> extends OptionsBuilder<DurableStateOptionsType<S>> {
  /** Start a fresh builder.  Equivalent to `new DurableStateOptionsBuilder<S>()`. */
  static create<S>(): DurableStateOptionsBuilder<S> {
    return new DurableStateOptionsBuilder<S>();
  }

  /** Stable identity of the state record. */
  withPersistenceId(persistenceId: string): this {
    return this.set('persistenceId', persistenceId);
  }

  /** The backing store the state is persisted to / loaded from. */
  withStore(store: DurableStateStore): this {
    return this.set('store', store);
  }

  /** Factory invoked when no record exists yet. */
  withEmptyState(emptyState: () => S): this {
    return this.set('emptyState', emptyState);
  }
}

/**
 * Rejects a `persistenceId` that cannot be a storage key (#133).
 *
 * The rules themselves live in `PersistenceIdValidator` — shared with
 * `PersistentActor`, `ReplicatedEventSourcedActor` and the journals, so
 * the three actor flavours cannot drift on what an id may look like.  Only
 * the *error type* differs: here the id arrives as an option, so a
 * violation is an `OptionsError` reported against the `persistenceId`
 * field, consistent with every other `XOptionsValidator`.
 *
 * An unset `persistenceId` is refused too (#1069).  Elsewhere a check
 * passes on `undefined` and leaves required-ness to the consumer, but a
 * `DurableStateActor` has no other place that asks: every actor built
 * without an id wrote under the same key, `undefined`, and the second one
 * failed with a concurrency conflict instead of the first with a missing
 * option.  There is no separate `nonEmptyString` call: the shared rule
 * already rejects `''` with the same wording, and stating it twice invites
 * the two to drift.
 */
export class DurableStateOptionsValidator<S> extends OptionsValidator<DurableStateOptionsType<S>> {
  constructor() {
    super('DurableStateOptions');
  }

  protected rules(s: Partial<DurableStateOptionsType<S>>): void {
    if (s.persistenceId === undefined) this.fail('persistenceId', 'is required (call withPersistenceId())');
    const reason = persistenceIdRejection(s.persistenceId);
    if (reason !== null) this.fail('persistenceId', reason, s.persistenceId);
  }
}

/**
 * Accepted input for a `DurableStateActor` subclass constructor: the fluent
 * {@link DurableStateOptionsBuilder} OR a plain {@link DurableStateOptionsType} object.
 */
export type DurableStateOptions<S> = DurableStateOptionsBuilder<S> | Partial<DurableStateOptionsType<S>>;
/** Value alias so `DurableStateOptions.create()` / `new DurableStateOptions()` resolve to the builder. */
export const DurableStateOptions = DurableStateOptionsBuilder;
