import { Actor } from '../Actor.js';
import { armChainedTimeout, type Cancellable } from '../Scheduler.js';
import type { Lease } from '../coordination/Lease.js';
import { MAX_TIMER_DELAY_MS } from '../util/Constants.js';
import type { Journal } from './Journal.js';
import { JournalConcurrencyError } from './JournalTypes.js';
import type { JournalEntry, PersistentEvent, Snapshot } from './JournalTypes.js';
import { NonAtomicBatchAppendError } from './PersistenceCapabilities.js';
import { PersistenceExtensionId, type PersistenceExtension } from './PersistenceExtension.js';
import type {
  CompressionConfig,
  EncryptionConfig,
  IntegrityConfig,
  PersistenceOptions,
} from './PersistenceOptions.js';
import type { SnapshotStore } from './SnapshotStore.js';
import {
  foldReplayHistory,
  JournalIntegrityError,
  loadReplaySnapshot,
  readReplayHistory,
  type ReplayHistory,
  type ReplayRequest,
} from './Replay.js';
import { assertValidPersistenceId } from './storage/PersistenceIdValidator.js';
import type { EventAdapter, SnapshotAdapter } from './migration/Adapter.js';
import {
  decodeEvent,
  decodeState,
  encodeEvent,
  encodeState,
} from './migration/Envelope.js';

/**
 * How often to take snapshots — called after every event apply.  Returning
 * true means "snapshot the current state".
 */
export type SnapshotPolicy<State, Event> = (
  seq: number,
  state: State,
  event: Event,
) => boolean;

/**
 * A recovery ran past `actor-ts.persistence.recovery-timeout` (#874).
 *
 * A class rather than a message, for the same reason `SnapshotIntegrityError`
 * and `JournalIntegrityError` are: `onRecoveryFailure` is documented as
 * discriminating on what went wrong, and `reason.name === '…'` breaks on any
 * rewording (#1053).  It says *this backend did not answer*, which is a
 * different operational fact from a journal that answered with a hole.
 *
 * The read it gave up on is not cancelled — nothing in the `Journal` contract
 * can be — so the error is attribution, not resource recovery.  That is
 * enough: a replay writes nothing, so a late answer is dropped and the
 * restart re-reads the true head.
 */
export class RecoveryTimeoutError extends Error {
  constructor(readonly persistenceId: string, readonly timeoutMs: number) {
    super(
      `[persistence] '${persistenceId}' recovery did not complete within ${timeoutMs}ms `
      + '— the journal or snapshot store accepted the request and did not answer '
      + '(actor-ts.persistence.recovery-timeout)',
    );
    this.name = 'RecoveryTimeoutError';
  }
}

/**
 * `deleteHistory(toSeq)` was refused because no snapshot covers `toSeq` (#1180).
 *
 * Deleting those events anyway would leave a history recovery cannot rebuild:
 * the next start fails with a {@link JournalIntegrityError} that names the same
 * rule — but by then the events are gone for good, and the call that removed
 * them may be days out of the logs.  Refusing here turns permanent loss into an
 * error at the call site, with nothing deleted.
 *
 * `coveringSeq` is the newest snapshot's sequence number, or `undefined` when
 * the store holds none for this actor.
 */
export class UncoveredCompactionError extends Error {
  constructor(
    readonly persistenceId: string,
    readonly toSeq: number,
    readonly coveringSeq: number | undefined,
  ) {
    super(
      `[persistence] '${persistenceId}' deleteHistory(${toSeq}) refused: `
      + (coveringSeq === undefined
        ? 'the snapshot store holds no snapshot for it'
        : `the newest snapshot is at sequenceNr=${coveringSeq}`)
      + `, and no snapshot at or above sequenceNr=${toSeq} covers the events it would delete, so the `
      + 'state could not be reconstructed (compact only past a snapshot — saveSnapshot() first)',
    );
    this.name = 'UncoveredCompactionError';
  }
}

/**
 * Settle as `work` does, or reject once `timeoutMs` has passed with a
 * {@link RecoveryTimeoutError} naming `persistenceId` — the
 * `actor-ts.persistence.recovery-timeout` ceiling.
 *
 * Module-level rather than a method because two recoveries share it:
 * `PersistentActor`'s and `ReplicatedEventSourcedActor`'s (#1497), which must
 * fail the same way at the same ceiling.  Internal — no barrel exports it.
 *
 * It gives up; it does not cancel — nothing in the `Journal` contract can be
 * cancelled — so `work` runs on after the rejection and whatever it does with
 * a late answer has to be harmless.  For both callers it is: the raced phase
 * writes to no store, and `onRecoveryComplete` runs only once it has
 * returned, so a late answer completes nothing.
 *
 * The timer is cleared on every path.  An un-cleared 30 s timer per
 * recovered actor would keep the event loop alive well past the point the
 * work finished — the shape that turns a smoke case into a run that never
 * exits.
 *
 * A deadline past the host timer ceiling (~24.9 days) is a chain of host
 * timers, because one `setTimeout` fires such a delay early — after 1 ms on
 * Bun and Node — and the validator admits any finite duration.  A shorter
 * deadline keeps the one timer it always had.
 */
export async function withRecoveryDeadline<T>(
  work: Promise<T>,
  persistenceId: string,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let chain: Cancellable | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    const expire = (): void => reject(new RecoveryTimeoutError(persistenceId, timeoutMs));
    if (timeoutMs > MAX_TIMER_DELAY_MS) chain = armChainedTimeout(expire, timeoutMs);
    else timer = setTimeout(expire, timeoutMs);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    chain?.cancel();
  }
}

/** Convenience: snapshot every N events. */
export function everyNEvents<State, Event>(n: number): SnapshotPolicy<State, Event> {
  if (n <= 0) throw new Error('everyNEvents expects a positive number');
  return (seq) => seq > 0 && seq % n === 0;
}

/**
 * Classic-style event-sourced actor.  Subclasses override `onCommand`
 * (which decides what to persist), `onEvent` (pure state update from the
 * event), and optionally `onRecoveryComplete`.  Commands are automatically
 * stashed while `persist(...)` is pending, so user code can assume the
 * state is caught up by the time its callback fires.
 *
 *   class AccountActor extends PersistentActor<Command, Event, State> {
 *     readonly persistenceId = 'account-42';
 *     initialState(): State { return { balance: 0 }; }
 *     onEvent(state: State, e: Event): State {
 *       if (e.kind === 'deposited') return { balance: state.balance + e.amount };
 *       return state;
 *     }
 *     onCommand(state: State, command: Command): void {
 *       if (command.kind === 'deposit') {
 *         this.persist({ kind: 'deposited', amount: command.amount }, (s) => {
 *           this.sender.forEach(replyTo => replyTo.tell({ ok: s.balance }));
 *         });
 *       }
 *     }
 *   }
 */
export abstract class PersistentActor<Command, Event, State> extends Actor<Command> {
  abstract readonly persistenceId: string;

  /** Default initial state when no snapshot and no events exist. */
  abstract initialState(): State;

  /**
   * Pure state-update function — MUST be deterministic, and is
   * deliberately synchronous where `onCommand` is async.
   *
   * A command decides and therefore does I/O (`persist` writes to the
   * journal); an event is already a fact, and folding a fact into state
   * is arithmetic.  Anything you would want to `await` here — a read, a
   * notification — is precisely what must NOT run again on recovery.
   * Put it in the `persist` callback or `onRecoveryComplete`, neither of
   * which replay.
   *
   * Read `state` from the parameter, never `this.state`: during replay
   * this runs detached inside `replayState`, before `this.state` has
   * been assigned, and the DevTools time-travel panel borrows it as a
   * free fold.  A handler that reads `this.state` works on the persist
   * path and fails only after a restart.
   */
  abstract onEvent(state: State, event: Event): State;

  /** Handle an incoming command — typically calls `persist(event, afterPersist)`. */
  abstract onCommand(state: State, command: Command): void | Promise<void>;

  /** Called once recovery finishes, with the final replayed state. */
  onRecoveryComplete(_state: State): void | Promise<void> {}

  /**
   * Called when recovery itself throws.
   *
   * A notification, not a decision — recovery failure is terminal either
   * way.  The default rethrows, so the failure reaches supervision as an
   * `ActorInitializationError`.  An override that returns normally takes
   * the failure as handled, and the actor is then stopped: `state` was
   * never assigned and `lastSequenceNr` is unknown, so there is no state
   * in which it could answer a command.  Pending commands go to dead
   * letters rather than disappearing.
   */
  onRecoveryFailure(reason: Error): void { throw reason; }

  /** Snapshot policy — return true to snapshot the current state. */
  snapshotPolicy(): SnapshotPolicy<State, Event> { return () => false; }

  /** Optional tags attached to every persisted event (for Persistence Query). */
  tagsFor(_event: Event): ReadonlyArray<string> | undefined { return undefined; }

  /**
   * Optional event adapter for schema evolution.  When defined, every
   * persisted event is wrapped into a `{ _v, _t, _e }` envelope on the
   * write path and unwrapped (with up-casting through the adapter) on
   * the read path.  Recovery is **strict** when an adapter is set: a
   * raw, non-envelope event in the journal will throw `MigrationError`.
   * See `src/persistence/migration/`.
   */
  eventAdapter(): EventAdapter<Event> | undefined { return undefined; }

  /**
   * Optional snapshot adapter — same semantics as `eventAdapter`, but
   * applied to the `state` blob persisted by the snapshot store.  When
   * a snapshot adapter is set and a stored snapshot is not an envelope,
   * recovery throws.
   */
  snapshotAdapter(): SnapshotAdapter<State> | undefined { return undefined; }

  /**
   * Per-actor compression — overrides the plugin default for THIS actor's
   * snapshots.  Returning `undefined` (the default) defers to the plugin's
   * resolver / configured default.
   *
   * **Only the object-storage snapshot store compresses.**  Ten of the
   * eleven snapshot stores accept `PersistenceOptions` and never read it, so
   * setting an algorithm here buys nothing on SQLite, Postgres, MariaDB,
   * MSSQL, libSQL, D1, Cassandra, Mongo, DynamoDB or the in-memory reference
   * store.  Unlike the two hooks below this does not refuse the actor — it
   * is a performance hint, and a hard failure would make a system-wide
   * compression default unusable — so it logs one warning naming the store
   * and the snapshot is written uncompressed (#960).
   */
  compression(): CompressionConfig | undefined { return undefined; }

  /**
   * Per-actor encryption — overrides the plugin default for THIS actor's
   * snapshots.  Used on both the write path (encrypt) and the read path
   * (derive subkey from master to decrypt).
   *
   * **Only the object-storage snapshot store encrypts.**  Setting this on an
   * actor backed by any other shipped snapshot store now **refuses the actor
   * at start** with an `UnsupportedPersistenceOptionError` naming the store,
   * rather than writing the snapshot in the clear and reporting nothing
   * (#960).  `{ mode: 'none' }` is accepted everywhere — it is the way to
   * say "deliberately unencrypted".
   *
   * **Snapshots only — never the events (#1430).**  `encryption()` and
   * `integrity()` on a `PersistentActor` protect its snapshots only: every
   * journal stores events as plaintext JSON, nothing detects an event edited
   * in place, and database-side controls — transparent data encryption, an
   * encrypted volume, access control — are the only protection for events
   * today.  The journal is never asked, because its contract takes no
   * `PersistenceOptions`, so no refusal covers it either: an actor that sets
   * this over the object-storage snapshot store starts cleanly and appends
   * its events in the clear.
   */
  encryption(): EncryptionConfig | undefined { return undefined; }

  /**
   * Per-actor body integrity — overrides the plugin default for THIS
   * actor's snapshots.  Returning `undefined` (the default) defers to the
   * plugin's resolver / configured default.
   *
   * **Only the object-storage snapshot store signs and verifies.**  Same
   * refusal as `encryption()` above: configuring `hmac-sha256` against a
   * snapshot store that does not implement it throws
   * `UnsupportedPersistenceOptionError` at start instead of silently buying
   * no tamper detection (#960).  A store is asked through its
   * `persistenceOptionSupport` declaration, so a third-party store that
   * declares nothing is treated as unknown and is never refused.
   *
   * **Snapshots only — never the events (#1430).**  `encryption()` and
   * `integrity()` on a `PersistentActor` protect its snapshots only: every
   * journal stores events as plaintext JSON, nothing detects an event edited
   * in place, and database-side controls — transparent data encryption, an
   * encrypted volume, access control — are the only protection for events
   * today.  A verified snapshot vouches for nothing after it: recovery folds
   * the journal's events on top of it unchecked, so a row edited in place
   * changes the recovered state without an error.
   */
  integrity(): IntegrityConfig | undefined { return undefined; }

  /* ----------------------------- Internal state ---------------------------- */

  private _state!: State;
  private _seq = 0;
  private _journal!: Journal;
  private _snapshotStore!: SnapshotStore;
  /**
   * The extension the two stores came from, kept so the breakers and the
   * behaviour settings behind them stay reachable after `preStart` (#874).
   * Assigned in `preStart` alongside `_journal`, from the same lookup.
   */
  private _persistence!: PersistenceExtension;
  private _recovering = true;
  /** Set while a persist is in flight — incoming commands get stashed. */
  private _persisting = false;
  private _pendingCallbacks: Array<(state: State) => void | Promise<void>> = [];

  /** Current state — only reliable after recovery. */
  protected get state(): State { return this._state; }

  /** Highest sequence number reflected in `state`. */
  protected get lastSequenceNr(): number { return this._seq; }

  /** True while the actor is still replaying history. */
  protected get recovering(): boolean { return this._recovering; }

  /* ------------------------------- Fencing --------------------------------- */

  private _lease: Lease | null = null;
  /** No lease configured means every instance is its own writer, as before. */
  private _isLeaseHolder = true;
  private _leaseUnsubscribeLost: (() => void) | null = null;

  /**
   * Whether this instance may write.  Always `true` when {@link lease} returns
   * `null`; otherwise it tracks the lease.  Gate side-effecting work on it to
   * avoid the throw from `persist`.
   */
  protected get isLeaseHolder(): boolean { return this._isLeaseHolder; }

  /**
   * Optional fencing (#1166) — return a `Lease` and this entity becomes
   * single-writer: only the holder recovers and persists, and a non-holder
   * refuses to write rather than discovering the conflict at its next append.
   * Default `null`, which is the behaviour every existing actor already has.
   *
   * Why it matters, and why the journal being safe is not enough.  After a
   * partition plus a sharding rebalance — or any orchestration mistake that
   * spawns one entity twice — two instances of a persistence-id both recover
   * and both accept commands.  The conditional write means one of them loses
   * with `JournalConcurrencyError`, so the *journal* stays sound.  The damage
   * is outside it: by the time the loser finds out it has already run
   * `onCommand`, and any non-replayable side effect it performed — charging a
   * card, sending a mail, calling a downstream — is not rolled back.  Until
   * its next `persist` it also serves reads from state it no longer owns.
   *
   * A lease closes that window from the other end: the loser never becomes a
   * writer in the first place, so the side effect never fires twice.
   *
   * Mechanics mirror {@link ReplicatedEventSourcedActor.lease}: `preStart`
   * calls `acquire()` **before recovery**, so an instance that does not own
   * the entity never reads its history either.  Losing the lease flips the
   * actor to non-holder and calls {@link onLeaseLost}; regaining it is
   * restart-driven.
   */
  protected lease(): Lease | null { return null; }

  /**
   * Called when a held lease is lost — a TTL expiry, a fence from another
   * holder, a backend hiccup.  The actor is already a non-holder by the time
   * this runs and every later `persist` will throw.  Default: stop, because a
   * `PersistentActor` that cannot write is not usefully alive; override to
   * keep serving reads instead.
   */
  protected onLeaseLost(_reason: string): void | Promise<void> {
    this.context.stopSelf();
  }

  /* ----------------------------- Lifecycle API ----------------------------- */

  override async preStart(): Promise<void> {
    // Before the journal is even resolved, and deliberately OUTSIDE the
    // recovery guard below: an id that cannot be a storage key is a
    // programming error in this class, not a journal failure, so it must
    // not reach `onRecoveryFailure` — an override that swallows recovery
    // errors would otherwise swallow this one and leave the actor running
    // against a key nobody can address.  It surfaces as an
    // `ActorInitializationError` and supervision decides.
    assertValidPersistenceId(this.persistenceId, 'PersistentActor');
    const ext = this.system.extension(PersistenceExtensionId);
    this._persistence = ext;
    this._journal = ext.journal;
    this._snapshotStore = ext.snapshotStore;
    // The storage-locality latch (#1356) sits here, at actual use — a
    // cluster whose default stores stay unused must never warn about them.
    ext.noteStoreUse('journal', this._journal);
    ext.noteStoreUse('snapshot-store', this._snapshotStore);
    // The capability check (#960), at the same seam and before anything
    // touches storage: an actor that set `encryption()` or `integrity()` on a
    // store that implements neither is refused here rather than having its
    // snapshots written in the clear. It sits ahead of the lease and recovery
    // on purpose — a refusal is a wiring error, and taking a fence or reading
    // a history first would be work done for an actor that must not run.
    ext.assertPersistenceOptionsSupported('snapshot-store', this._snapshotStore, this.persistenceOptions());
    // Fencing, before recovery on purpose (#1166): an instance that does not
    // own this entity must not read its history either, or it spends the
    // window until its first write serving answers from state another writer
    // is already moving on.
    await this.acquireLeaseIfConfigured();
    try {
      // The recovery cap (#874) wraps the replay and nothing else.  The
      // lease above is taken outside it on purpose: a fence is cheap, it is
      // the thing that decides whether this instance may read at all, and
      // holding a recovery permit while waiting on a coordination backend
      // would let a slow lease starve replays that already own theirs.
      await ext.withRecoveryPermit(() => this.recover());
    } catch (e) {
      const reason = e instanceof Error ? e : new Error(String(e));
      // Rethrows by default, and then this is the last line that runs:
      // ActorCell.onCreate turns it into an ActorInitializationError and
      // supervision decides.
      this.onRecoveryFailure(reason);
      // The hook returned, so it owns the failure — but it cannot own the
      // actor.  `_state` was never assigned and `_recovering` is still
      // true, so every command would be stashed, silently, until #1025
      // overflows the 1024-entry stash and throws from inside the handler
      // — a supervision restart 1024 messages away from its cause, whose
      // recovery fails and gets swallowed again.  Stop instead.
      //
      // `stopSelf` enqueues a system message, and the cell drains those
      // ahead of every user message, so nothing reaches `onReceive`
      // without a state and whatever is already queued becomes dead
      // letters.
      this.log.error(
        `[persistence] '${this.persistenceId}' recovery failed and onRecoveryFailure `
        + 'returned without rethrowing — stopping the actor',
        reason,
      );
      this.context.stopSelf();
      return;
    }
    // Post-recovery user code, deliberately OUTSIDE the guard above.  A
    // throw in `onRecoveryComplete` is an ordinary actor failure, not a
    // recovery failure: routing it through `onRecoveryFailure` blamed the
    // journal for a bug in the hook, and — with an override that swallows
    // — stranded an actor whose state had recovered perfectly.
    this._recovering = false;
    try {
      await this.onRecoveryComplete(this._state);
    } finally {
      // Only reachable when a subclass starts recovery without awaiting
      // it — on every normal path the commands are still in the mailbox,
      // never the stash.  Draining in `finally` keeps them across a
      // failing hook instead of letting them die with the instance.
      this.context.unstashAll();
    }
  }

  /**
   * Replay snapshot + journal into `_state` / `_seq`.  Runs no user callbacks.
   *
   * Guards from `actor-ts.persistence` sit around the store calls (#874):
   *
   *   - the **breakers**, each around its own store — the snapshot load
   *     through the snapshot breaker, the journal phase (the `highestSeq`
   *     probes included, since a stalled backend stalls those exactly as
   *     readily) through the journal breaker, the fold behind neither — so the
   *     tenth replay against a dead store fast-fails instead of every
   *     restarting entity waiting out its own deadline, and neither a dead
   *     snapshot store nor a history `onEvent` cannot fold is ever counted
   *     against a journal that is fine (#1496).  What opens them is what they
   *     guard — appends and this replay for the journal's, this load for the
   *     snapshot store's — so a store that refuses deletes or snapshot writes
   *     cannot fail this recovery from another entity's compaction;
   *   - the **recovery deadline**, around the whole of it, so a backend that
   *     accepts the connection and then stalls fails this actor at the stall
   *     rather than leaving it in `preStart` forever.
   *
   * The deadline gives up; it does not cancel — nothing in the `Journal`
   * contract can. That is safe here because a replay writes nothing: `_state`
   * and `_seq` are assigned only after it returns, so a late-arriving read is
   * simply dropped and the restart re-reads the true head.
   */
  private async recover(): Promise<void> {
    this.log.debug(`[persistence] '${this.persistenceId}' recovery starting`);
    const { recoveryTimeoutMs } = this._persistence.behavior;
    const replay = (): Promise<void> => this.replayIntoState();
    await (recoveryTimeoutMs > 0 ? withRecoveryDeadline(replay(), this.persistenceId, recoveryTimeoutMs) : replay());
  }

  private async replayIntoState(): Promise<void> {
    // The fold, the snapshot fast-path and the two integrity checks —
    // snapshot (#100) and journal (#122) — all live in the three phases of
    // `replayState`, which the DevTools time-travel panel (#201) runs whole.
    // One implementation means a debugger reconstructing state cannot
    // quietly disagree with what the actor itself recovers — which is
    // the whole reason to look at it.
    //
    // Recovery takes the strict end of the journal check: no
    // `allowCompactedPrefix`.  A hole between the starting point and the
    // first surviving event means this entity's *current* state is not
    // reconstructible, and folding the tail onto `initialState()` would
    // hand `onCommand` a state that never existed.  A loud
    // `JournalIntegrityError` through `onRecoveryFailure` is the only
    // honest answer; the panel, which asks about the past rather than
    // the present, opts out of that half.
    const request: ReplayRequest<Event, State> = {
      journal: this._journal,
      snapshotStore: this._snapshotStore,
      persistenceId: this.persistenceId,
      initialState: () => this.initialState(),
      fold: (state, event) => this.onEvent(state, event),
      ...(this.eventAdapter() === undefined ? {} : { eventAdapter: this.eventAdapter()! }),
      ...(this.snapshotAdapter() === undefined ? {} : { snapshotAdapter: this.snapshotAdapter()! }),
      ...(this.persistenceOptions() === undefined ? {} : { persistenceOptions: this.persistenceOptions()! }),
      // `snapshot-is-optional` is an availability trade the *system* makes,
      // so it arrives from config rather than from a hook — and `replayState`
      // refuses it anyway for an actor whose `persistenceOptions` carry an
      // integrity or encryption config, which is what keeps a tampered
      // snapshot from being read as an unavailable one.
      snapshotIsOptional: this._persistence.behavior.snapshotIsOptional,
      onSnapshotLoadFailure: (error) => this.onSnapshotUnavailable(error),
      guardSnapshotLoad: (load) => this._persistence.callThroughSnapshotBreaker('load', load),
    };
    // Each phase behind its own guard (#1496).  The snapshot load goes
    // through the snapshot breaker and runs *before* the journal call rather
    // than inside it: inside, a snapshot store that could not answer failed
    // the journal call too and was counted by the journal breaker — so ten
    // entities restarting into a dead snapshot store opened it, and every
    // append on the node was refused against a journal that had not failed
    // once.  The fold runs *after* the journal call and behind no breaker, for
    // the same reason: an `onEvent` or an upcaster that cannot fold one
    // entity's history is a verdict on that entity, not a journal outage.
    const snapshot = await loadReplaySnapshot(request);
    const { history, sequenceNr } = await this._persistence.callThroughJournalBreaker(
      'replay',
      () => this.readJournalHistory(request, snapshot),
    );
    const result = foldReplayHistory(request, history);
    this._state = result.state;
    this._seq = sequenceNr;
    if (result.fromSnapshotSequenceNr !== null) {
      this.log.debug(`[persistence] '${this.persistenceId}' loaded snapshot @seq=${result.fromSnapshotSequenceNr}`);
    }
    this.log.debug(
      `[persistence] '${this.persistenceId}' recovery complete: replayed ${result.eventsApplied} event(s), seq=${this._seq}`,
    );
  }

  /**
   * The journal phase of a recovery — the snapshot's trust check, the read,
   * the history check and the head probe — returning the history to fold and
   * the sequence the actor resumes from.  One function so it is one call
   * through the journal breaker, and nothing in it runs user code.
   */
  private async readJournalHistory(
    request: ReplayRequest<Event, State>,
    snapshot: Snapshot<unknown> | null,
  ): Promise<{ readonly history: ReplayHistory; readonly sequenceNr: number }> {
    // Before the read, so the history checked and folded below is the
    // repaired one (#1168).
    const repaired = await this._journal.prepareRecovery?.(this.persistenceId);
    if (repaired !== undefined) this.log.warn(`[persistence] '${this.persistenceId}' ${repaired}`);
    const history = await readReplayHistory(request, snapshot);
    if (history.sequenceNr !== 0) return { history, sequenceNr: history.sequenceNr };
    // Replay found nothing — either a brand-new actor, or a journal
    // compacted past everything it held.  Only the journal's high-water
    // mark tells those apart, and `replayState` cannot do it for us: it is
    // shared with DevTools time travel, where the sequence must stay at
    // whatever the requested point in history was.
    //
    // Getting it wrong is permanent.  Since #379 a backend remembers what
    // it deleted, so `highestSeq` still reports N after a full compaction
    // while recovery reported 0 — and the next `persist` sends
    // expectedSeq=0 into a journal that has seen N, failing with
    // `JournalConcurrencyError` on every attempt, forever (#628).
    //
    // For a new actor `highestSeq` is 0, so this costs one query only when
    // there was nothing to replay anyway.
    const head = await this._journal.highestSeq(this.persistenceId);
    if (head > 0 && !this._persistence.behavior.allowFullyCompactedRecovery) {
      throw this.fullyCompactedJournalError(head);
    }
    return { history, sequenceNr: head };
  }

  /**
   * A journal that has seen `head` events and kept none of them, with no
   * snapshot covering them (#1052).
   *
   * The same verdict #122 gives a compacted *prefix*: the state those events
   * produced is gone, and folding nothing onto `initialState()` would hand
   * `onCommand` a state that never existed.  Total loss had slipped past that
   * check only because a history with no events has nothing to iterate — which
   * also made the loud path trivially bypassable by deleting one row more.
   *
   * Raised here rather than in `replayState`, beside the #628 high-water
   * probe, because only actor recovery asks about *now*: the DevTools
   * time-travel panel shares `replayState` and must keep answering for a
   * point in history.  `actor-ts.persistence.allow-fully-compacted-recovery`
   * restores the empty restart, with #628's sequence clamp, for a system
   * that compacts without a snapshot on purpose.
   */
  private fullyCompactedJournalError(head: number): JournalIntegrityError {
    return new JournalIntegrityError(
      `[persistence] '${this.persistenceId}' journal was compacted completely: it has seen events up to `
      + `sequenceNr=${head}, holds none of them, and no snapshot covers them, so the state cannot be `
      + 'reconstructed (compact only past a snapshot, or set '
      + 'actor-ts.persistence.allow-fully-compacted-recovery = on to start from the initial state)',
      this.persistenceId,
      head,
    );
  }

  /**
   * `snapshot-is-optional` turned a failed snapshot load into a full replay.
   *
   * `warn`, not `debug`: the recovery succeeded, so nothing else will say
   * that the snapshot store was unreachable, and a fleet silently replaying
   * from sequence 1 is a store outage that only shows up as latency.
   */
  private onSnapshotUnavailable(error: Error): void {
    this.log.warn(
      `[persistence] '${this.persistenceId}': snapshot store could not be read — `
      + 'recovering by full journal replay (actor-ts.persistence.snapshot-is-optional)',
      error,
    );
  }

  override async postStop(): Promise<void> {
    this._leaseUnsubscribeLost?.();
    this._leaseUnsubscribeLost = null;
    // Release rather than wait out the TTL, so the next owner can start now.
    if (this._lease && this._isLeaseHolder) {
      await this._lease.release().catch(() => { /* best-effort */ });
    }
    this._lease = null;
  }

  /** Acquire the optional fencing lease and wire up its loss handler. */
  private async acquireLeaseIfConfigured(): Promise<void> {
    this._lease = this.lease();
    if (!this._lease) return;
    this._isLeaseHolder = await this._lease.acquire();
    if (!this._isLeaseHolder) {
      this.log.warn(
        `[persistence] '${this.persistenceId}': lease is held elsewhere — `
        + `this instance will not write`,
      );
      return;
    }
    this._leaseUnsubscribeLost = this._lease.onLost((reason) => {
      this._isLeaseHolder = false;
      this.log.warn(
        `[persistence] '${this.persistenceId}': lease lost — this instance may no longer write`,
        { reason },
      );
      try {
        const result = this.onLeaseLost(reason);
        if (result instanceof Promise) result.catch((e) => this.log.warn('onLeaseLost threw', e));
      } catch (e) {
        this.log.warn('onLeaseLost threw', e);
      }
    });
  }

  override async onReceive(message: Command): Promise<void> {
    if (this._recovering || this._persisting) {
      this.context.stash();
      return;
    }
    await this.onCommand(this._state, message);
  }

  /**
   * Persist a single event.  The callback runs once the event has been
   * applied to the state — use it to reply to the sender.  Further
   * incoming commands are deferred until the callback returns.
   */
  protected async persist(
    event: Event,
    afterPersist?: (state: State) => void | Promise<void>,
  ): Promise<void> {
    await this.persistAll([event], afterPersist);
  }

  /**
   * Persist several events as one journal append.  Must also be awaited in
   * onCommand.
   *
   * **Atomic only where the journal says so (#959).**  On a journal that
   * declares `atomicBatchAppend: true` the batch commits whole or not at all.
   * On one that declares `false` — D1, MongoDB, Cassandra — a failure partway
   * through can commit a prefix, so a batch of more than one event is
   * refused with `NonAtomicBatchAppendError` before anything is written,
   * unless `actor-ts.persistence.allow-non-atomic-batch-append` is on.  With
   * that on, a rejected batch may still have committed a prefix:
   * `afterPersist` does not run, `state` and `lastSequenceNr` stay *behind*
   * the journal, and the next recovery adopts the prefix as history.  A
   * journal that declares nothing is unknown and never refused.
   */
  protected async persistAll(
    events: ReadonlyArray<Event>,
    afterPersist?: (state: State) => void | Promise<void>,
  ): Promise<void> {
    if (events.length === 0) { await afterPersist?.(this._state); return; }
    if (
      events.length > 1
      && this._journal.atomicBatchAppend === false
      && !this._persistence.behavior.allowNonAtomicBatchAppend
    ) {
      throw new NonAtomicBatchAppendError(this._journal.constructor.name, this.persistenceId, events.length);
    }
    // Refuse before writing rather than after: the whole point of the lease is
    // that a non-owner never becomes a writer, so its side effects never fire
    // a second time (#1166).
    if (this._lease && !this._isLeaseHolder) {
      throw new Error(
        `PersistentActor '${this.persistenceId}': cannot persist — this instance does not `
        + `hold the entity's lease (another instance owns it, or the lease was lost). `
        + `Gate on \`this.isLeaseHolder\` to avoid this.`,
      );
    }
    this._persisting = true;
    try {
      // `tagsFor` is asked once per event, not once per batch: a mixed
      // `persistAll` — an FSM transition that emits a state-change plus a
      // domain event, say — carries a different tag set per event, and
      // stamping all of them with the first event's tags both dropped tags
      // (a by-tag query missed the later events) and invented them (it
      // returned events that were never tagged that way) (#631).
      //
      // If an event adapter is active, wrap each event into a `{_v,_t,_e}`
      // envelope before handing it to the journal.  Domain events stay in-
      // memory unchanged so `onEvent` and `snapshotPolicy` see the original
      // (current-version) shape — and `tagsFor` is asked about that original
      // shape too, so an adapter never changes how an event is tagged.
      const evAdapter = this.eventAdapter();
      const entries: ReadonlyArray<JournalEntry<unknown>> = events.map((e) => ({
        event: evAdapter ? encodeEvent(e, evAdapter) : e,
        tags: this.tagsFor(e),
      }));
      let written: ReadonlyArray<PersistentEvent<unknown>>;
      try {
        // Through the journal breaker (#874), which is the only bound this
        // call has ever had: a backend that accepts the connection and then
        // stalls used to leave `_persisting` true forever, and every command
        // after it stashed until the 1024-entry stash threw from inside the
        // user's own handler — a supervision restart 1024 messages away from
        // its cause.  The ceiling is
        // `actor-ts.circuit-breaker.<journal-breaker>.call-timeout`, and a
        // `JournalConcurrencyError` is excluded from the failure count so the
        // ownership verdict below cannot open the breaker for everyone.
        written = await this._persistence.callThroughJournalBreaker(
          'append',
          () => this._journal.append<unknown>(this.persistenceId, entries, this._seq),
        );
      } catch (e) {
        if (e instanceof JournalConcurrencyError) this.onSecondWriterDetected(e);
        throw e;
      }
      this.log.debug(
        `[persistence] '${this.persistenceId}' persisted ${written.length} event(s) → seq=${written[written.length - 1]?.sequenceNr ?? this._seq}`,
      );
      const policy = this.snapshotPolicy();
      let shouldSnapshot = false;
      for (let i = 0; i < written.length; i++) {
        const pe = written[i]!;
        const domainEvent = events[i]!;  // pre-envelope domain shape
        this._state = this.onEvent(this._state, domainEvent);
        this._seq = pe.sequenceNr;
        if (policy(pe.sequenceNr, this._state, domainEvent)) shouldSnapshot = true;
      }
      if (shouldSnapshot) await this.saveSnapshotAfterAppend();
      await afterPersist?.(this._state);
      // Drain any callbacks queued while we were busy (nested persists).
      while (this._pendingCallbacks.length > 0) {
        const next = this._pendingCallbacks.shift()!;
        await next(this._state);
      }
    } finally {
      this._persisting = false;
      // Replay messages stashed during the persist.
      this.context.unstashAll();
    }
  }

  /**
   * A conditional append lost, which means someone else moved this entity's
   * journal head — a second live instance of the same persistence-id (#1166).
   *
   * The important part is what this prevents rather than what it does.  The
   * error propagates out of `persistAll` → `onCommand` → `onReceive` as an
   * ordinary actor failure, and the default supervision answer to that is a
   * *restart* — after which the actor recovers the now-foreign journal head
   * and carries on serving reads and side effects as if it owned the entity.
   * A conflict is not a transient fault to retry through; it is evidence that
   * this instance is the loser of an ownership race, and the only safe answer
   * is to stop.
   *
   * The stop is enqueued as a system command from inside the failing turn, so
   * it is queued ahead of anything the supervisor decides in response to the
   * failure that follows.  `_isLeaseHolder` is cleared too, so any `persist`
   * that still reaches this instance is refused up front rather than racing
   * the teardown.
   *
   * This is the backstop, not the fence: it fires *after* the losing instance
   * has already run `onCommand` for the current command, so a non-replayable
   * side effect in that handler has already happened.  Configure {@link lease}
   * for entities where that matters.
   */
  private onSecondWriterDetected(error: JournalConcurrencyError): void {
    this._isLeaseHolder = false;
    this.log.error(
      `[persistence] '${this.persistenceId}': conditional append lost — another live instance `
      + `owns this entity. Stopping rather than restarting into a stale second writer.`,
      error,
    );
    this.context.stopSelf();
  }

  /**
   * The snapshot a {@link snapshotPolicy} asked for once an append landed.
   *
   * A failure here is logged and swallowed rather than thrown (#1822).  By
   * the time the save runs the events are durable and `_state` / `_seq` have
   * moved on, so throwing failed — and restarted — the actor over a command
   * whose write had succeeded, and skipped that command's `persist` callback.
   * A snapshot is an optimisation: recovery replays the journal past the
   * last good one, and the policy's next "yes" retries the save.  The
   * failure is still counted, by the snapshot breaker's seam
   * (`persistence_snapshot_failures_total{operation="save"}`), which every
   * save passes through.  An explicit {@link saveSnapshot} keeps throwing:
   * there the caller asked for the snapshot and can decide what a failure
   * means.
   */
  private async saveSnapshotAfterAppend(): Promise<void> {
    try {
      await this.saveSnapshotNow();
    } catch (e) {
      this.log.warn(
        `[persistence] '${this.persistenceId}': snapshot save at seq=${this._seq} failed after the `
        + `append succeeded; the events are durable, the command completes, and a later snapshot retries.`,
        e,
      );
    }
  }

  /** Force a snapshot of the current state. */
  protected async saveSnapshot(): Promise<Snapshot<State>> {
    return this.saveSnapshotNow();
  }

  private async saveSnapshotNow(): Promise<Snapshot<State>> {
    const snapAdapter = this.snapshotAdapter();
    const wire = snapAdapter ? encodeState(this._state, snapAdapter) : this._state;
    // The store is generic over <State>; when we wrap, we store an envelope
    // and the cast simply re-exposes the typed state to the caller.
    //
    // Its own breaker, not the journal's (#874): a snapshot store that is
    // down must not fast-fail a journal that is fine, and a snapshot is an
    // optimisation while an append is the write that must land.  Nor does a
    // refused save count against that breaker (#1496): it guards the load
    // every recovery starts with, and a store that refuses writes but reads
    // fine must not fail every recovery on the node.
    return this._persistence.callThroughSnapshotBreaker(
      'save',
      () => this._snapshotStore.save(
        this.persistenceId, this._seq, wire as unknown as State, this.persistenceOptions(),
      ),
    );
  }

  /**
   * Build the per-call `PersistenceOptions` from the actor's hooks.
   * Returns `undefined` when neither hook is set so the store defaults
   * (plugin resolver / config) take effect with zero overhead.
   */
  private persistenceOptions(): PersistenceOptions | undefined {
    const compression = this.compression();
    const encryption = this.encryption();
    const integrity = this.integrity();
    if (!compression && !encryption && !integrity) return undefined;
    return { compression, encryption, integrity };
  }

  /**
   * Compact past `toSeq`: drop the events up to and including it, and the
   * snapshots that came *before* it.
   *
   * The snapshot at `toSeq` is deliberately kept.  `SnapshotStore.delete` is
   * documented as inclusive, so deleting up to `toSeq` destroyed the very
   * snapshot the compaction is compacting *past* — leaving an actor with no
   * snapshot and no events, and, before #628, a recovered sequence of 0 that
   * blocked every later `persist` (#629).
   *
   * `toSeq <= 0` prunes nothing, which is what "compact past the beginning"
   * should mean.
   *
   * ### A snapshot must cover `toSeq` (#1180)
   *
   * Before deleting anything it loads the newest snapshot and refuses, with an
   * {@link UncoveredCompactionError}, when there is none at or above `toSeq`.
   * Without one the deleted events take the state with them: recovery refuses
   * the history afterwards (#122, #1052), but only once it is unrecoverable.
   * The store is asked rather than the last `saveSnapshot` remembered, because
   * the cases that bite are the ones this actor cannot see — a save that
   * failed, a snapshot a TTL or a retention policy removed, a `toSeq` confused
   * with the last *processed* sequence number.  One extra snapshot read per
   * compaction, through the snapshot breaker like recovery's own load.  A
   * snapshot that fails its integrity or decryption check fails that load, and
   * so the compaction: the events are the only intact copy left.
   *
   * One exception: under `actor-ts.persistence.allow-fully-compacted-recovery`
   * a *complete* compaction (`toSeq >= lastSequenceNr`) is allowed without a
   * snapshot.  That flag is the explicit opt-in for systems that compact
   * without one on purpose, and recovery accepts exactly that shape under it.
   * A partial compaction stays refused, because recovery refuses it too.
   *
   * Each delete goes through its own store's breaker, like every other store
   * call this actor makes (#1496).  It was the one that did not, so a backend
   * that accepted a delete and never answered parked the compaction — and the
   * command awaiting it — with no ceiling, `call-timeout` configured or not.
   *
   * Through, but not counted by it: a store that refuses deletes — append-only
   * grants, a retention policy — still serves every append and every recovery,
   * and ten refused compactions opened the breaker in front of those for the
   * whole node.  A refused delete fails this compaction and nothing else.
   */
  protected async deleteHistory(toSeq: number): Promise<void> {
    if (toSeq <= 0) return;
    await this.assertCompactionCovered(toSeq);
    await this._persistence.callThroughSnapshotBreaker(
      'delete',
      () => this._snapshotStore.delete(this.persistenceId, toSeq - 1),
    );
    await this._persistence.callThroughJournalBreaker(
      'delete',
      () => this._journal.delete(this.persistenceId, toSeq),
    );
  }

  /** Throw an {@link UncoveredCompactionError} unless deleting up to `toSeq` leaves a recoverable history. */
  private async assertCompactionCovered(toSeq: number): Promise<void> {
    const latest = await this._persistence.callThroughSnapshotBreaker(
      'load',
      () => this._snapshotStore.loadLatest<unknown>(this.persistenceId, this.persistenceOptions()),
    );
    const coveringSeq = latest.isSome() ? latest.toNullable().sequenceNr : undefined;
    if (coveringSeq !== undefined && coveringSeq >= toSeq) return;
    if (this._persistence.behavior.allowFullyCompactedRecovery && toSeq >= this._seq) return;
    throw new UncoveredCompactionError(this.persistenceId, toSeq, coveringSeq);
  }

  /** Read back the persisted events — handy for tests. */
  protected async readEvents(fromSeq = 1, toSeq?: number): Promise<PersistentEvent<Event>[]> {
    return this._journal.read<Event>(this.persistenceId, fromSeq, toSeq);
  }
}
