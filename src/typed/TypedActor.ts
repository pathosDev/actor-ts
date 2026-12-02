import { match } from 'ts-pattern';
import { Actor } from '../Actor.js';
import type { ActorRef } from '../ActorRef.js';
import { Directive, RestartBudget } from '../Supervision.js';
import { DeadLetter, Terminated } from '../SystemMessages.js';
import { LocalActorRef } from '../internal/LocalActorRef.js';
import { recordUnhandled } from '../internal/Unhandled.js';
import { StashOverflowError, type TimerScheduler } from '../ActorContext.js';
import { assertStashCapacity, Behaviors } from './Behaviors.js';
import type {
  Behavior,
  BehaviorResult,
  BehaviorInterceptor,
  ReceiveBehavior,
  SameBehavior,
  StashBuffer,
  StoppedBehavior,
  SuperviseBehavior,
  Signal,
  UnhandledBehavior,
  EmptyBehavior,
  IgnoreBehavior,
} from './Behavior.js';
import type { TypedActorContext } from './TypedActorContext.js';

/**
 * The "resolved" shape a Behavior collapses to — setup/supervise/withTimers
 * wrappers are unwrapped into one of these leaf nodes.  `same` is never a
 * valid current value (it means "keep whatever we had"), so it's excluded.
 *
 * `intercept` is the one wrapper that is *not* collapsed: it has to run on
 * every message, so it stays in the resolved tree around its already-resolved
 * inner behavior.
 */
type ConcreteBehavior<T> =
  | ReceiveBehavior<T>
  | ConcreteInterceptBehavior<T>
  | StoppedBehavior
  | UnhandledBehavior
  | EmptyBehavior
  | IgnoreBehavior;

/**
 * An `InterceptBehavior` whose inner behavior is itself already resolved.
 * Structurally an `InterceptBehavior<T>`, but with the stronger `inner` type
 * the interpreter relies on to descend a nest of interceptors without
 * re-resolving on every message.
 */
type ConcreteInterceptBehavior<T> = {
  readonly kind: 'intercept';
  readonly inner: ConcreteBehavior<T>;
  readonly interceptor: BehaviorInterceptor<T>;
};

/** Kept for resolve()'s return when it does encounter a bare `same`. */
type ResolvedBehavior<T> = ConcreteBehavior<T> | SameBehavior;

/**
 * One `Behaviors.supervise` wrapper the actor is currently running under.
 *
 * A *stack* of these replaces the single slot the interpreter used to hold, and
 * that is what makes nesting work at all: `resolve` walks the wrapper chain in
 * one loop, so the innermost `supervise` overwrote every outer one and an outer
 * strategy was unreachable on every path — including an inner
 * `Directive.Escalate`, which is the one path a layered design would consult it
 * on (#638, #928).
 */
type SupervisionScope<T> = {
  /**
   * The wrapper that installed this scope — replaced, budget kept, when a
   * rebuilt wrapper with the same strategy object takes the scope over (#1241).
   */
  node: SuperviseBehavior<T>;
  /**
   * Restart allowance for this scope's strategy.
   *
   * Owned per scope rather than recomputed per failure, because the whole point
   * of a budget is that it *accumulates* across the restarts it counts — and a
   * typed restart never leaves this instance, so nothing else would carry the
   * tally.
   */
  readonly budget: RestartBudget;
  /**
   * How many interceptor layers of `current` sit *outside* this scope.
   *
   * A restart re-resolves the wrapper's child, which rebuilds every interceptor
   * that lives *inside* it — so only the ones above it still have to be put
   * back.  Counted while resolving because that is the only place the nesting is
   * visible: once resolved, an interceptor around `supervise` and one under it
   * are the same node.
   *
   * Mutable, unlike its siblings: the same wrapper re-adopted from a different
   * position sits at a different depth, and it is the depth of the *current*
   * resolve that a later restart has to undo.
   */
  interceptorDepth: number;
};

/**
 * Runtime host for a Behavior<T>.  Bridges the typed DSL to the OO Actor —
 * the actor's `onReceive` delegates into whichever Behavior is currently
 * active, and transitions follow whatever the handler returns.
 *
 * The class is internal; users create actors via `spawn(behavior)` on the
 * typed context or `typedActor(behavior)` at the system level.
 */
export class TypedActor<T> extends Actor<T> {
  private current!: ConcreteBehavior<T>;
  /**
   * Every `supervise` wrapper the actor is running under, outermost first.
   *
   * Nothing pops on a plain transition, and that is the documented contract
   * rather than an omission: a wrapper contributes its side effect once and the
   * framework remembers the strategy for the actor's lifetime, exactly the way
   * `Behaviors.intercept` stays installed across the transitions of the
   * behavior it wraps.  `Behaviors.stopped` is the way out of a supervision
   * scope; a transition is not.  Only a restart shortens the stack, and only
   * below the scope that decided it.
   */
  private readonly supervisionScopes: SupervisionScope<T>[] = [];
  /**
   * Scopes entered during the resolve in progress, so two wrappers nested in
   * one behavior never take over the same scope (#1241).  Cleared when an
   * outermost resolve starts; {@link resolveNesting} tells which one is.
   */
  private readonly scopesEnteredThisResolve = new Set<SupervisionScope<T>>();
  private resolveNesting = 0;
  /**
   * Every `withStash` buffer the actor has resolved, with how many supervision
   * scopes were open when it was created — which tells a restart whether the
   * buffer is inside the restarting scope or outside it (#1244).
   */
  private stashBuffers: Array<{ readonly buffer: StashBufferImplementation<T>; readonly scopeDepth: number }> = [];
  private typedContext!: TypedActorContext<T>;
  private signalHandler: ((context: TypedActorContext<T>, signal: Signal) => BehaviorResult<T>) | null = null;

  constructor(private readonly initial: Behavior<T>) {
    super();
  }

  override preStart(): void {
    this.typedContext = new TypedActorContextImplementation<T>(this.context);
    const resolved = this.resolve(this.initial);
    // `same` on the initial behavior makes no sense — treat as empty so the
    // actor exists but drops messages (surfaces the user error as silence).
    this.current = resolved.kind === 'same' ? { kind: 'empty' } : resolved;
    this.maybeHandleTerminalSentinel();
  }

  override onReceive(message: T): void | Promise<void> {
    // A watched actor's death no longer arrives here — see `onTerminated`
    // (#662).

    // The behavior that handles this message is also the one whose interceptor
    // stack the transition below re-installs — and that transition overwrites
    // `current`, so hold on to it first.
    const active = this.current;

    let next: BehaviorResult<T>;
    try {
      next = this.deliver(active, this.typedContext, message);
    } catch (err) {
      if (this.handleSupervise(err as Error)) return;
      throw err;
    }
    // An async handler (#660): returning the promise makes the cell await it
    // before the next message, so handling stays strictly in order, and a
    // rejection takes the same supervision route as a synchronous throw.
    if (isPromise(next)) {
      return next.then(
        (resolved) => this.afterReceive(active, resolved, message),
        (err: unknown) => {
          if (this.handleSupervise(err instanceof Error ? err : new Error(String(err)))) return;
          throw err;
        },
      );
    }
    this.afterReceive(active, next, message);
  }

  /** The transition a handled message leads to — shared by both paths of {@link onReceive}. */
  private afterReceive(active: ConcreteBehavior<T>, next: Behavior<T>, message: T): void {
    if (next.kind === 'same') return;
    if (next.kind === 'unhandled') {
      this.forwardToDeadLetters(message);
      return;
    }

    // `active`'s own layers are re-installed below, so a `supervise` inside
    // `next` is nested under all of them — that is the depth resolve must
    // record for it.
    const resolved = this.resolve(next, interceptorDepthOf(active));
    if (resolved.kind === 'same') return; // defensive — resolve shouldn't produce 'same'
    this.current = this.reinstallInterceptors(active, resolved);
    this.maybeHandleTerminalSentinel();
  }

  override postStop(): void {
    this.notifySignalHandler({ kind: 'post-stop' });
    // After the handler, so a `post-stop` that still calls `unstashAll()`
    // wins over the drain — and so the ordering matches `ActorCell.postStop`,
    // which dead-letters its own stash once `Actor.postStop` has returned.
    this.deadLetterStashBuffers();
  }

  override preRestart(reason: Error, _message?: T): void {
    this.notifySignalHandler({ kind: 'pre-restart', reason });
    this.deadLetterStashBuffers();
  }

  /* ---------------- internal ---------------- */

  /**
   * Hand a terminal signal to the user's handler, if one is registered.
   *
   * Whatever it returns is discarded: both callers sit on a path where this
   * instance is going away, so there is nothing to transition into.  A throw
   * is swallowed for the same reason — failing while stopping would only mask
   * why the actor was stopping.
   */
  private notifySignalHandler(signal: Signal): void {
    if (!this.signalHandler) return;
    try {
      const result = this.signalHandler(this.typedContext, signal);
      // An async handler's rejection is swallowed the same way (#660).
      if (isPromise(result))
        result.catch(() => {
          /* swallow — see above */
        });
    } catch {
      /* swallow — see above */
    }
  }

  /**
   * Send whatever the typed stash buffers still hold to dead letters.
   *
   * The typed counterpart of `ActorCell.deadLetterStash`, and it has to be a
   * counterpart rather than a delegation: these buffers live on this
   * instance, not in the cell's `_stashBuffer`, so the cell's own drain never
   * sees them.  Until this existed they were simply garbage-collected on both
   * the stop and the restart path (#639) — the worst shape a lost message can
   * take, because a stashed message arrived *before* everything still queued
   * and is the one a sender is most likely waiting on.
   *
   * The dead letter cannot name the original sender the way the cell's can:
   * `StashBuffer.stash(message)` takes any value, not necessarily the one
   * being handled, so there is no one sender to attribute it to.
   */
  /**
   * The restart half of {@link deadLetterStashBuffers}: only the buffers
   * created inside the scope at `index` — those resolved while more than
   * `index` scopes were open — and they leave the list, since the re-resolve
   * creates their replacements (#1244).  A buffer created before the scope
   * at `index` was entered wraps the restarting behavior from outside and
   * stays.
   */
  private deadLetterStashBuffersInside(index: number): void {
    const inside = this.stashBuffers.filter((entry) => entry.scopeDepth > index);
    if (inside.length === 0) return;
    this.stashBuffers = this.stashBuffers.filter((entry) => entry.scopeDepth <= index);
    for (const { buffer } of inside) {
      for (const message of buffer.drain()) {
        this.system.deadLetters.tell(new DeadLetter(message, null, this.self));
      }
    }
  }

  private deadLetterStashBuffers(): void {
    for (const { buffer } of this.stashBuffers) {
      for (const message of buffer.drain()) {
        this.system.deadLetters.tell(new DeadLetter(message, null, this.self));
      }
    }
  }

  /**
   * Run one message against an already-resolved behavior and answer what its
   * handler returned — an unresolved `Behavior<T>`, exactly as user code wrote
   * it.  The caller resolves it and decides what becomes current.
   *
   * Interceptors are descended outermost-first: each one is handed a `next`
   * that continues into the behavior it wraps, so an interceptor that never
   * calls `next` short-circuits everything below it.  The context is a
   * parameter rather than a field read because an interceptor may hand a
   * different one down.
   *
   * The sentinels answer for themselves, which is what makes them work
   * *inside* a wrapper too: an interceptor over `Behaviors.empty` still runs
   * and can still veto, it just has nothing to delegate to.  `stopped` answers
   * `unhandled` because a message that arrives after the actor decided to stop
   * belongs in dead letters, and the caller already routes `unhandled` there.
   */
  private deliver(behavior: ConcreteBehavior<T>, context: TypedActorContext<T>, message: T): BehaviorResult<T> {
    return match(behavior)
      .with({ kind: 'receive' }, (b) => b.handler(context, message))
      .with({ kind: 'intercept' }, (b) =>
        b.interceptor(context, message, (innerContext, innerMessage) => this.deliver(b.inner, innerContext, innerMessage)),
      )
      .with({ kind: 'ignore' }, () => Behaviors.same)
      .with({ kind: 'empty' }, () => Behaviors.same)
      .with({ kind: 'unhandled' }, () => Behaviors.unhandled)
      .with({ kind: 'stopped' }, () => Behaviors.unhandled)
      .exhaustive();
  }

  /**
   * Put the interceptors that were wrapped around `previous` back around the
   * behavior it became.
   *
   * This is what makes `Behaviors.intercept` a decorator rather than a one-shot
   * hook.  `resolve()` collapses every other wrapper into the leaf it produced,
   * and a transition replaces `current` wholesale — so without re-wrapping, an
   * interceptor would survive exactly until the behavior underneath it first
   * swapped itself out, which for a state-machine actor is the very first
   * message.
   *
   * The walk rebuilds the whole stack, so nested interceptors keep their order.
   *
   * `layers` caps how far down it goes, counted from the outside.  A plain
   * transition wants the whole stack (the default); a restart wants only the
   * layers above the `supervise` wrapper, because re-resolving its child has
   * already rebuilt everything below.
   */
  private reinstallInterceptors(
    previous: ConcreteBehavior<T>,
    next: ConcreteBehavior<T>,
    layers = Number.POSITIVE_INFINITY,
  ): ConcreteBehavior<T> {
    if (layers <= 0 || previous.kind !== 'intercept') return next;
    return wrapIntercepted(previous.interceptor, this.reinstallInterceptors(previous.inner, next, layers - 1));
  }

  /**
   * Deliver a watched actor's termination to `onSignal` as
   * `{ kind: 'terminated', ref }`.
   *
   * The signal kind was declared and documented from the start but never
   * constructed anywhere, so `onSignal` was simply never called for it: the
   * `Terminated` that `ActorCell` enqueues went to the *receive* handler
   * instead, typed as `T`, where a handler written against the declared
   * protocol had no reason to look for it.
   *
   * Unlike `post-stop` and `pre-restart`, the returned behavior matters here —
   * the actor keeps running afterwards, so a handler answering
   * `Behaviors.stopped()` to a child's death has to be honoured.  Hence the
   * same resolve-and-transition tail as `onReceive`.
   *
   * Only reached when a signal handler is registered; without one
   * {@link onTerminated} falls through to the death pact (#662).  `ActorCell`
   * delivers a `Terminated`
   * only to an actor that is actually watching the subject, so this cannot
   * fire for an unrelated actor's death.
   */
  /**
   * A watched actor stopped (#662): to the behavior's `onSignal` when it has
   * one, otherwise the death pact of `Actor.onTerminated`.  A `watchWith`
   * death never arrives here — the cell delivered the caller's own message
   * to the behavior instead, which is the point of the registration.
   */
  override onTerminated(message: Terminated): void | Promise<void> {
    if (this.signalHandler) return this.onTerminatedSignal(message);
    return super.onTerminated(message);
  }

  private onTerminatedSignal(message: Terminated): void | Promise<void> {
    const active = this.current;
    let next: BehaviorResult<T>;
    try {
      next = this.signalHandler!(this.typedContext, { kind: 'terminated', ref: message.actor });
    } catch (err) {
      if (this.handleSupervise(err as Error)) return;
      throw err;
    }
    // An async `onSignal` is awaited like an async handler (#660).
    if (isPromise(next)) {
      return next.then(
        (resolved) => this.afterSignal(active, resolved),
        (err: unknown) => {
          if (this.handleSupervise(err instanceof Error ? err : new Error(String(err)))) return;
          throw err;
        },
      );
    }
    this.afterSignal(active, next);
  }

  /** The transition a handled `terminated` signal leads to. */
  private afterSignal(active: ConcreteBehavior<T>, next: Behavior<T>): void {
    if (next.kind === 'same' || next.kind === 'unhandled') return;
    const resolved = this.resolve(next, interceptorDepthOf(active));
    if (resolved.kind === 'same') return;
    this.current = this.reinstallInterceptors(active, resolved);
    this.maybeHandleTerminalSentinel();
  }

  /**
   * Route a failure through the supervision scopes the actor is running under,
   * innermost first.
   *
   * `true` says a scope dealt with it and `onReceive` can return; `false` says
   * every scope declined, so the error is rethrown and the *cell's* supervisor
   * gets it.  Declining is exactly what `Directive.Escalate` means — "hand this
   * to my own supervisor" — and a spent restart budget amounts to the same
   * answer, so both walk one scope further out.  Reaching the cell is therefore
   * falling off the end of the stack rather than a shortcut past the wrappers in
   * between, which is what a `supervise` around a `supervise` was before (#638,
   * #928).  A non-nested actor has a one-entry stack and sees no change.
   */
  private handleSupervise(err: Error): boolean {
    for (let index = this.supervisionScopes.length - 1; index >= 0; index--) {
      if (this.applyDirective(index, err)) return true;
    }
    return false;
  }

  /**
   * Ask the scope at `index` what to do about `err` and do it; `false` when it
   * declined and the next scope out should be tried.
   */
  private applyDirective(index: number, err: Error): boolean {
    const scope = this.supervisionScopes[index];
    return match(scope.node.strategy.decider(err))
      .with(Directive.Resume, () => this.onResume())
      .with(Directive.Restart, () => this.onRestart(index))
      .with(Directive.Stop, () => this.onStop())
      .with(Directive.Escalate, () => this.onEscalate())
      .exhaustive();
  }

  /** Keep the behavior and its state; the failing message is simply dropped. */
  private onResume(): boolean {
    return true;
  }

  /** Terminate the actor.  The failure ends here, so nothing is rethrown. */
  private onStop(): boolean {
    this.context.stopSelf();
    return true;
  }

  /**
   * Decline, so {@link handleSupervise} tries the next scope out and — past the
   * outermost — rethrows to the cell.
   */
  private onEscalate(): boolean {
    return false;
  }

  /**
   * Restart the supervised behavior in place — unless the strategy's restart
   * budget is spent, in which case the failure escalates.
   *
   * Escalating rather than stopping is the deliberate half of this: a typed
   * `supervise` is not a separate supervisor actor, it is a wrapper *inside*
   * the failing actor, so `stopSelf()` here would kill the actor silently and
   * throw the error away — nobody upstream would ever learn why it went.
   * Answering `false` is the same answer `Directive.Escalate` gives, so
   * `onReceive` rethrows and the failure travels the ordinary supervision
   * hierarchy: the cell's parent applies *its* strategy, logs, and gets to
   * decide.  (`ActorCell.registerRestart` stops instead, but there the
   * decision is made by a live parent that stays around to observe the
   * `Terminated`; here there would be no such observer.)
   *
   * The two budgets then compose rather than compete: a restart the cell
   * grants builds a *fresh* `TypedActor` via the factory, so this per-instance
   * allowance starts over and the outer bound is the parent's strategy
   * (10 restarts/minute by default).  A behavior that always throws therefore
   * stops looping in place after `maxRetries`, and stops entirely once the
   * parent's own budget runs out.
   *
   * With scopes nested, "escalates" gains one hop: a spent budget hands the
   * failure to the next `supervise` out before it ever reaches the cell, which
   * is the same treatment `Directive.Escalate` gets.
   */
  private onRestart(index: number): boolean {
    const scope = this.supervisionScopes[index];
    if (!scope.budget.registerRestart()) {
      const { maxRetries, withinTimeRangeMs } = scope.node.strategy;
      this.log.warn(`Typed supervise restart budget exhausted (${maxRetries} in ${withinTimeRangeMs}ms) — escalating`);
      return false;
    }
    // Read the depth before resolving: the re-resolve below re-enters this
    // scope's own child, which can install nested scopes of its own.
    const outerLayers = scope.interceptorDepth;
    // Everything nested *inside* this scope is part of what restarts, so its
    // scopes go with it and the re-resolve re-pushes whatever the child declares
    // — with a full allowance, by the same reasoning that makes an interceptor
    // inside the wrapper part of the fresh behavior.  This scope keeps the tally
    // it just spent; truncating below it would restore unlimited restarts, the
    // regression the budget exists to prevent.  And it happens *after* the
    // budget check, so a refused restart leaves the stack untouched for the next
    // scope out to decide on.
    this.supervisionScopes.length = index + 1;
    // A typed restart re-resolves `supervise.child` in place — the cell
    // never sees it, so `onRecreate`'s drain does not run.  A stash created
    // inside this scope cannot carry over (the re-resolved behavior has none
    // of the state that made those messages un-handleable), so it goes to
    // dead letters here for exactly the reason it does there.  One declared
    // outside it belongs to a behavior the restart leaves running, and keeps
    // what it holds (#1244).
    this.deadLetterStashBuffersInside(index);
    // The restarting scope counts as entered: its child is nested inside it,
    // and a wrapper there carrying the same strategy object is a scope of its
    // own, not this one again.
    const resolved = this.resolveInside(scope, scope.node.child, outerLayers);
    const restarted: ConcreteBehavior<T> = resolved.kind === 'same' ? { kind: 'empty' } : resolved;
    // Interceptors installed *outside* the supervise wrapper are not part
    // of what restarts — they keep observing the fresh behavior.  The ones
    // *inside* it are, and `restarted` already carries them, so only the
    // outer layers go back on; re-installing the whole stack would add a
    // second copy of every inner interceptor on every restart.
    this.current = this.reinstallInterceptors(this.current, restarted, outerLayers);
    this.maybeHandleTerminalSentinel();
    return true;
  }

  /**
   * `interceptorDepth` is how many interceptor layers the caller will end up
   * wrapping around whatever this call returns.  It exists only so a
   * `supervise` node can record how deeply it is nested — see
   * `superviseInterceptorDepth`.
   */
  private resolve(b: Behavior<T>, interceptorDepth = 0): ResolvedBehavior<T> {
    if (this.resolveNesting === 0) this.scopesEnteredThisResolve.clear();
    this.resolveNesting++;
    try {
      return this.resolveWalk(b, interceptorDepth);
    } finally {
      this.resolveNesting--;
    }
  }

  /** A restart's re-resolve of `scope`'s child — see {@link onRestart}. */
  private resolveInside(scope: SupervisionScope<T>, b: Behavior<T>, interceptorDepth: number): ResolvedBehavior<T> {
    this.scopesEnteredThisResolve.clear();
    this.scopesEnteredThisResolve.add(scope);
    this.resolveNesting++;
    try {
      return this.resolveWalk(b, interceptorDepth);
    } finally {
      this.resolveNesting--;
    }
  }

  private resolveWalk(b: Behavior<T>, interceptorDepth: number): ResolvedBehavior<T> {
    // Resolve chained deferred wrappers (setup inside withTimers inside supervise…).
    // Each wrapper contributes its side-effect (capturing timers, installing
    // supervise, …) exactly once; leaf behaviors end the loop.  We thread the
    // iteration through a tagged ResolveStep so the match() stays exhaustive.
    type ResolveStep =
      | { readonly step: 'continue'; readonly next: Behavior<T> }
      | { readonly step: 'done'; readonly final: ResolvedBehavior<T> };

    let cur: Behavior<T> = b;
    for (let hops = 0; hops < 64; hops++) {
      const step: ResolveStep = match(cur)
        .with(
          { kind: 'setup' },
          (n): ResolveStep => ({
            step: 'continue',
            next: n.factory(this.typedContext),
          }),
        )
        .with(
          { kind: 'with-timers' },
          (n): ResolveStep => ({
            step: 'continue',
            next: n.factory(this.context.timers as TimerScheduler<T>),
          }),
        )
        .with({ kind: 'with-stash' }, (n): ResolveStep => {
          const buffer = new StashBufferImplementation<T>(n.capacity, this.self);
          this.stashBuffers.push({ buffer, scopeDepth: this.supervisionScopes.length });
          return { step: 'continue', next: n.factory(buffer) };
        })
        .with({ kind: 'supervise' }, (n): ResolveStep => {
          this.enterSupervisionScope(n, interceptorDepth);
          return { step: 'continue', next: n.child };
        })
        // The one wrapper that does not collapse: resolve what it wraps (its
        // own hop budget) and keep the interceptor around the result — one
        // layer deeper, for anything below that counts its nesting.
        .with(
          { kind: 'intercept' },
          (n): ResolveStep => ({
            step: 'done',
            final: wrapIntercepted(n.interceptor, this.resolve(n.inner, interceptorDepth + 1)),
          }),
        )
        .with({ kind: 'receive' }, (n): ResolveStep => {
          // The handler belongs to the behavior that declared it, so adopting a
          // `receive` that declares none unregisters it.  It used to only ever
          // be *installed*, which made a state machine written as
          // `receiveWithSignal` → plain `receive` per state keep the first
          // state's handler for the rest of the actor's life — and go on having
          // every `Terminated` taken away from its receive handler (#928).
          //
          // Only this arm touches the field: the sentinels leave it alone, so a
          // behavior that answers `Behaviors.stopped` still reaches the
          // `post-stop` handler it was adopted with, which is the whole point of
          // registering one.
          this.signalHandler = n.onSignal ?? null;
          return { step: 'done', final: n };
        })
        .with({ kind: 'same' }, (n): ResolveStep => ({ step: 'done', final: n }))
        .with({ kind: 'stopped' }, (n): ResolveStep => ({ step: 'done', final: n }))
        .with({ kind: 'unhandled' }, (n): ResolveStep => ({ step: 'done', final: n }))
        .with({ kind: 'empty' }, (n): ResolveStep => ({ step: 'done', final: n }))
        .with({ kind: 'ignore' }, (n): ResolveStep => ({ step: 'done', final: n }))
        .exhaustive();

      if (step.step === 'done') return step.final;
      cur = step.next;
    }
    throw new Error('Behavior resolution exceeded 64 hops — likely a cycle between deferred factories');
  }

  /**
   * Record that the resolve walk passed through `node`, so a failure reaching
   * {@link handleSupervise} can find its strategy.
   *
   * Keyed first on the node's identity, then on its strategy *object*: the same
   * node arriving again keeps the tally it has built up, and so does a rebuilt
   * node carrying the strategy object of a scope already on the stack, unless
   * that scope was already entered in this resolve (two wrappers nested in one
   * behavior stay two scopes).  Anything else is a different scope and starts
   * with a full allowance.  The strategy-object half is #1241 — see the body.
   *
   * A node not yet on the stack goes on *top*, because a wrapper reached by the
   * walk is nested inside everything the walk passed on the way — including a
   * wrapper a running behavior returns, which is the case the single slot used
   * to destroy outright.
   */
  private enterSupervisionScope(node: SuperviseBehavior<T>, interceptorDepth: number): void {
    const active =
      this.supervisionScopes.find((scope) => scope.node === node)
      ?? this.supervisionScopes.find(
        (scope) => scope.node.strategy === node.strategy && !this.scopesEnteredThisResolve.has(scope),
      );
    if (active !== undefined) {
      // A rebuilt wrapper carrying the strategy object of a scope already on
      // the stack is that scope again (#1241): it takes the scope over and
      // keeps its tally.  `Behaviors.supervise(child).onFailure(strategy)`
      // builds a new node on every call, so a behavior that returns a fresh
      // wrapper per state used to get a full allowance per message — a
      // work/crash alternation never exhausted anything — and a new scope per
      // message on a stack nothing pops.  Keyed on the strategy *object*, not
      // its settings: a wrapper a running behavior returns with a strategy of
      // its own still nests inside the active scope, as #928 pins, and that
      // nesting is indistinguishable from a rebuild by settings alone (both
      // are usually the default).  A strategy built inline per call is a new
      // object every time and keeps the old behavior; define it once.
      active.node = node;
      active.interceptorDepth = interceptorDepth;
      this.scopesEnteredThisResolve.add(active);
      return;
    }
    const scope: SupervisionScope<T> = { node, budget: new RestartBudget(node.strategy), interceptorDepth };
    this.supervisionScopes.push(scope);
    this.scopesEnteredThisResolve.add(scope);
  }

  private maybeHandleTerminalSentinel(): void {
    if (this.current.kind === 'stopped') this.context.stopSelf();
  }

  /**
   * A behavior answered `unhandled`, so the message dies at this actor.
   *
   * Wrapped here rather than left to `DeadLetterRef`: the ref would name
   * itself as the recipient, and "something, somewhere, did not handle
   * this" is not a diagnosis.  `self` is — it is the actor whose behavior
   * declined the message, which is the one fact worth recording.  The
   * sender comes from the turn being processed, matching what the
   * untyped cell records for its own unhandled paths.
   *
   * Since #1178 that wrapping is `recordUnhandled`, shared with
   * `Actor.unhandled` — one implementation for both halves of the API, and
   * the reason this path finally ticks `actor_unhandled_total` instead of
   * relying on a dead-letter counter that only moves once the store is
   * configured on.
   */
  private forwardToDeadLetters(message: T): void {
    recordUnhandled(this.system, this.self, this.constructor.name, this.sender.toNullable(), message);
  }
}

/**
 * Wrap an already-resolved behavior back into its interceptor.
 *
 * Two inners are special.  `stopped` drops the wrapper: the actor is on its way
 * out, `maybeHandleTerminalSentinel` has to see the sentinel at the top, and
 * there is nothing left to intercept anyway.  A bare `same` is a user error
 * (`intercept(Behaviors.same, …)` wraps nothing) and becomes `empty`, the same
 * reading `preStart` gives a `same` initial behavior: the actor exists and
 * drops messages, so the mistake surfaces as silence rather than as a crash.
 */
/** Whether a handler returned a promise rather than a behavior (#660). */
function isPromise<V>(value: V | Promise<V>): value is Promise<V> {
  return typeof (value as { then?: unknown } | null)?.then === 'function';
}

function wrapIntercepted<T>(interceptor: BehaviorInterceptor<T>, inner: ResolvedBehavior<T>): ConcreteBehavior<T> {
  if (inner.kind === 'stopped') return inner;
  return { kind: 'intercept', interceptor, inner: inner.kind === 'same' ? { kind: 'empty' } : inner };
}

/** How many interceptor wrappers an already-resolved behavior carries on top. */
function interceptorDepthOf<T>(behavior: ConcreteBehavior<T>): number {
  let depth = 0;
  let node: ConcreteBehavior<T> = behavior;
  while (node.kind === 'intercept') {
    depth++;
    node = node.inner;
  }
  return depth;
}

/* ---------------- Context ---------------- */

class TypedActorContextImplementation<T> implements TypedActorContext<T> {
  constructor(private readonly oo: import('../ActorContext.js').ActorContext<T>) {}
  get self(): ActorRef<T> {
    return this.oo.self;
  }
  get path(): import('../ActorPath.js').ActorPath {
    return this.oo.path;
  }
  get system(): import('../ActorSystem.js').ActorSystem {
    return this.oo.system;
  }
  get log(): import('../Logger.js').Logger {
    return this.oo.log;
  }
  setDisplayName(name: string): void {
    this.oo.setDisplayName(name);
  }

  spawn<U>(behavior: Behavior<U>, name?: string): ActorRef<U> {
    const actor = (): TypedActor<U> => new TypedActor<U>(behavior);
    return name !== undefined ? this.oo.spawn(actor, name) : this.oo.spawnAnonymous(actor);
  }

  stop(ref: ActorRef): void {
    this.oo.stop(ref);
  }
  watch(ref: ActorRef): void {
    this.oo.watch(ref);
  }
  watchWith(ref: ActorRef, message: T): void {
    this.oo.watchWith(ref, message);
  }
  unwatch(ref: ActorRef): void {
    this.oo.unwatch(ref);
  }
  get timers(): TimerScheduler<T> {
    return this.oo.timers;
  }
}

/* ---------------- StashBuffer ---------------- */

/**
 * The typed DSL's own stash.
 *
 * It keeps an array rather than delegating to `context.stash()` because the
 * OO API cannot serve either half of this contract: `stash(message)` takes an
 * arbitrary value where the cell can only park the envelope it is currently
 * handling, and the capacity is declared per `withStash` behavior where the
 * cell has one compiled-in default for the whole actor.
 *
 * The *replay*, though, is the cell's.  `self.tell` appends to the tail of the
 * user queue, so every message that arrived while the stash was filling got
 * handled before the replay did — the exact inversion stashing exists to
 * prevent (#639).  `prependUserMessages` puts them back at the head instead,
 * matching `ActorContext.unstashAll`.
 *
 * Sharing the replay means sharing its one asymmetry, which is worth saying
 * here because the buffer looks like it should be exempt: parking a bare
 * `Terminated` and unstashing it dead-letters the signal rather than handing
 * it back (#1098).  The registration is consumed by the death it describes, so
 * it is gone before the replay reaches the dispatch, and taking the envelope
 * out of the picture changes nothing about that.  A `watchWith` death is the
 * case that does round-trip, on both sides for the same reason: what the
 * behavior is handed — and therefore what gets stashed — is a protocol
 * message, which the death-watch gate has no opinion about.
 */
class StashBufferImplementation<T> implements StashBuffer<T> {
  private readonly buffer: T[] = [];
  /**
   * Per entry of {@link buffer}: whether it was stashed while the actor
   * handled an undroppable envelope, so the replay can give the marker back
   * (#1319).  A parallel array rather than wrapped entries, so `drain` keeps
   * answering the bare messages its dead-letter callers want.
   */
  private readonly undroppable: boolean[] = [];
  /**
   * Re-checks the capacity `Behaviors.withStash` already checked, because this
   * is not the only way to get here: `WithStashBehavior` is exported from
   * `src/index.ts`, so a caller may write `{ kind: 'with-stash', capacity,
   * factory }` as a literal and hand it straight to `spawnTyped` without the
   * combinator ever running.  That route reaches this constructor with an
   * unvalidated number, and the failure it admits is the silent one — an
   * unbounded buffer behind a bound `isFull` keeps reporting `false` on (#795).
   *
   * The trade this makes is worth stating, because the two throws do not
   * behave alike.  `Behaviors.withStash` rejects while the behavior is still a
   * value, on the caller's own stack, where the stack frame names the call
   * site.  This one runs inside `resolve`, which `preStart` drives — so it
   * fails the actor's *construction* instead, and `ActorCell.onCreate` turns
   * it into an `ActorInitializationError` raised to the parent.  Measured on
   * the `spawnTypedAnonymous` path: one `Actor initialization failed` error
   * carrying this message, the inner `factory` never invoked, and the cell
   * stopped for good.
   *
   * **What ends it is the supervisor's restart budget, not the shape of the
   * restart.**  This paragraph used to claim the throw "has no way to repeat",
   * on the grounds that `completeRecreate` builds a fresh instance and calls
   * `postRestart` rather than re-running `preStart`.  It does call
   * `postRestart` — and `Actor.postRestart`'s default *is* `preStart()`, so a
   * `Directive.Restart` walks straight back into this constructor and throws
   * again.  Measured: with the default strategy the blueprint is built twelve
   * times before `Restart threshold exceeded` stops the child, and with an
   * explicit `maxRetries: 5`, seven.  Exactly one line is logged across all of
   * it, because `completeRecreate`'s own catch fails to the parent without
   * logging — which is why counting that line looks like proof of no loop and
   * is not.  Terminal and bounded, then, rather than single-shot;
   * `tests/unit/typed/Behaviors.test.ts` pins the bound and the terminal
   * state, so the next reading of this does not have to be taken on trust.
   *
   * Attributed to the actor rather than to whoever wrote the bad node, which
   * is why the combinator keeps its own guard as the one users actually meet.
   */
  constructor(
    private readonly capacity: number,
    private readonly self: ActorRef<T>,
  ) {
    assertStashCapacity(capacity, 'WithStashBehavior');
  }

  stash(message: T): void {
    if (this.buffer.length >= this.capacity) throw new StashOverflowError(this.capacity);
    this.buffer.push(message);
    this.undroppable.push(this.self instanceof LocalActorRef && this.self.getCell()._handlingUndroppable());
  }

  unstashAll(): void {
    const undroppable = this.undroppable.slice();
    const drained = this.drain();
    if (drained.length === 0) return;
    // A `TypedActor`'s `self` is minted by its own cell, so this is the branch
    // that actually runs.  The `tell` fallback covers an `ActorRef` the
    // framework did not produce, where appending is at least better than
    // dropping the replay on the floor.
    if (this.self instanceof LocalActorRef) {
      this.self.getCell().prependUserMessages(drained, undroppable);
      return;
    }
    // No marker on this path: an `ActorRef` the framework did not mint has no
    // cell to ask or to hand a marker to, so a replayed lifecycle notification
    // is ordinary traffic here (#1319).
    for (const message of drained) this.self.tell(message);
  }

  /**
   * Empty the buffer and answer what it held.
   *
   * Not part of {@link StashBuffer} — it exists for `TypedActor`'s stop and
   * restart paths, which have to take the contents *away* from the buffer to
   * dead-letter them, and for `unstashAll` itself.
   */
  drain(): T[] {
    this.undroppable.length = 0;
    return this.buffer.splice(0, this.buffer.length);
  }

  get isEmpty(): boolean {
    return this.buffer.length === 0;
  }
  get isFull(): boolean {
    return this.buffer.length >= this.capacity;
  }
  get size(): number {
    return this.buffer.length;
  }
}
