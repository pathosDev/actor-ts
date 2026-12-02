import { match } from 'ts-pattern';
import { Actor } from '../Actor.js';
import { markFrameworkMessage } from '../util/FrameworkMessage.js';

/**
 * Tuple returned from an FSM state handler: the next state name and the
 * updated state-data value.  `stay()` / `goto()` helpers construct these.
 */
export type Transition<SName extends string, SData> = {
  readonly kind: 'transition';
  readonly next: SName;
  readonly data: SData;
};

export type StayTransition<SData> = {
  readonly kind: 'stay';
  readonly data: SData;
};

/**
 * A state handler's answer that it does not handle this message here — see
 * `FSM.whenUnhandled` (#640).
 */
export type UnhandledResult = {
  readonly kind: 'unhandled';
};

export type FsmResult<SName extends string, SData> = Transition<SName, SData> | StayTransition<SData> | UnhandledResult;

export type StateHandler<SName extends string, SData, Message> = (
  data: SData,
  message: Message,
) => FsmResult<SName, SData> | Promise<FsmResult<SName, SData>>;

export type TransitionCallback<SName extends string, SData> = (from: SName, to: SName, data: SData) => void | Promise<void>;

/** What a state does when `forMax`'s window passes with no message (#640). */
export type StateTimeoutHandler<SName extends string, SData> = (
  data: SData,
) => Transition<SName, SData> | StayTransition<SData> | Promise<Transition<SName, SData> | StayTransition<SData>>;

/** A state's `forMax` window and what ends it. */
type StateTimeout<SName extends string, SData> = {
  readonly afterMs: number;
  readonly handler: StateTimeoutHandler<SName, SData>;
};

/**
 * The timer message of a state timeout.  A class of this module's own, so no
 * message the application sends can be mistaken for it, and carrying the
 * entry it was armed for, so one that fires as the state is left again is
 * recognised as stale.
 */
class StateTimeoutTick {
  constructor(readonly entry: number) {}
}

// The framework's own message, so the message-boundary check (#1386) does not
// refuse it: it is a self-tell that never leaves the actor, and a refusal in
// the timer callback dropped every state timeout under a check in fail mode —
// which is what every `TestKit` runs.
markFrameworkMessage(StateTimeoutTick);

/** The timer key `forMax` arms under — one per FSM, since one state is current. */
const STATE_TIMEOUT_TIMER_KEY = 'actor-ts.fsm.state-timeout';

/**
 * Finite-State-Machine DSL built on top of the OO `Actor` class.  Each
 * state has a name, an onReceive handler that returns the next transition,
 * and optional enter/exit callbacks.  Internally the FSM stores the
 * current state name, so it's friendlier than raw `become()` for
 * protocols with a small, named state set.
 *
 * Usage:
 *   class Door extends FSM<'closed'|'open', { openedAt?: number }, DoorCommand> {
 *     constructor() {
 *       super('closed', { });
 *       this.when('closed', (d, m) => m === 'open'
 *         ? this.goto('open', { openedAt: Date.now() })
 *         : this.stay(d));
 *       this.when('open', (d, m) => m === 'close' ? this.goto('closed', { }) : this.stay(d));
 *       // Close again by itself after 30 s with no message.
 *       this.forMax('open', 30_000, () => this.goto('closed', { }));
 *     }
 *   }
 *
 * The initial state is entered in `preStart` — its `onEnter` hook runs and
 * its `forMax` window starts there — so a subclass that overrides
 * `preStart` calls `super.preStart()` (#640).
 */
export abstract class FSM<SName extends string, SData, Message> extends Actor<Message> {
  private currentState: SName;
  private currentData: SData;
  private readonly handlers = new Map<SName, StateHandler<SName, SData, Message>>();
  private readonly onEntry = new Map<SName, (data: SData) => void | Promise<void>>();
  private readonly onExit = new Map<SName, (data: SData) => void | Promise<void>>();
  private readonly transitionListeners: TransitionCallback<SName, SData>[] = [];
  private readonly stateTimeouts = new Map<SName, StateTimeout<SName, SData>>();
  private unhandledHandler: StateHandler<SName, SData, Message> | null = null;
  /** Counts state entries, so a state timeout armed for an earlier one is recognised. */
  private entryCount = 0;

  constructor(initialState: SName, initialData: SData) {
    super();
    this.currentState = initialState;
    this.currentData = initialData;
  }

  /** Register the handler for a state. */
  protected when(state: SName, handler: StateHandler<SName, SData, Message>): void {
    this.handlers.set(state, handler);
  }

  /** Register an enter-hook for a state. */
  protected onEnter(state: SName, hook: (data: SData) => void | Promise<void>): void {
    this.onEntry.set(state, hook);
  }

  /** Register an exit-hook for a state. */
  protected onExitState(state: SName, hook: (data: SData) => void | Promise<void>): void {
    this.onExit.set(state, hook);
  }

  /**
   * Leave `state` through `handler` when it has gone `afterMs` without a
   * message (#640).  The window starts when the state is entered — the initial
   * state included — and starts over after every message the state handles,
   * a `stay` included; leaving the state cancels it.
   */
  protected forMax(state: SName, afterMs: number, handler: StateTimeoutHandler<SName, SData>): void {
    this.stateTimeouts.set(state, { afterMs, handler });
  }

  /**
   * Handle what a state does not (#640): a message in a state with no `when`
   * handler, or one whose handler answered `this.notHandled()`.  Without it,
   * such a message is logged at warn and dropped, which is what happened to
   * every one of them before.
   */
  protected whenUnhandled(handler: StateHandler<SName, SData, Message>): void {
    this.unhandledHandler = handler;
  }

  /** Subscribe to every transition — useful for logging/metrics. */
  protected onTransition(listener: TransitionCallback<SName, SData>): void {
    this.transitionListeners.push(listener);
  }

  protected goto(next: SName, data: SData): Transition<SName, SData> {
    return { kind: 'transition', next, data };
  }

  protected stay(data: SData): StayTransition<SData> {
    return { kind: 'stay', data };
  }

  /** A state handler's way to pass a message on to {@link whenUnhandled}. */
  protected notHandled(): UnhandledResult {
    return { kind: 'unhandled' };
  }

  /** Current state name — read-only. */
  protected get state(): SName {
    return this.currentState;
  }
  protected get data(): SData {
    return this.currentData;
  }

  /**
   * Enter the initial state: its `onEnter` hook runs and its `forMax` window
   * starts, exactly as for every later entry (#640).  Before, the hook ran
   * only on a transition, so the same state behaved differently depending on
   * whether the FSM started in it or returned to it.
   */
  override async preStart(): Promise<void> {
    await this.enter(this.currentState, this.currentData);
  }

  override async onReceive(message: Message): Promise<void> {
    if (message instanceof StateTimeoutTick) {
      await this.onStateTimeout(message);
      return;
    }
    const handler = this.handlers.get(this.currentState);
    const result = handler === undefined ? this.notHandled() : await handler(this.currentData, message);
    if (result.kind === 'unhandled') {
      await this.onUnhandledInState(message);
      return;
    }
    await this.apply(result);
  }

  private async onUnhandledInState(message: Message): Promise<void> {
    if (this.unhandledHandler === null) {
      this.log.warn(`FSM: state '${String(this.currentState)}' does not handle the message — dropping it`);
      return;
    }
    const result = await this.unhandledHandler(this.currentData, message);
    if (result.kind === 'unhandled') {
      this.log.warn(`FSM: whenUnhandled did not handle the message in state '${String(this.currentState)}' — dropping it`);
      return;
    }
    await this.apply(result);
  }

  private async onStateTimeout(tick: StateTimeoutTick): Promise<void> {
    // Armed for an earlier entry: the state was left — or left and entered
    // again — after the timer fired and before this turn.
    if (tick.entry !== this.entryCount) return;
    const timeout = this.stateTimeouts.get(this.currentState);
    if (timeout === undefined) return;
    await this.apply(await timeout.handler(this.currentData));
  }

  private async apply(result: Transition<SName, SData> | StayTransition<SData>): Promise<void> {
    await match(result)
      .with({ kind: 'stay' }, (r) => this.onStay(r))
      .with({ kind: 'transition' }, (r) => this.transitionTo(r.next, r.data))
      .exhaustive();
  }

  /** The state handled a message and stays, so its `forMax` window starts over. */
  private onStay(result: StayTransition<SData>): void {
    this.currentData = result.data;
    this.armStateTimeout();
  }

  private async enter(state: SName, data: SData): Promise<void> {
    this.entryCount++;
    this.armStateTimeout();
    const entryHook = this.onEntry.get(state);
    if (entryHook) {
      try {
        await entryHook(data);
      } catch (e) {
        this.log.warn('onEnter threw', e);
      }
    }
  }

  /** Start the current state's `forMax` window, or cancel the previous state's. */
  private armStateTimeout(): void {
    const timeout = this.stateTimeouts.get(this.currentState);
    if (timeout === undefined) {
      this.context.timers.cancel(STATE_TIMEOUT_TIMER_KEY);
      return;
    }
    this.context.timers.startSingleTimer(
      STATE_TIMEOUT_TIMER_KEY,
      new StateTimeoutTick(this.entryCount) as unknown as Message,
      timeout.afterMs,
    );
  }

  private async transitionTo(next: SName, data: SData): Promise<void> {
    const from = this.currentState;
    // Exit hook for the old state
    const exitHook = this.onExit.get(from);
    if (exitHook) {
      try {
        await exitHook(this.currentData);
      } catch (e) {
        this.log.warn('onExit threw', e);
      }
    }

    this.currentState = next;
    this.currentData = data;

    await this.enter(next, data);

    // Logged like a throwing hook, not swallowed (#640): a listener is how a
    // transition reaches logging or metrics, and one that fails silently
    // looks exactly like a transition that never happened.
    for (const listener of this.transitionListeners) {
      try {
        await listener(from, next, data);
      } catch (e) {
        this.log.warn('onTransition listener threw', e);
      }
    }
  }
}
