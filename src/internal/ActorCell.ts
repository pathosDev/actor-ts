import type { Actor } from '../Actor.js';
import {
  type ActorContext,
  type Receive,
  type TimerScheduler,
  StashOutsideHandlerError,
  StashOverflowError,
} from '../ActorContext.js';
import {
  ThrottleOptionsValidator,
  type ThrottleOnExcess,
  type ThrottleOptions,
  type ThrottleOptionsType,
} from '../ThrottleOptions.js';
import { ActorPath, assertUserAssignableName } from '../ActorPath.js';
import { ActorRef } from '../ActorRef.js';
import type { ActorSystem } from '../ActorSystem.js';
import type { Cluster } from '../cluster/Cluster.js';
import type { EntityContext } from '../EntityContext.js';
import { LogContext, type LogContextData } from '../LogContext.js';
import type { Logger } from '../Logger.js';
import {
  ACTOR_MESSAGE_HANDLER_BUCKETS_SECONDS,
  DISPATCHER_QUEUE_DELAY_BUCKETS_SECONDS,
  MAILBOX_DEPTH_BUCKETS_MESSAGES,
  MAILBOX_WAIT_BUCKETS_SECONDS,
} from '../metrics/Constants.js';
import type { MetricsRegistry } from '../metrics/Metrics.js';
import { metricsOf } from '../metrics/MetricsExtension.js';
import { OffloadExtensionId, type OffloadRunOptions } from '../worker/OffloadPool.js';
import type { OffloadTask } from '../worker/OffloadTask.js';
import { NOOP_TRACER } from '../tracing/NoopTracer.js';
import type { Span, Tracer } from '../tracing/Tracer.js';
import type { ActorClassOrFactory } from '../Actor.js';
import type { ActorOptions } from '../ActorOptions.js';
import { actorBlueprintOf, type ActorBlueprint } from './ActorBlueprint.js';
import type { DeploymentEntry } from './Deployment.js';
import { USER_GUARDIAN_NAME } from './Guardian.js';
import type { Behavior } from '../typed/Behavior.js';
import { typedActor } from '../typed/Spawn.js';
import {
  ActorInitializationError,
  defaultStrategy,
  Directive,
  RestartBudget,
  type SupervisorStrategy,
} from '../Supervision.js';
import {
  ActorKilledError,
  ActorRestarted,
  ActorStarted,
  ActorStopped,
  DeadLetter,
  frameworkTerminated,
  isFrameworkTerminated,
  Kill,
  PoisonPill,
  ReceiveTimeout,
  Terminated,
} from '../SystemMessages.js';
import { Envelope, Mailbox, reportsDrops, type MailboxDropReason, type TimerTick } from './Mailbox.js';
import {
  describeMessagePayload,
  describeMessageType,
  ExplainRecorder,
  type CellInspection,
  type CellState,
  type DispatchObserver,
  type MessageExplain,
  type MessageOutcome,
} from './Instrumentation.js';
import { BoundedMailbox } from '../mailbox/BoundedMailbox.js';
import type { BoundedMailboxOverflow } from '../mailbox/BoundedMailboxOptions.js';
import { ControlAwareMailbox } from '../mailbox/ControlAwareMailbox.js';
import { DEFAULT_MAILBOX_OVERFLOW } from '../ActorOptions.js';
import { DEFAULT_EXPLAIN_CAPACITY } from '../util/Constants.js';
import { DEFAULT_STASH_CAPACITY, FAILURE_LOG_INTERVAL_MS, MAILBOX_HIGH_WATER_MARK } from './Constants.js';
import { LocalActorRef } from './LocalActorRef.js';
import { DisplayNameLogger } from './DisplayNameLogger.js';
import type {
  ChildTerminatedCommand,
  FailureCommand,
  ReceiveTimeoutCommand,
  RecreateCommand,
  SystemCommand,
  WatchNotifyCommand,
} from './SystemCommand.js';
import type { Cancellable } from '../Scheduler.js';
import { match } from 'ts-pattern';
import { fromNullable, type Option } from '../util/Option.js';
import { randomId } from '../util/RandomString.js';
import { TokenBucket } from '../util/TokenBucket.js';

/**
 * Key a death-watch registration by incarnation, not by address.
 *
 * `ActorPath.toString()` is the canonical *address* and deliberately omits the
 * uid — location transparency depends on it staying stable across a restart.
 * Watch bookkeeping needs the opposite: a name that is re-spawned (a restarted
 * parent recreating a named child, a router pool rebuilding its routees) must
 * be a *different* subject, or the previous incarnation's pending `Terminated`
 * is delivered against its successor and the successor is never registered at
 * all, because the address is already in the map.
 */
function watchKeyOf(ref: ActorRef): string {
  return `${ref.path.toString()}#${ref.path.uid}`;
}

/** The all-zero trace id of a span that records nothing. */
const UNSAMPLED_TRACE_ID = '0'.repeat(32);

/**
 * `context` with `span`'s trace and span id added (#995), or `context`
 * unchanged for a span that records nothing.
 */
function withSpanIds(context: LogContextData | undefined, span: Span): LogContextData | undefined {
  const { traceId, spanId } = span.context();
  if (traceId === UNSAMPLED_TRACE_ID) return context;
  return { ...context, traceId, spanId };
}

/** A behavior that hands a `Terminated` to `actor.onTerminated` (#662). */
function signalTerminated(actor: Actor<unknown>, terminated: Terminated): (message: unknown) => void | Promise<void> {
  return () => actor.onTerminated(terminated);
}

/** A behavior that calls `actor.onReceiveTimeout` (#662). */
function signalReceiveTimeout(actor: Actor<unknown>): (message: unknown) => void | Promise<void> {
  return () => actor.onReceiveTimeout();
}

/**
 * Internal runtime for a single actor.  Bridges the user-visible Actor /
 * ActorContext API with the mailbox, dispatcher and supervision machinery.
 */
export class ActorCell<TMessage = unknown> implements ActorContext<TMessage> {
  readonly self: LocalActorRef<TMessage>;
  readonly path: ActorPath;
  /**
   * Built on first use rather than at spawn.  Constructing it eagerly cost a
   * `DisplayNameLogger`, a closure and — through `withSource` — a full render
   * of the actor's path, for every actor including the ones that never log a
   * line.  The render is memoized on the path, so deferring it means an actor
   * that never logs never pays for it at all.
   */
  private _log: Logger | null = null;
  get log(): Logger {
    return this._log ??= new DisplayNameLogger(
      this.system.log.withSource(this.path.toString()),
      () => this._customDisplayName() ?? '',
    );
  }

  /**
   * Log on a lifecycle or supervision path, where the line must never decide
   * the outcome (#1749).
   *
   * `Logger` is an extension point, and even the stock ones ran user code — a
   * custom inspect, a throwing getter — while rendering.  Every lifecycle site
   * used to log a caught failure first and act on it afterwards, so a throw
   * from the report skipped the action: a `preStart` failure never reached the
   * parent and the failed instance went on handling messages, a `postStop`
   * failure left watchers without `Terminated` and `terminate()` unsettled, a
   * `preRestart` failure stopped the restart half-way.  Each site now acts
   * first and reports through here, and a report that throws is dropped: the
   * logger is the thing that just failed, so there is nowhere left to say so.
   *
   * A message that reads fields off a failure (`cause.message`) is passed as a
   * function, so that building it is guarded too: those fields are as hostile
   * as the arguments.
   */
  private _report(level: 'debug' | 'warn' | 'error', message: string | (() => string), ...args: unknown[]): void {
    try {
      this.log[level](typeof message === 'function' ? message() : message, ...args);
    } catch {
      // Lost report, kept decision — see above.
    }
  }

  /**
   * Not `readonly`, for exactly one write after the constructor's: the first
   * start of an actor that declares control messages swaps the queue built
   * here for one that can serve them, envelopes and all — see
   * {@link _adoptControlLane}.  Nothing replaces it after that, so from the
   * first message on the drain loop, the replay paths and every observer see
   * one queue for the actor's whole life, restarts included.
   */
  private mailbox: Mailbox<TMessage>;
  /**
   * Queue depth that trips the next backlog warning; doubles after each one
   * so a genuinely runaway actor escalates instead of repeating.  See
   * {@link MAILBOX_HIGH_WATER_MARK}.
   */
  private _mailboxWarnAt = MAILBOX_HIGH_WATER_MARK;
  /**
   * Drops counted before this cell had an actor instance, tallied by reason
   * and flushed once the class name is known (#745).
   *
   * `null` rather than an always-present `Map`, because the window it covers
   * is a few hundred microseconds at the start of one cell's life and the
   * overwhelming majority of cells never drop a message in it — allocating a
   * `Map` per spawn to hold nothing would be a real cost on the spawn path
   * for a case that is close to never.
   */
  private _deferredMailboxDrops: Map<MailboxDropReason, number> | null = null;
  /**
   * True once `onCreate` has run to one of its two ends.  After that a null
   * `actor` is not "the name is still coming" but "there will not be one",
   * so a drop is counted immediately rather than held for a flush that will
   * never happen.
   */
  private _actorCreationSettled = false;
  /**
   * Does this actor's mailbox want its drops dead-lettered (#773)?
   *
   * Copied out of the mailbox in {@link _wireDropReporting} rather than read
   * through it on every drop, and `false` for a mailbox that does not report
   * drops at all.  One the framework built from `withMailboxCapacity` or the
   * global default — the `ControlAwareMailbox` a declaring actor is given
   * included — has no door onto the switch and takes its policy's default,
   * which is on for `reject` alone (#919).  The door is
   * `withMailbox(() => new BoundedMailbox({ …, deadLetterDrops: true }))`.
   */
  private _deadLetterMailboxDrops = false;
  private actor: Actor<TMessage> | null = null;
  private _parent: ActorCell<unknown> | null;
  private _children = new Map<string, ActorCell<any>>();
  /**
   * A restart waiting for the outgoing instance's children to finish
   * stopping.  See {@link onRecreate} for why this cannot simply be awaited.
   */
  private _pendingRecreate: RecreateCommand | null = null;
  private _anonChildCounter = 0;

  private state: CellState = 'creating';
  private processing = false;
  private _currentSender: ActorRef | null = null;
  private behaviorStack: Array<Receive<TMessage>> = [];

  private _watchers = new Set<ActorRef>();
  private _watching = new Map<string, ActorRef>();
  /**
   * Per-registration replacement for the `Terminated` a death would otherwise
   * deliver — see {@link watchWith}.  Keyed like `_watching`, so a re-spawned
   * name is a distinct subject here too and cannot inherit the predecessor's
   * message.
   */
  private _watchWithMessages = new Map<string, TMessage>();

  /**
   * Sliding-window restart tallies of this cell's children under a
   * one-for-one strategy, **one per child name**, created on a child's first
   * failure — which for most children is never.
   *
   * Per child, because the allowance is the failing child's own (#917): it
   * used to be one tally for all of a parent's children, which made five
   * siblings that each failed once spend one `maxRetries: 2` between them —
   * and every top-level actor share the user guardian's.
   *
   * Per *name*, and kept on the parent rather than on the child's cell, so it
   * outlives a child that is stopped and spawned again under the same name.
   * On the cell it died with the child, and every re-creation bought a whole
   * new allowance: an entity the shard re-creates after its restart backoff
   * (#1437) got ten more restarts per re-creation instead of one instance per
   * wait.  An entry for a name with no live child is dropped once its window
   * holds no restart ({@link pruneRestartBudgets}); under a strategy with no
   * window (`withinTimeRangeMs: 0`) it can never empty, so it is dropped when
   * its child terminates — the alternative is a map that grows with every
   * name that ever failed.
   *
   * A {@link RestartBudget} rather than a bare timestamp array, because this
   * cell used to keep the array *and* its own arithmetic over it, and the two
   * implementations of one documented rule disagreed by one: the budget
   * refuses at `length >= maxRetries` while this granted `maxRetries + 1`.
   * `maxRetries: 5` therefore meant five restarts in the worker mesh, which
   * budgets its slot respawns through that class (#734), and six here.
   */
  private _childRestartBudgets: Map<string, RestartBudget> | null = null;

  /**
   * The one tally this cell's children share under an all-for-one strategy.
   * Shared on purpose: an all-for-one directive already restarts the group as
   * one unit, so a failure anywhere in it is a restart of all of it, and the
   * allowance counts those group restarts.
   */
  private _groupRestartBudget: RestartBudget | null = null;

  /**
   * When the parent last logged one of *this* cell's failures, on
   * `system.clock`, and how many it has held back since — the per-actor
   * throttle behind {@link FAILURE_LOG_INTERVAL_MS}.  On the cell, like
   * its restart budget, so a crash loop is throttled across the restarts
   * it consists of.
   */
  private _failureLoggedAt: number | null = null;
  private _failuresNotLogged = 0;

  private _receiveTimeoutMs = 0;
  private _receiveTimeoutHandle: Cancellable | null = null;
  /** Bumped by every clear of the receive timer — see {@link onReceiveTimeout} (#922). */
  private _receiveTimeoutGeneration = 0;

  /** Envelope currently being handed to the user — drives `context.stash()`. */
  private _currentEnvelope: Envelope<TMessage> | null = null;
  private _stashBuffer: Array<Envelope<TMessage>> = [];
  private readonly _stashCapacity: number = DEFAULT_STASH_CAPACITY;

  /** Active throttle, if any.  See `throttle()` / `cancelThrottle()`. */
  private _throttleBucket: TokenBucket | null = null;
  private _throttleOnExcess: ThrottleOnExcess = 'pause';
  /** Pending pause-mode resume, so we don't double-schedule. */
  private _throttleResumeTimer: Cancellable | null = null;

  /**
   * Recent-message recorder, `null` until `enableExplainPlan()`.
   * Its presence is also what turns on envelope timestamping, so an
   * actor nobody is inspecting pays nothing.
   */
  private _explain: ExplainRecorder | null = null;

  /**
   * Releases waiting for their message to be handed to the behavior, keyed by
   * that message — see {@link postSignalEnvelope} for what a release is and
   * when it fires (#1468).
   *
   * `null` rather than an always-present `Map`, and put back to `null` when the
   * last pending release fires, for the reason {@link _explain} is: the receive
   * path tests this field once per message, so an actor no releasing sender
   * talks to pays one null compare for it and nothing else.  An empty map left
   * behind would cost every later message a lookup for the rest of the actor's
   * life.
   *
   * Keyed by the message rather than by the envelope because the envelope is
   * not stable on its way through: the arrival stamp copies it while an explain
   * plan or metrics are on, `unstashAll` re-wraps it, and a caller's own
   * mailbox may rebuild it.  The message object is what the behavior is handed,
   * so it is the one identity every route preserves.
   */
  private _pendingReleases: Map<unknown, () => void> | null = null;

  /**
   * Tooling actor — see `ActorOptionsType.internal`.  Inherited, so a
   * DevTools websocket connection spawned under the DevTools hub counts
   * as tooling without anyone having to say so twice.
   */
  readonly _internal: boolean;

  /**
   * This cell is the `/user` guardian.
   *
   * Only ever read by a *child*, to decide {@link _applicationTree} — the
   * guardian is the framework's own actor, so it is the one cell that is the
   * top of the application's tree without being in it.
   */
  private readonly _userGuardian: boolean;

  /**
   * This cell holds an actor the **application** wrote (#862).
   *
   * The discriminator for system-wide application policy — the global
   * mailbox bound and the per-path deployment entries (#868), both there to
   * let an operator reach code they cannot edit, and neither allowed to reach
   * the framework's own actors, whose queues hold cluster invariants together.
   *
   * It was a path test (`/user` and below) until the sharded and singleton
   * populations showed that the path answers a different question: a shard
   * region is spawned under `/system`, so the entity three levels beneath it
   * is on a `/system` path while being as much the application's actor as
   * anything it spawns itself.  So the seed is provenance —
   * `ActorOptionsType.applicationOwned`, which `ClusterSharding` and
   * `ClusterSingleton` set on the class they were handed — plus the one
   * structural case that needs no marker, being a child of `/user`.
   *
   * Inherited downward from either seed: an entity's children are the
   * application's too.  A boolean and not a path walk, because
   * `ActorPath.elements()` allocates and this is decided in the constructor of
   * the framework's most-created object.  `_internal` is deliberately not the
   * discriminator — `SystemPaths` marks only the DevTools group with it, so it
   * answers a third question again.
   */
  private readonly _applicationTree: boolean;

  /**
   * Sharding identity when a `Shard` spawned this cell as an entity.
   *
   * Read off the blueprint, so it survives a restart for free — the cell
   * keeps the blueprint it was created with.  Unlike `_internal` it is deliberately
   * NOT inherited: an entity's children are not themselves entities.
   */
  private readonly _entity: EntityContext | null;

  /**
   * Display name set from outside the instance — seeded from the spawn
   * options and
   * rewritable through `setDisplayName`.  `null` means "nobody said", which
   * is what hands the question on to `Actor.displayName()`.
   */
  private _displayNameOverride: string | null;

  /**
   * Whether a failing `displayName()` has already been reported.  The hook
   * runs once per record, so without this one broken override would drown
   * the log in its own warning.  Reset on restart — a new instance earns a
   * new warning.
   */
  private _displayNameFailed = false;

  /** Per-actor timer scheduler. */
  /**
   * Lazily constructed: the scheduler allocates a `Map` of its own, and the
   * overwhelming majority of actors never set a timer.  Two of the three
   * readers only ever cancel, so they ask the field rather than the getter and
   * skip building a scheduler in order to tell it there is nothing to cancel.
   */
  private _timers: CellTimerScheduler<TMessage> | null = null;
  get timers(): TimerScheduler<TMessage> {
    return this._timers ??= new CellTimerScheduler<TMessage>(this);
  }

  /**
   * @internal Child names to stop one after another instead of all at once,
   * each fully drained before the next is asked to stop.
   *
   * Set only on the root cell, to `GUARDIAN_SHUTDOWN_ORDER`.  `null`
   * everywhere else: for an ordinary actor, stopping every child
   * concurrently is both correct and faster — siblings are peers, and
   * nothing about being a child implies an ordering.  The guardians are the
   * exception because one of them exists to serve the other.
   */
  _terminationOrder: ReadonlyArray<string> | null = null;

  /** Cursor into {@link _terminationOrder} while terminating. */
  private _terminationGroupIndex = 0;

  /**
   * User messages {@link run} handles per dispatcher turn (#409).
   *
   * Resolved once, in the constructor, rather than read per turn: the three
   * layers behind it — the spawn options, the deployment entry matching the
   * actor's path (#868), and the system's HOCON-resolved default — are all
   * fixed for the cell's lifetime, and this is read on the hot path.  The
   * blueprint outlives every restart, and the path does too, so a budget from
   * either layer survives one for free.
   */
  private readonly throughput: number;

  constructor(
    readonly system: ActorSystem,
    readonly blueprint: ActorBlueprint<TMessage>,
    parent: ActorCell<unknown> | null,
    public readonly name: string,
  ) {
    this._parent = parent;
    this._internal = blueprint.internal === true || parent?._internal === true;
    // The root is the only cell with no parent, and `/user` and `/system` are
    // its only two children — so "my parent is the root and I am called
    // `user`" identifies the user guardian exactly.  The root cell is built
    // from a literal blueprint rather than through `actorBlueprintOf`, which is
    // why this is derived from the tree and not from an option.
    this._userGuardian = parent !== null
      && parent._parent === null && name === USER_GUARDIAN_NAME;
    // The guardian itself is excluded: it is the framework's actor, and only
    // what it is asked to spawn is the application's.
    this._applicationTree = !this._userGuardian
      && (blueprint.applicationOwned === true
        || parent?._applicationTree === true
        || parent?._userGuardian === true);
    this._entity = blueprint.entity ?? null;
    this._displayNameOverride = blueprint.displayName ?? null;
    const uid = parent ? system._nextActorUid() : 0;
    this.path = parent
      ? parent.path.child(name, uid)
      : new ActorPath(name, null, system.name, uid);
    // The path first, because the per-path layer is keyed on it; looked up
    // once, here, and handed on rather than kept — nothing reads it after the
    // throughput and the queue are decided.
    const deployment = this._deploymentEntry();
    this.throughput = Math.max(1, blueprint.throughput ?? deployment?.throughput ?? system._actorThroughput);
    this.mailbox = this._createMailbox(blueprint, deployment);
    this.self = new LocalActorRef<TMessage>(this);
    this.enqueueSystem({ kind: 'create' });
  }

  /* ============================ ActorContext API ============================ */

  get sender(): Option<ActorRef> { return fromNullable(this._currentSender); }

  get parent(): Option<ActorRef> { return fromNullable(this._parent ? this._parent.self : null); }

  get children(): ReadonlyArray<ActorRef> {
    const out: ActorRef[] = [];
    for (const child of this._children.values()) out.push(child.self);
    return out;
  }

  get entity(): Option<EntityContext> { return fromNullable(this._entity); }

  /**
   * Read through to the system on every access rather than snapshotting
   * at construction: an actor can outlive the moment it was spawned in,
   * and a system that joins a cluster later (or rejoins after `leave()`)
   * must not leave already-running actors holding `None` or a dead
   * instance.
   */
  get cluster(): Option<Cluster> { return this.system.cluster; }

  setDisplayName(name: string): void {
    this._displayNameOverride = name;
  }

  /**
   * @internal What to call this actor, or `null` for "nothing beyond the
   * path".  Same precedence as `supervisorStrategy` below — an override
   * from outside the instance wins over what the instance says about
   * itself, because the spawn site (and a later `setDisplayName`) is the
   * more specific statement.
   *
   * The path is the floor, and a name equal to it collapses back to
   * `null`: the path is already the log source and already the DevTools
   * tooltip, so repeating it would be noise in both.
   *
   * Guarded here rather than at either call site, because both of them —
   * the logging path and the DevTools tick — would rather show a path
   * than propagate a user hook's failure.
   */
  _customDisplayName(): string | null {
    const name = this._displayNameOverride ?? this._displayNameFromActor();
    return name === null || name === '' || name === this.path.toString() ? null : name;
  }

  private _displayNameFromActor(): string | null {
    const actor = this.actor;
    if (actor === null) return null;
    try {
      const name = actor.displayName();
      return typeof name === 'string' ? name : null;
    } catch (e) {
      this._onDisplayNameFailed(e);
      return null;
    }
  }

  /**
   * Deliberately not through `this.log`: that logger asks the very hook
   * that just threw for its display name, so warning through it would
   * re-enter the failure it is reporting.
   */
  private _onDisplayNameFailed(error: unknown): void {
    if (this._displayNameFailed) return;
    this._displayNameFailed = true;
    this.system.log.withSource(this.path.toString())
      .warn('displayName() threw — falling back to the actor path', error);
  }

  spawn<T>(actor: ActorClassOrFactory<T>, name: string, options?: ActorOptions<T>): ActorRef<T> {
    return this._createChild(actorBlueprintOf(actor, options), name, 'caller');
  }

  spawnAnonymous<T>(actor: ActorClassOrFactory<T>, options?: ActorOptions<T>): ActorRef<T> {
    return this._createChild(actorBlueprintOf(actor, options), this._anonymousChildName(), 'generated');
  }

  /**
   * @internal `spawnAnonymous` in two halves, for a child that may be created
   * on another node: the name first, so the parallelism extension can settle
   * a ref's path before the worker has heard of it, and the local spawn under
   * that name — with the `generated` source, since it carries the reserved
   * prefix — when the placement stays here after all.
   */
  _nextAnonymousName(): string { return this._anonymousChildName(); }

  /** @internal See {@link _nextAnonymousName}. */
  _spawnWithGeneratedName<T>(actor: ActorClassOrFactory<T>, name: string, options?: ActorOptions<T>): ActorRef<T> {
    return this._createChild(actorBlueprintOf(actor, options), name, 'generated');
  }

  spawnTyped<T>(behavior: Behavior<T>, name: string): ActorRef<T> {
    return this._createChild(actorBlueprintOf(typedActor<T>(behavior)), name, 'caller');
  }

  spawnTypedAnonymous<T>(behavior: Behavior<T>): ActorRef<T> {
    return this._createChild(
      actorBlueprintOf(typedActor<T>(behavior)), this._anonymousChildName(), 'generated',
    );
  }

  /**
   * @internal Name a child spawned without one.
   *
   * Was a bare `$${++counter}`.  That made `/user/$1` the first anonymous actor
   * of every run — and a path is an address, so anything that can render one can
   * send to it.  The random half closes that; the counter half stays because it
   * is the only thing keeping spawn order legible in a log line or a DevTools
   * row.
   *
   * Uniqueness only has to hold among one parent's live children, and that
   * includes across a restart: children are not stopped there (`Actor.preRestart`
   * only calls `postStop`), so `preStart` spawns again while the previous
   * incarnation's anonymous children are still in the child map.  The counter
   * survives with the cell and rules that out on its own; the random half is
   * belt-and-braces.
   *
   * The `exists` check (#1146) makes that argument checked rather than reasoned.
   * The counter is still what carries the guarantee, and the child map is the
   * very thing `_createChild` throws over one line later — so drawing against it
   * here costs one `Map.has` and turns a name clash from a crash the caller
   * cannot act on into an event that cannot happen.
   */
  private _anonymousChildName(): string {
    const prefix = `$anonymous-${++this._anonChildCounter}-`;
    return prefix + randomId(12, (suffix) => this._children.has(prefix + suffix));
  }

  /**
   * @internal — single child-creation path shared by spawn / spawnAnonymous.
   *
   * `nameSource` is spelled out at every call rather than defaulted, because it
   * decides whether the reserved-prefix rule applies: a name the caller chose
   * has to clear {@link assertUserAssignableName}, a name `_anonymousChildName`
   * produced is exactly what that rule reserves.  Making it a required argument
   * means a future spawn variant cannot quietly inherit the wrong answer.
   */
  private _createChild<T>(
    blueprint: ActorBlueprint<T>,
    name: string,
    nameSource: 'caller' | 'generated',
  ): ActorRef<T> {
    if (nameSource === 'caller') assertUserAssignableName(name, this.path);
    if (this.state === 'terminated' || this.state === 'terminating') {
      throw new Error(`Cannot spawn children from terminated actor ${this.path}`);
    }
    if (this._children.has(name)) {
      throw new Error(`Child name '${name}' is not unique under ${this.path}`);
    }
    const cell = new ActorCell<T>(this.system, blueprint, this as unknown as ActorCell<unknown>, name);
    this._children.set(name, cell);
    return cell.self;
  }

  child(name: string): Option<ActorRef> {
    const child = this._children.get(name);
    return fromNullable(child ? child.self : null);
  }

  /** @internal — used by ActorSelection to walk down the tree. */
  _findChildCell(name: string): ActorCell<unknown> | null {
    return this._children.get(name) ?? null;
  }

  /**
   * @internal Pending user messages, without building a whole snapshot.
   *
   * `_inspect()` already reports this number, but it allocates a full
   * `CellInspection` to do so — far too much for `smallestMailboxStrategy`,
   * which reads the depth of every routee on every routed message.  This is
   * the cheap read; `_inspect` reuses it so the two cannot drift apart.
   *
   * Deliberately *not* lifted onto `ActorRef` or `ActorContext`: mailbox depth
   * is a property of the runtime's queueing, and a public accessor would turn
   * it into a permanent API promise about a number callers would branch on.
   * Only code that lives inside the framework may look.
   */
  get mailboxSize(): number { return this.mailbox.size; }

  /**
   * @internal Has this cell run out of work it could still make progress on?
   *
   * The per-cell half of `ActorSystem.awaitQuiescence`, which is how a
   * draining `terminate()` decides that the application is finished (#663).
   *
   * Two terms, and the second one is the interesting one.  `processing` covers
   * the turn that is already in flight — it is set synchronously by
   * {@link schedule}, at `tell` time, so there is no window in which a message
   * has been handed over but neither sender nor receiver looks busy; that is
   * what makes the drain transitive across a ping-pong without any extra
   * bookkeeping.  {@link hasDispatchableWork} then answers for the queue, and
   * reusing it rather than asking `mailbox.hasUserMessages()` is deliberate:
   * it already encodes the two ways a queue can be *parked* rather than
   * pending.  A throttle-paused actor (#83) reports only its system queue, and
   * a suspended mailbox hides its user queue.  Neither will drain on its own
   * within any budget worth waiting for — a `qps: 10` bucket means shutdown
   * would run at ten messages a second — so the drain treats both as done and
   * lets the ordinary teardown dead-letter what is left.
   */
  _isQuiescent(): boolean {
    return !this.processing && !this.hasDispatchableWork();
  }

  /**
   * @internal Describe this cell for introspection tooling.
   *
   * A snapshot of what a debugger wants to show, taken from fields that
   * are otherwise private.  Deliberately separate from the public
   * `children` / `stashSize` accessors: those are the actor-facing API
   * and should not grow diagnostic surface.
   */
  _inspect(): CellInspection {
    return {
      path: this.path.toString(),
      // From the path, not `_parent`: a terminated cell lets go of its parent
      // (#1171) while it can still sit in that parent's name table, and
      // DevTools' free-name check reads exactly that table through here.
      parentPath: this.path.parent?.toString() ?? null,
      name: this.path.name,
      className: this.actor?.constructor.name ?? '?',
      displayName: this._customDisplayName(),
      cellState: this.state,
      mailboxSize: this.mailboxSize,
      stashSize: this._stashBuffer.length,
      suspended: this.mailbox.suspended,
      dispatcher: this.blueprint.dispatcher?.id ?? null,
      childCount: this._children.size,
      internal: this._internal,
    };
  }

  enableExplainPlan(options: { readonly capacity?: number } = {}): void {
    this._enableExplain(options.capacity ?? DEFAULT_EXPLAIN_CAPACITY);
  }

  disableExplainPlan(): void {
    this._disableExplain();
  }

  explainPlan(): ReadonlyArray<MessageExplain> {
    return this._explainEntries();
  }

  /**
   * @internal Start recording recent message handlings.  Re-enabling
   * with a different capacity starts a fresh ring.
   */
  _enableExplain(capacity: number): void {
    if (this._explain !== null && this._explain.capacity === capacity) return;
    this._explain = new ExplainRecorder(capacity);
  }

  /** @internal Stop recording and discard what was recorded. */
  _disableExplain(): void {
    this._explain = null;
  }

  /** @internal Recorded handlings, oldest first; empty when disabled. */
  _explainEntries(): ReadonlyArray<MessageExplain> {
    return this._explain?.snapshot() ?? [];
  }

  /** @internal Ring capacity, or `0` when recording is off. */
  _explainCapacity(): number {
    return this._explain?.capacity ?? 0;
  }

  /** @internal Report one completed handling to a running profiler. */
  private _observeDispatch(
    observer: DispatchObserver,
    env: Envelope<TMessage>,
    handleTimeMs: number,
    failure: Error | null,
  ): void {
    observer.onMessageProcessed({
      actorPath: this.path.toString(),
      className: this.actor?.constructor.name ?? '?',
      messageType: describeMessageType(env.message),
      handleTimeMs,
      outcome: failure !== null
        ? 'error'
        : this._currentEnvelope === null ? 'stashed' : 'ok',
    });
  }

  /** @internal Fold one completed handling into the ring. */
  private _recordExplain(
    env: Envelope<TMessage>,
    startedAtMs: number,
    handleTimeMs: number,
    failure: Error | null,
    span: Span | null,
  ): void {
    // `stash()` nulls the current envelope to mark the message as owned
    // by the stash — which is exactly how a stashed handling is told
    // apart from one that simply returned.
    const outcome: MessageOutcome = failure !== null
      ? 'error'
      : this._currentEnvelope === null ? 'stashed' : 'ok';
    this._explain?.record({
      atMs: startedAtMs,
      messageType: describeMessageType(env.message),
      senderPath: env.sender?.path.toString() ?? null,
      mailboxWaitMs: env.enqueuedAtMs === undefined ? null : startedAtMs - env.enqueuedAtMs,
      handleTimeMs,
      outcome,
      errorMessage: failure?.message ?? null,
      spanId: span?.context().spanId ?? null,
    });
  }

  /**
   * @internal The actor instance, or `null` before creation.
   *
   * For introspection that has to ask what KIND of actor this is —
   * the time-travel panel derives a replay fold from a live
   * `PersistentActor` this way.  Callers must not retain it: the
   * instance is replaced on every restart.
   */
  _actorForInspection(): Actor<TMessage> | null {
    return this.actor;
  }

  /**
   * @internal Iterate the child cells.
   *
   * `children` returns refs, which cannot be walked further — a tree
   * view needs the cells.  Callers must not retain them: a cell
   * outlives its usefulness the moment the actor terminates.
   */
  _eachChildCell(visit: (child: ActorCell<unknown>) => void): void {
    for (const child of this._children.values()) visit(child);
  }

  actorSelection(path: string): import('../ActorSelection.js').ActorSelection {
    return this.system.actorSelection(path);
  }

  stop(ref: ActorRef): void {
    ref.tell(PoisonPill.instance as unknown as never);
  }

  stopSelf(): void {
    this.enqueueSystem({ kind: 'terminate' });
  }

  watch(ref: ActorRef): ActorRef {
    const key = watchKeyOf(ref);
    // Last call wins, so watching plainly after a `watchWith` really does go
    // back to `Terminated` rather than silently keeping the older intent.
    this._watchWithMessages.delete(key);
    return this.registerWatch(ref, key);
  }

  watchWith(ref: ActorRef, message: TMessage): ActorRef {
    const key = watchKeyOf(ref);
    // Recorded before the registration, because `_addWatcher` on an
    // already-dead target answers immediately: the `Terminated` it enqueues
    // has to find the replacement already in place.
    this._watchWithMessages.set(key, message);
    return this.registerWatch(ref, key);
  }

  /**
   * The half `watch` and `watchWith` share: record the subject and, for a
   * local target, tell its cell to notify us.  Re-registering an existing
   * watch is deliberately a no-op here — only the message differs between the
   * two entry points, and each has already written it.
   */
  private registerWatch(ref: ActorRef, key: string): ActorRef {
    if (this._watching.has(key)) return ref;
    this._watching.set(key, ref);
    if (ref instanceof LocalActorRef) {
      ref.getCell()._addWatcher(this.self);
      return ref;
    }
    // Not a cell on this node.  A clustered system hands the watch to its
    // remote watcher, which sends it to the node the ref names and turns the
    // answer into a `watchNotify` on this cell (#918).  Anything else — a
    // remote ref on a system that never joined a cluster, or a ref shape the
    // framework does not know how to watch — is said out loud: the old
    // behaviour was to record the subject and never notify, which is the one
    // outcome worse than refusing.
    const remoteWatcher = this.system.cluster.map((cluster) => cluster._remoteWatcher);
    const accepted = remoteWatcher.isSome() && remoteWatcher.value.watch(this.self, ref);
    if (!accepted) {
      this.log.warn(
        `watch(${ref.path}) cannot deliver Terminated: `
        + (remoteWatcher.isSome()
          ? 'the ref is neither a local actor nor a remote actor ref'
          : 'the ref is not local and this system has not joined a cluster'),
      );
    }
    return ref;
  }

  unwatch(ref: ActorRef): ActorRef {
    const key = watchKeyOf(ref);
    this._watchWithMessages.delete(key);
    if (!this._watching.delete(key)) return ref;
    if (ref instanceof LocalActorRef) {
      ref.getCell()._removeWatcher(this.self);
      return ref;
    }
    this.system.cluster.forEach((cluster) => cluster._remoteWatcher.unwatch(this.self, ref));
    return ref;
  }

  become(behavior: Receive<TMessage>, discardOld: boolean = true): void {
    if (discardOld && this.behaviorStack.length > 0) {
      this.behaviorStack[this.behaviorStack.length - 1] = behavior;
    } else {
      this.behaviorStack.push(behavior);
    }
  }

  unbecome(): void {
    if (this.behaviorStack.length > 1) this.behaviorStack.pop();
  }

  setReceiveTimeout(ms: number): void {
    this._receiveTimeoutMs = ms;
    this._resetReceiveTimer();
  }

  cancelReceiveTimeout(): void {
    this._receiveTimeoutMs = 0;
    this._clearReceiveTimer();
  }

  /* -------------------------------- Stash ---------------------------------- */

  stash(): void {
    if (!this._currentEnvelope) throw new StashOutsideHandlerError();
    if (this._stashBuffer.length >= this._stashCapacity) {
      throw new StashOverflowError(this._stashCapacity);
    }
    this._stashBuffer.push(this._currentEnvelope);
    // Mark the message as consumed — it is now owned by the stash, not the
    // behavior — so subsequent re-throws / errors don't double-stash it.
    this._currentEnvelope = null;
  }

  unstashAll(): void {
    if (this._stashBuffer.length === 0) return;
    const drained = this._stashBuffer;
    this._stashBuffer = [];
    // Prepend so stashed messages come out before anything currently queued,
    // preserving the original stash order.
    //
    // Marked as replayed on the way back in.  The stamp stays untouched — the
    // explain plan wants the whole arrival-to-handling span — but
    // `actor_mailbox_wait_seconds` has to be able to tell this population
    // apart, because that span includes stash residency the actor chose and
    // the aggregate has no outcome column to explain it with (see
    // `Envelope.replayed`).  Copying here rather than at `stash()` keeps the
    // marker at the moment it becomes true; either way it is a cold batch
    // path, not the per-message one.
    try {
      this.mailbox.prependUser(drained.map((env) => ({ ...env, replayed: true })));
    } catch (cause) {
      // A bounded mailbox may now refuse the replay — `reject` throws
      // `MailboxFullError` rather than admitting a batch that does not fit,
      // and it refuses the batch whole (#772).  So every envelope is still
      // the stash's to account for, and the buffer goes back before the error
      // travels on: the local would otherwise go out of scope with the throw
      // and `reject`, the policy chosen precisely so nothing is lost
      // silently, would be the one losing a whole stash.  Restored unmarked,
      // because none of them re-entered the queue.
      //
      // What happens next is ordinary supervision — the throw surfaces inside
      // the handler that called `unstashAll()` — and `deadLetterStash` covers
      // the restart and stop paths from there.
      this._stashBuffer = drained;
      throw cause;
    }
    this.schedule();
  }

  get stashSize(): number { return this._stashBuffer.length; }

  /**
   * @internal The replay half of {@link unstashAll}, without the buffer half.
   *
   * The typed DSL's `Behaviors.withStash` cannot use `_stashBuffer`: its
   * capacity is declared per behavior where the cell's is one compiled-in
   * default for the whole actor, and `StashBuffer.stash(message)` parks an
   * arbitrary value where {@link stash} can only park the envelope currently
   * being handled.  So it keeps its own buffer — but the *replay* has to be
   * this one, or a stashed message loses its place to every message that
   * arrived after it was parked (#639).
   *
   * A terminated cell dead-letters instead of queueing, exactly as
   * {@link postUserMessage} does: prepending into a mailbox nobody will drain
   * again is a silent drop.
   *
   * The envelopes carry no sender — the typed buffer holds bare messages, so
   * there is none to carry — and no `enqueuedAtMs`, which matches
   * {@link unstashAll}: a replayed message is not re-stamped, so an explain
   * plan reports its mailbox wait as unknown rather than as a fresh arrival.
   *
   * `undroppable[i]` re-stamps the i-th envelope with the marker the exempt
   * door gave the one it was stashed from (#1319).  The typed buffer keeps
   * bare messages, so without it a lifecycle notification parked through
   * `Behaviors.withStash` came back droppable — at the head of the queue,
   * the first entry a `drop-head` overflow evicts.  See
   * {@link _handlingUndroppable} for how the buffer learns it.
   *
   * A bounded mailbox may refuse the batch (#772), and this path answers that
   * differently from {@link unstashAll} because it owns nothing: the typed
   * `StashBuffer` has already emptied itself by the time it calls here, and
   * the cell cannot put messages back into a buffer that is not its own.
   * Dead-lettering them is what is left, and it is what this method already
   * does for a terminated cell — the caller still learns from the throw, and
   * the messages are visible instead of gone.
   */
  /**
   * @internal Whether the envelope being handled right now carries the
   * undroppable marker — for the typed `StashBuffer`, which parks bare
   * messages and has to remember the marker itself (#1319).
   *
   * Asked of the envelope, not the message, on purpose: under `watchWith` the
   * behavior is handed the watcher's own protocol message while the envelope
   * still holds the `Terminated` the door marked, so no test of the message
   * could tell a death notification from ordinary traffic — "the door, not
   * the message".  A behavior that stashes some other value while handling a
   * lifecycle notification marks that value too; the cost of that is one more
   * message no policy can shed, the cost of the alternative a blinded watcher.
   */
  _handlingUndroppable(): boolean {
    return this._currentEnvelope?.undroppable === true;
  }

  prependUserMessages(messages: ReadonlyArray<TMessage>, undroppable?: ReadonlyArray<boolean>): void {
    if (messages.length === 0) return;
    if (this.state === 'terminated') {
      this.deadLetterMessages(messages);
      return;
    }
    try {
      this.mailbox.prependUser(messages.map((message, index) => (undroppable?.[index] === true
        ? { message, sender: null, undroppable: true }
        : { message, sender: null })));
    } catch (cause) {
      this.deadLetterMessages(messages);
      throw cause;
    }
    this.schedule();
  }

  /** Every message to dead letters, from this actor, with no sender to name. */
  private deadLetterMessages(messages: ReadonlyArray<TMessage>): void {
    for (const message of messages) {
      this.system.deadLetters.tell(new DeadLetter(message, null, this.self));
    }
  }

  /**
   * Send whatever the stash still holds to dead letters.
   *
   * The mailbox is drained on termination, but the stash is a separate
   * buffer, so anything parked there used to vanish without a trace on
   * both the stop and the restart path.  That is the worst shape a lost
   * message can take: a stashed message arrived *earlier* than everything
   * still queued — it is the one the sender is most likely waiting on —
   * and "I told an actor and nothing happened, anywhere" is unfalsifiable
   * from the outside.  Dead-lettering costs nothing and makes it visible.
   *
   * Drained before the mailbox on the stop path, so the dead-letter
   * stream keeps arrival order.
   */
  private deadLetterStash(): void {
    if (this._stashBuffer.length === 0) return;
    const drained = this._stashBuffer;
    this._stashBuffer = [];
    for (const env of drained) {
      this.system.deadLetters.tell(new DeadLetter(env.message, env.sender, this.self));
    }
  }

  /**
   * Dead-letter every user message still queued.  Twice on the stop path:
   * behind the stash, in arrival order, and again after the state flip, for
   * what a dead-letter callback told this cell from inside the first pass.
   * Without the second pass that message was neither handled nor
   * dead-lettered, the one outcome dead letters exist to rule out.
   */
  private deadLetterQueuedMessages(): void {
    for (const env of this.mailbox.drainUser()) {
      this.system.deadLetters.tell(new DeadLetter(env.message, env.sender, this.self));
    }
  }

  /* ------------------------- Rate limiting (#83) ------------------------ */

  offload<TArgs extends readonly unknown[], TResult>(
    task: OffloadTask<TArgs, TResult>,
    args: TArgs,
    options?: OffloadRunOptions,
  ): Promise<TResult> {
    return this.system.extension(OffloadExtensionId).pool.run(task, args, options);
  }

  throttle(options: ThrottleOptions): void {
    // A builder and a plain object are interchangeable here (a builder is
    // structurally its own set fields), so read the argument directly.
    const settings = options as ThrottleOptionsType;
    new ThrottleOptionsValidator().validate(settings);
    // `qps: Infinity` is documented as "remove the limiter" — there is no
    // bucket to build for an unlimited rate, so route it through the same
    // clear path as cancelThrottle().  (TokenBucket still rejects non-finite
    // qps by design; unlimited is the absence of a bucket, not an infinite
    // one.)
    if (settings.qps === Infinity) {
      this.cancelThrottle();
      return;
    }
    this._throttleBucket = new TokenBucket({
      qps: settings.qps,
      burst: settings.burst,
      clock: settings.clock,
    });
    this._throttleOnExcess = settings.onExcess ?? 'pause';
    // Switching configs invalidates any pending pause-resume timer
    // (the new bucket may already have tokens) — let the next run()
    // make a fresh decision.
    this._throttleResumeTimer?.cancel();
    this._throttleResumeTimer = null;
    // If the actor was paused before, kick the pump so it re-evaluates
    // against the new (potentially looser) limit.
    if (this.state === 'running' && this.mailbox.hasMessages()) {
      this.schedule();
    }
  }

  cancelThrottle(): void {
    this._throttleBucket = null;
    this._throttleResumeTimer?.cancel();
    this._throttleResumeTimer = null;
    if (this.state === 'running' && this.mailbox.hasMessages()) {
      this.schedule();
    }
  }

  /**
   * Decide what to do with a user message dequeued while the throttle
   * bucket is empty.  Returns `true` if the message was disposed of
   * (drop / re-queued for pause), `false` only as a defensive fallback
   * if state is already terminal.
   */
  private handleThrottleExcess(env: Envelope<TMessage>): boolean {
    if (!this._throttleBucket) return false; // can't happen in practice
    if (this._throttleOnExcess === 'drop') {
      this.log.debug(
        `actor throttle: bucket empty in 'drop' mode — discarding message`,
        { message: env.message },
      );
      return true;
    }
    // 'pause' mode — put the message back at the head of the mailbox
    // and schedule a resume tick when tokens are due.  While the timer
    // is armed `hasDispatchableWork` reports the user queue as parked,
    // so no turn is dispatched for it until the timer clears the handle
    // (#1167).  System commands still get their turn; one of those will
    // re-dequeue and re-park this message, which is why the prepend
    // above and the already-armed check below both have to be idempotent.
    //
    // This is a re-park, not an arrival, and a bounded mailbox costs it
    // nothing even though `prependUser` now consults the bound (#772): the
    // envelope came out of this very queue a few statements ago and nothing
    // ran in between, so the queue is one below wherever it was and the
    // capacity check has room by construction.  The one state where it does
    // not is a queue already over its ceiling — only `enqueueSignal` puts it
    // there — and a bound that then sheds one message, or refuses under
    // `reject`, is doing its job rather than inventing a drop here.  A refusal
    // arrives as a dispatcher error, which `runReported` already answers for.
    this.mailbox.prependUser([env]);
    if (this._throttleResumeTimer) return true; // already armed
    const waitMs = Math.max(1, this._throttleBucket.timeUntilNext(1));
    this._throttleResumeTimer = this.system.scheduler.scheduleOnceFunction(
      waitMs, () => {
        this._throttleResumeTimer = null;
        if (this.state === 'running' && this.mailbox.hasMessages()) {
          this.schedule();
        }
      },
    );
    return true;
  }

  /* ============================== Internal API ============================== */

  /** @internal */ isTerminated(): boolean { return this.state === 'terminated'; }
  /**
   * @internal — terminated, or on the way there.
   *
   * The distinction from {@link isTerminated} is the whole point: a cell that
   * has accepted its `PoisonPill` but has not finished stopping still enqueues
   * what it is handed, and then dead-letters it from the termination drain.  So
   * "will this actor still do work?" is answered by this predicate, not by that
   * one — anything routing or balancing on liveness wants this.
   */
  isStopping(): boolean { return this.state === 'terminated' || this.state === 'terminating'; }

  /**
   * @internal — test-only seam exposing the underlying mailbox so
   * regression tests can assert the concrete type (e.g. #310 default
   * is `BoundedMailbox`).  NOT for production use — the mailbox
   * surface is private by design.
   */
  _mailboxForTest(): Mailbox<TMessage> { return this.mailbox; }

  /**
   * @internal — test-only seam exposing the releases held for queued signals,
   * so regression tests can assert the cell lets go of them (#1468).  `null`
   * is "none held", which is also the receive path's cheap case.  NOT for
   * production use.
   */
  _pendingReleasesForTest(): ReadonlyMap<unknown, () => void> | null { return this._pendingReleases; }

  /**
   * The one door every user message goes through on its way into the queue.
   *
   * Single seam so the high-water check cannot be forgotten by a future
   * caller, and so the check stays out of `Mailbox` itself: the base class
   * imports only types today, and giving it a callback would mean giving it
   * an options family — a structural change to the framework's most
   * fundamental primitive, made in passing.  The cell already owns a logger,
   * a path and the enqueue funnel, so it is the cheaper place by every
   * measure.  Being the one door is also what makes it the right home for
   * the arrival stamp, for the reasons the body gives.
   *
   * Cost on the uninstrumented path is two field reads, one getter and two
   * compares — still less than the `BoundedMailbox.enqueue` bound check that
   * used to run here by default.
   *
   * `exemptFromBound` picks the mailbox door: `enqueueSignal` instead of
   * `enqueue`, for the one envelope class no load-shedding policy may discard
   * (see {@link Envelope.undroppable}).  A parameter rather than a second seam
   * so the stamp, the backlog warning and the `schedule()` still cannot be
   * forgotten for it — those apply to a `Terminated` exactly as they do to
   * anything else.
   */
  private _enqueueUser(env: Envelope<TMessage>, exemptFromBound: boolean = false): void {
    // Attach the arrival stamp here rather than at the two `post*` doors, so
    // there is exactly one answer to "when did this message arrive" — and so
    // the replay paths keep getting it right by construction: `unstashAll`
    // and `prependUserMessages` reach the queue through `mailbox.prependUser`
    // and never pass this way, which is what lets a replayed message keep
    // (or lack) the stamp it already has.
    //
    // Gated on a reader existing rather than unconditional, and the gate is
    // written so the uninstrumented path touches as little as possible: two
    // loads that both fail, and no clock read, no copy.  #411 measured
    // exactly these off the receive path for systems that instrument
    // nothing, which is the default, and an unconditional `Date.now()` here
    // cost ~7 % of ask throughput when it was tried.  The `enqueuedAtMs`
    // check sits *inside* the gate rather than in front of it for the same
    // reason — it only matters once something is reading stamps.
    //
    // A message already queued when metrics are switched on keeps its
    // missing stamp and is simply left out of the histogram: the same
    // transient the explain plan has always had, self-correcting within one
    // drain, and honest where inventing a wait would not be.
    let stamped = env;
    if (this._explain !== null || this.system._metricsRegistry !== null) {
      if (env.enqueuedAtMs === undefined) stamped = { ...env, enqueuedAtMs: Date.now() };
    }
    if (exemptFromBound) this.mailbox.enqueueSignal(stamped);
    else this.mailbox.enqueue(stamped);
    if (this.mailbox.size >= this._mailboxWarnAt) this._onMailboxHighWaterMark();
    this.schedule();
  }

  /** @internal */
  postUserMessage(message: TMessage, sender: ActorRef | null): void {
    if (this.state === 'terminated') {
      this.system.deadLetters.tell(new DeadLetter(message, sender, this.self));
      return;
    }
    this._enqueueUser({ message, sender });
  }

  /**
   * @internal — like `postUserMessage` but takes a pre-built envelope
   * so callers can attach extras like `context` (the MDC snapshot) or
   * trace state without a wider signature.  `LocalActorRef.tell` uses
   * this so the MDC captured at tell-time travels with the message.
   */
  postUserEnvelope(env: Envelope<TMessage>): void {
    if (this.state === 'terminated') {
      this.system.deadLetters.tell(new DeadLetter(env.message, env.sender, this.self));
      return;
    }
    // On the sender's stack, before the envelope is queued: a `fail` mode
    // throws out of the `tell` itself, which is the only place the caller
    // can still be told (#1386).  `null` — the default — is one comparison.
    if (this.system._messageBoundary !== null) this.system._messageBoundary.check(env.message, this.path);
    this._enqueueUser(env);
  }

  /**
   * @internal — the door a framework lifecycle notification comes through, as
   * opposed to the `postUserEnvelope` every `tell` uses.
   *
   * Same lane, same position: the envelope goes wherever this actor's mailbox
   * type puts any user message — the tail, on a FIFO queue — and reaches
   * `onReceive` like any other message, which is what keeps the ordering
   * death-watch documents: everything told to this actor before the watched
   * one died is handled first, then the notification.  The position is the
   * mailbox type's to decide, never the door's (#1431): a `ControlAwareMailbox`
   * whose predicate classes the envelope as control hands it over ahead of
   * the queue, exactly as it would the same message told.  What the door
   * changes is that no bound may discard it (#729); see
   * {@link Envelope.undroppable}.
   *
   * The marker is stamped here rather than by the caller so there is one
   * answer to "which envelopes are exempt", and so a future notification
   * cannot be added that takes the exempt door without the marker the eviction
   * side reads.
   *
   * A terminated recipient still dead-letters, exactly as `postUserEnvelope`
   * does.  That is the honest outcome — there is no actor left to tell — and it
   * is observable, which is the whole difference from the eviction this
   * replaces.
   *
   * **A `release` is how a sender learns that its message was handed over
   * (#1468).**  A sender that coalesces — keeping at most one message per
   * recipient queued and overwriting it in place while it waits, so that the
   * recipient's own mailbox paces what it is told — has to know the moment the
   * queued message stops being its to change, because from then on the next
   * change has to become a fresh message.  `tell` cannot say when that is: it
   * only enqueues.  Releasing on a read of the message's value instead would
   * wedge the sender, silently, behind any recipient that never reads it.
   *
   * It fires exactly once, synchronously, in the recipient's turn, immediately
   * before the behavior is handed the message — ahead of the handler, so a
   * handler that throws or rejects cannot skip it.  A replay of the message
   * after `stash()` / `unstashAll()` is not a second hand-over and fires
   * nothing.  It never fires for an envelope that is not handed over: one
   * dead-lettered here because the recipient had already terminated, one still
   * queued when the recipient terminated, one the cell refuses at dispatch, and
   * a post the mailbox refused, which throws here, on the sender's stack.  The
   * cell lets go of the callback on every one of those paths, and holds nothing
   * at all while no release is pending (see {@link _pendingReleases}).
   *
   * Synchronous because anything later loses data.  A release delivered as a
   * message back to the sender would reach it some time after the hand-over,
   * and a change the sender merged in that window would land in the message
   * the recipient already holds — read or not, that value is gone.  Run on this
   * side of the hand-over, the release is done before the behavior can observe
   * the message, so every change after it becomes a fresh message.  It is the
   * sender's code on the recipient's turn, so it must stay short, and a throw
   * from it is logged rather than charged to the recipient.
   *
   * Held by the message object, so one message carries at most one release:
   * posting an object that is still waiting on its release throws rather than
   * replacing the first, which would leave that sender waiting for a call that
   * never comes.  Post a fresh object per release.
   *
   * None of this changes the envelope.  This door stamps
   * {@link Envelope.undroppable} with or without a release, and it is still the
   * only place that does.  One sender passes a release:
   * `DistributedData.offerToSubscriber`, whose release empties the
   * latest-value slot of the subscriber it posts to, so the next change becomes
   * a fresh notification (#1468).
   */
  postSignalEnvelope(env: Envelope<TMessage>, release?: () => void): void {
    if (this.state === 'terminated') {
      this.system.deadLetters.tell(new DeadLetter(env.message, env.sender, this.self));
      return;
    }
    // Held before the enqueue rather than after it: a third-party `Dispatcher`
    // may run the turn synchronously inside `_enqueueUser`, and the hand-over
    // has to find the release already there.
    if (release !== undefined) this._holdRelease(env.message, release);
    try {
      this._enqueueUser({ ...env, undroppable: true }, true);
    } catch (cause) {
      // Refused, so never handed over: nothing will ever fire this release.
      if (release !== undefined) this._takeRelease(env.message);
      throw cause;
    }
  }

  /** Hold `release` until `message` is handed over — see {@link postSignalEnvelope}. */
  private _holdRelease(message: TMessage, release: () => void): void {
    const releases = this._pendingReleases ??= new Map<unknown, () => void>();
    if (releases.has(message)) {
      throw new Error(
        `${this.path}: this message is already waiting on a release — post a fresh message object per release`,
      );
    }
    releases.set(message, release);
  }

  /**
   * Remove and return the release held for `message`, if there is one.
   *
   * Puts the map back to `null` once it is empty: that, and not merely an empty
   * map, is what returns the receive path to its single null compare.
   */
  private _takeRelease(message: TMessage): (() => void) | undefined {
    const releases = this._pendingReleases;
    if (releases === null) return undefined;
    const release = releases.get(message);
    if (release === undefined) return undefined;
    releases.delete(message);
    if (releases.size === 0) this._pendingReleases = null;
    return release;
  }

  /**
   * Fire the release held for `message` as the behavior is about to be handed
   * it.
   *
   * Taken out of the map before it runs, so a release that posts again — the
   * same object included — finds nothing pending.  A throw is the sender's
   * defect rather than the recipient's: it is logged and the hand-over goes
   * ahead, because charging it to the recipient would restart an actor for
   * code it does not own and lose the message besides.
   */
  private _releaseBeforeHandOver(message: TMessage): void {
    const release = this._takeRelease(message);
    if (release === undefined) return;
    try {
      release();
    } catch (e) {
      this._report(
        'error',
        `a release for ${describeMessageType(message)} threw — the message is handed over regardless`,
        e,
      );
    }
  }

  /** @internal */
  enqueueSystem(command: SystemCommand, sender: ActorRef | null = null): void {
    this.mailbox.enqueueSystem({ message: command, sender });
    this.schedule();
  }

  /** @internal */
  _addWatcher(watcher: ActorRef): void {
    if (this.state === 'terminated') {
      this._notifyWatcher(watcher, frameworkTerminated(this.self));
      return;
    }
    this._watchers.add(watcher);
  }

  /** @internal */
  _removeWatcher(watcher: ActorRef): void {
    this._watchers.delete(watcher);
  }

  /**
   * Hand one watcher its death notification, and let nothing about that
   * watcher's queue affect this actor's teardown.
   *
   * Two things happen here that a plain `watcher.tell(...)` did not do (#729).
   *
   * A **local** watcher is reached through {@link postSignalEnvelope} rather
   * than through `tell`, so the notification is exempt from that watcher's
   * mailbox bound.  It went through `LocalActorRef.tell` before, which is the
   * ordinary user funnel, so a bounded watcher's overflow policy decided the
   * fate of a message the framework had promised to deliver and would never
   * send again.  Anything else ref-shaped — a remote ref, or the mailbox-less
   * `TerminationWatcher` that `gracefulStop` registers — keeps its plain
   * `tell`, because there is no cell and no queue to be exempt from.
   *
   * And the send is **guarded**, because `tell` into an arbitrary ref can
   * throw: the `reject` overflow policy raised `MailboxFullError` on this
   * stack, and a remote transport or a caller's own `Mailbox` subclass may
   * raise anything at all.  Unguarded, that escaped `finalizeTermination`
   * mid-loop and skipped everything after it — the remaining watchers, the
   * `_watchers.clear()`, the `_removeWatcher` sweep and, worst, the parent's
   * `childTerminated`, so the parent kept a dead child forever and any
   * teardown waiting on `_children.size === 0` never fired.  One watcher's
   * full mailbox could hang `terminate()` for the whole system.  A refusal now
   * costs that watcher its notification — as a **dead letter**, not silence —
   * and costs the teardown nothing.
   */
  private _notifyWatcher(watcher: ActorRef, terminated: Terminated): void {
    try {
      if (watcher instanceof LocalActorRef) {
        watcher.getCell().postSignalEnvelope({ message: terminated, sender: null });
        return;
      }
      watcher.tell(terminated as never);
    } catch (e) {
      this.system.deadLetters.tell(new DeadLetter(terminated, this.self, watcher));
      this._report('error', `watcher ${watcher.path} refused Terminated — dead-lettered it`, e);
    }
  }

  /* ============================ Message processing ========================== */

  /**
   * Arm one turn on whichever dispatcher owns this cell.
   *
   * The instrumented branch exists to measure **dispatcher scheduling
   * delay** — how long a turn waited between being handed to a dispatcher and
   * actually starting.  That is the honest, portable stand-in for the
   * `dispatcher_saturation_ratio` #196 asked for: a busy/idle ratio has no
   * primitive here that works on all three supported runtimes
   * (`performance.eventLoopUtilization` is absent on Bun, real on Node and a
   * hard-zero stub on Deno), and even where it is real it covers the whole
   * libuv loop, so it could never carry the per-`dispatcher` label the metric
   * was specified with.  Delay needs no primitive beyond a clock, so it is the
   * same measurement everywhere; see
   * {@link DISPATCHER_QUEUE_DELAY_BUCKETS_SECONDS}.
   *
   * **This is the only layer that can take the measurement.**  A `Dispatcher`
   * is a two-member interface a third party implements (`id`, `execute`) with
   * no system, no logger and no registry behind it, and adding a required
   * member to reach one would be a breaking change to a public extension
   * point.  Measuring here instead covers every dispatcher — the three
   * built-ins, a per-actor `ActorOptions.withDispatcher(…)`, and a
   * third-party implementation the framework has never seen — for one clock
   * read and no API change at all.
   *
   * Split into two branches rather than one closure with a conditional inside,
   * for the reason #411 established: the uninstrumented path keeps exactly the
   * closure it had, with no captured clock read and nothing extra to allocate.
   * The gate is evaluated at arming time, so a turn armed just before
   * `enable()` is left out rather than observed against a registry that did not
   * exist when its clock was read — the same rule the arrival stamp follows.
   *
   * `performance.now()` rather than `Date.now()`, unlike
   * `actor_mailbox_wait_seconds`: it is monotonic, so no NTP step can put a
   * negative sample into the sum, and it resolves to 100 ns on all three
   * runtimes where `Date.now()` resolves to 1 ms — four decades coarser than
   * the ~1-5 µs an unloaded hand-off takes, which would have reported every
   * healthy dispatcher as exactly zero.
   */
  private schedule(): void {
    if (this.processing || this.state === 'terminated') return;
    if (!this.hasDispatchableWork()) return;
    this.processing = true;
    const dispatcher = this.blueprint.dispatcher ?? this.system.dispatcher;
    const metrics = this.system._metricsRegistry;
    if (metrics === null) {
      dispatcher.execute(() => this.runReported(dispatcher.id));
      return;
    }
    const requestedAt = performance.now();
    dispatcher.execute(() => {
      this._observeQueueDelay(metrics, dispatcher.id, requestedAt);
      return this.runReported(dispatcher.id);
    });
  }

  /**
   * Record what {@link schedule} armed and this turn finally collected.
   *
   * The `dispatcher` label is safe under the stock-label policy #658 set —
   * a label's values must be bounded by what the *deployment* declares, never
   * by traffic or by a remote party.  `Dispatcher.id` is a string in the
   * caller's own source: the three built-ins contribute one value each however
   * many instances exist, and a custom one is as wide as the code that names
   * it.  Nothing an entity id or a peer can reach ever appears here, which is
   * why this family needs neither a reporting floor nor a `bucketize` where
   * `actor_mailbox_size` needs the former (#745).  The registry's per-family
   * cap stays the backstop for a deployment that mints an id per actor anyway.
   */
  private _observeQueueDelay(
    metrics: MetricsRegistry, dispatcherId: string, requestedAt: number,
  ): void {
    metrics.histogram(
      'actor_dispatcher_queue_delay_seconds', { dispatcher: dispatcherId },
      {
        help: 'Time an actor turn waited between being handed to a dispatcher and starting, seconds.',
        buckets: DISPATCHER_QUEUE_DELAY_BUCKETS_SECONDS,
      },
    ).observe((performance.now() - requestedAt) / 1000);
  }

  /**
   * Is there work a turn could actually make progress on?
   *
   * Plain `mailbox.hasMessages()` everywhere is what made `throttle('pause')`
   * spin (#1167).  A parked message is still *in* the mailbox, so every exit
   * path saw work, dispatched a turn, failed `tryConsume`, put the message
   * back and came straight round again — at full dispatcher frequency for the
   * whole wait window.  On the default `setImmediate` dispatcher that burns a
   * core but still resolves, because macrotask timers interleave; on
   * `MicrotaskDispatcher` it is a hard livelock, since the microtask queue
   * never drains and the timer phase is therefore never reached, so the
   * resume timer never fires at all.
   *
   * The armed resume timer *is* the paused flag — a separate boolean could
   * only drift out of step with it.  While it is armed the user queue is
   * deliberately parked and nothing there can make progress until the timer
   * clears it.
   *
   * System commands are never throttled, so they still earn a turn: without
   * this second half a throttled actor could not be stopped, suspended or
   * supervised until its pause elapsed, which would trade the spin for an
   * unresponsive lifecycle.
   *
   * A cell that is not `running` is parked the same way, for the same
   * reason: `run()` dequeues a user message only while `running`, so a user
   * queue anywhere else is work no turn can make progress on.  Without this
   * a `terminating` parent with one message still queued re-scheduled itself
   * from `run()`'s `finally` until its last child had stopped — 123 683 empty
   * turns in 300 ms behind one slow `postStop` (#915).  Its user queue goes to
   * dead letters in `finalizeTermination`; the `childTerminated` it is waiting
   * for is a system command and still earns its turn.
   */
  private hasDispatchableWork(): boolean {
    if (this.state !== 'running' || this._throttleResumeTimer) return this.mailbox.hasSystemMessages();
    return this.mailbox.hasMessages();
  }

  /**
   * `run()` with its failures attributed, and with the MDC of whoever armed
   * this turn left outside it.
   *
   * The catch belongs here rather than in the dispatcher for two reasons.
   * It is the only layer that knows *whose* turn failed, so the report can
   * name an `ActorRef` like every other event on that bus does.  And it
   * covers dispatchers the system never sees: a per-actor
   * `ActorOptions.withDispatcher(…)` instance, or a third-party
   * implementation that reports failures its own way — both would
   * otherwise keep their turn's failure to themselves (#410).
   *
   * Nothing is rethrown: the dispatcher's own guard is the fallback for a
   * report that could not be made, not a second reporter.
   *
   * `.catch` rather than an `async` wrapper with a `try`, because this runs
   * once per message: `run()` is already `async` and so cannot throw
   * synchronously, and attaching a handler costs one derived promise where
   * a second async frame would cost that plus its state machine.  It sits
   * *inside* the `runFresh` so a report about a failed turn is logged under
   * the same cleared context the turn itself ran under.
   *
   * **The `runFresh` is the fix for #718, and the turn is the right grain
   * for it.**  A turn is armed by `schedule()`, i.e. from inside whichever
   * async resource enqueued the message — and every dispatcher hands that
   * callback to `queueMicrotask` / `setImmediate` / `setTimeout`, all of
   * which propagate the arming `AsyncLocalStorage` store.  So without this,
   * everything a turn does that does *not* carry its own context inherits
   * the MDC of whatever happened to wake the cell: a `ReceiveTimeout`
   * delivery, `preStart` / `postStop`, and — because up to
   * {@link throughput} envelopes share one turn — any plain `tell` issued
   * from a context-free scope that lands in the same batch as one carrying a
   * correlation id.  `LocalActorRef.tell` then re-stamps that inherited
   * context onto every envelope such a handler sends, so the wrong tenant's
   * identifiers travel *forward* rather than merely appearing in one log
   * line.  It compounds too: `run()`'s `finally` re-schedules from inside
   * the already-poisoned store, so a continuously busy actor keeps the last
   * correlation id it saw for as long as it stays busy.
   *
   * Per turn rather than per message on purpose.  Clearing at the delivery
   * site instead would cost one closure plus one `AsyncLocalStorage` frame
   * for *every* context-less message — precisely the allocation #411 took
   * off that path — where this pays one of each per turn, amortised over the
   * whole batch, and covers the system-command drain and third-party
   * dispatchers for free.  An envelope that *does* carry a context still
   * nests its own `LogContext.run` inside, so propagation is unchanged.
   *
   * A process with no MDC anywhere pays neither: `runFresh` returns the
   * callback's value without opening a store when there is nothing ambient
   * to shadow, which matters more than the `run` call itself — an active
   * store is propagated to every async resource created under it, so wrapping
   * a turn unconditionally taxed all {@link throughput} `await`s inside it and
   * measured 3-8 % of tell throughput.  See {@link LogContext.runFresh}.
   */
  private runReported(dispatcherId: string): Promise<void> {
    return LogContext.runFresh(() => this.run().catch(
      (error: unknown) => this.system._reportDispatcherError(error, dispatcherId, this.self),
    ));
  }

  /**
   * One dispatcher turn: up to {@link throughput} user messages, with the
   * system queue drained before each of them.
   *
   * The batch is what makes the budget mean anything (#409).  A cell may have
   * at most one unit queued on a dispatcher at a time — {@link schedule}
   * returns early while `processing` is set, and `processing` is cleared from
   * this method's `finally`, a microtask after the synchronous drain loop that
   * would have picked the cell up again has already found its queue empty.  So
   * before batching, every message cost a full scheduling round trip no matter
   * what any dispatcher's throughput was set to, and a *per-actor*
   * `ThroughputDispatcher` — the shape the tuning docs recommended — was the
   * one configuration where the batch was provably always exactly 1.
   *
   * Every loop condition below is a way the actor's situation can change
   * underneath a batch, and each one ends it rather than skipping an entry:
   *
   * - **system commands first, every iteration.**  They can suspend, restart
   *   or stop the actor, so re-draining between user messages is what keeps a
   *   long batch as responsive to lifecycle as an unbatched turn was.  That
   *   inner drain carries **no per-turn budget, on purpose** — the refusal is
   *   argued at {@link Mailbox.enqueueSystem} (#794), which is also where the
   *   producer ratio that bounds the lane instead is enumerated.  A budget
   *   here would interleave a supervision decision with the user traffic that
   *   decision exists to gate, which is the worse trade; proposing one starts
   *   there, not at this loop.
   * - **`state !== 'running'`** covers a `PoisonPill` handled mid-batch, and
   *   `failToParent` flipping running -> suspended from inside a handler that
   *   threw.  Continuing would deliver messages to an actor its supervisor is
   *   still deciding about.
   * - **no envelope** means stop, not skip: `dequeueUser` also returns
   *   `undefined` for a *suspended* mailbox, which is full but parked.
   * - **an empty throttle bucket** breaks rather than continues, because
   *   `handleThrottleExcess` puts the envelope back at the head and arms the
   *   resume timer; looping would re-dequeue the message it just parked and
   *   spin the rest of the budget against a bucket that cannot refill until a
   *   later tick (#1167).
   */
  private async run(): Promise<void> {
    try {
      for (let handled = 0; handled < this.throughput; handled++) {
        // System messages always come first, and they can change the state.
        while (this.mailbox.hasSystemMessages()) {
          const systemEnvelope = this.mailbox.dequeueSystem()!;
          const handledSystem = this.handleSystemCommand(systemEnvelope.message as SystemCommand);
          if (handledSystem !== undefined) await handledSystem;
          if (this.state === 'terminated') return;
        }

        if (this.state !== 'running') break;
        const env = this.mailbox.dequeueUser();
        if (env === undefined) break;

        // Throttle gate (#83) — applies only to user messages, never
        // to system commands (those ran above and must stay
        // responsive for lifecycle / supervision).
        //
        // Nor to a lifecycle notification, which rides the user lane but is
        // not user traffic: `onExcess: 'drop'` consumed a `Terminated`
        // outright, so a rate limit meant to shed load blinded the watcher
        // instead — the same #729 loss one layer up from the mailbox, and the
        // opposite of what `ActorContext.throttle` documents.  It consumes no
        // token either: a notification the framework sends once is not part of
        // the budget it is metering.
        if (this._throttleBucket && env.undroppable !== true && !this._throttleBucket.tryConsume(1)) {
          // 'pause' returns the message to the head of the mailbox and arms a
          // resume timer; 'drop' silently consumes it.  Either way this turn
          // runs no user handler and the batch is over.
          this.handleThrottleExcess(env);
          break;
        }
        // Await only what actually suspended.  A handler that returns nothing
        // returns nothing all the way up, and the batch moves to the next
        // message without a microtask in between.
        const handled = this.handleUserMessage(env);
        if (handled !== undefined) await handled;
      }
    } finally {
      this.processing = false;
      if (this.state !== 'terminated' && this.hasDispatchableWork()) {
        this.schedule();
      }
    }
  }

  /**
   * Returns whatever the matched arm returns, awaited by the caller only when
   * it is thenable.  Four of the nine arms are synchronous — suspend, resume
   * and the two watch-bookkeeping ones — and an unconditional `await` here
   * charged each of them a microtask hop to hand back `undefined`.  Two run
   * per actor lifecycle, so a spawn paid for it twice.
   */
  private handleSystemCommand(command: SystemCommand): void | Promise<void> {
    // switch, not match(): AGENTS.md's measured-hot-path exemption.  Two of
    // these arms run per actor lifecycle — `create` on the child, then
    // `childTerminated` on its parent — and `benchmarks/comparison` measures a
    // full lifecycle at ~15 us, against which building a nine-arm matcher and
    // its closures twice is worth about 10 %.  The repo measured the same
    // construct on a message path at 18-22 % of throughput (#27).  The arms
    // stay one-line delegations, which is what the rule is actually protecting.
    //
    // Exhaustiveness moves from run time to compile time rather than being
    // given up: adding a `SystemCommand` variant without a case here makes the
    // `never` assignment below fail to compile.
    switch (command.kind) {
      case 'create': return this.onCreate();
      case 'terminate': return this.onTerminate();
      case 'recreate': return this.onRecreate(command);
      case 'suspend': return this.onSuspend();
      case 'resume': return this.onResume();
      case 'failure': return this.onFailure(command);
      case 'childTerminated': return this.onChildTerminated(command);
      case 'watchNotify': return this.onWatchNotify(command);
      case 'receiveTimeout': return this.onReceiveTimeout(command);
      default: {
        const _exhaustive: never = command;
        void _exhaustive;
        return;
      }
    }
  }

  /**
   * Suspend this cell and everything under it.
   *
   * The cascade is what makes {@link onResume} able to be symmetric.  A
   * failure suspends the failing actor's subtree so nothing in it processes
   * a message while the supervisor decides; the decision then has to be able
   * to undo exactly that, and it can only do so if both directions walk the
   * same tree (#635).
   */
  private onSuspend(): void {
    this.mailbox.suspend();
    if (this.state === 'running') this.state = 'suspended';
    for (const child of this._children.values()) child.enqueueSystem({ kind: 'suspend' });
  }

  /**
   * Resume this cell and everything under it.
   *
   * Resuming only this cell left the failed actor's children suspended for
   * good: `failToParent` suspends the subtree, but `Directive.Resume` only
   * ever reached the actor that failed.  Their mailboxes then filled and
   * nothing was ever processed again — no error, no dead letters, just a
   * silently dead branch of the tree (#635).
   *
   * No instance means the constructor threw, and there is nothing to resume —
   * the same reasoning as {@link onRecreate}'s guard (#914).  Resuming here
   * lifted the suspension off a cell that would stay `creating` for good: user
   * messages are dispatched only to a running cell, so its queue filled
   * unread, its parent kept it, and its watchers never heard of it (#1384).
   */
  private onResume(): void | Promise<void> {
    if (!this.actor) return this.onTerminate();
    this.mailbox.resume();
    if (this.state === 'suspended') this.state = 'running';
    for (const child of this._children.values()) child.enqueueSystem({ kind: 'resume' });
  }

  /**
   * A death this node did not witness: the cluster's remote watcher enqueues
   * this when the far node reports a watched actor stopped, or when the far
   * node itself left (#918).  Exempt from the mailbox bound like the two local
   * notify sites (#729) — the framework announces a death once.
   *
   * It is the one branded-notification path that does **not** first drive its
   * subject to `terminated` — the target is whatever the command names, and
   * only the sender's node saw the death.  That is why a watcher whose
   * bookkeeping matters (see `BackoffSupervisor.handleTerminated`) verifies
   * the subject is really gone rather than resting on the brand alone (#769).
   */
  private onWatchNotify(signal: WatchNotifyCommand): void {
    this.postSignalEnvelope({
      message: frameworkTerminated(signal.target, {
        existenceConfirmed: signal.existenceConfirmed,
        addressTerminated: signal.addressTerminated,
      }) as unknown as TMessage,
      sender: null,
    });
  }

  /**
   * The idle timer fired.  Dropped when it is stale (#922): a timer that fired
   * while a handler was running queued this command behind the handler, and
   * the handler's success tail re-armed the timer — bumping the generation —
   * so the command describes an idle window the actor never had.  A handler
   * that throws re-arms nothing, so after a failure the command stands, as
   * the timer did before: the actor is idle while its supervisor decides.  Without the
   * check, an actor busy for longer than its timeout got `ReceiveTimeout` the
   * moment it finished, and a slow restart tripped it the same way.
   */
  private onReceiveTimeout(command: ReceiveTimeoutCommand): void | Promise<void> {
    if (this.state !== 'running') return;
    if (command.generation !== this._receiveTimeoutGeneration) return;
    return this.handleUserMessage({ message: ReceiveTimeout.instance as unknown as TMessage, sender: null });
  }

  private async onCreate(): Promise<void> {
    try {
      const actor = this.blueprint.factory();
      (actor as unknown as { _attach(context: ActorContext<TMessage>): void })._attach(this);
      this.actor = actor;
      // The first moment the instance exists to be asked, and still before
      // its first message: this `create` is what the drain loop is running.
      this._adoptControlLane(actor);
      // Before `preStart`, which can suspend: the assignment above is what
      // makes further drops count themselves directly, so anything held back
      // has to be released in the same synchronous stretch or a drop landing
      // during the await would be counted ahead of the older ones.
      this._flushDeferredMailboxDrops(actor.constructor.name);
      this.behaviorStack = [(m: TMessage) => actor.onReceive(m)];
      this.state = 'running';
      await actor.preStart();
      // As after a restart: a slow `preStart` is not an idle period (#922).
      if (this._receiveTimeoutMs > 0) this._resetReceiveTimer();
      // Stock metric: count actor creations.  Read off the system rather than
      // through `metricsOf`, which walks the extension chain — its own JSDoc
      // reserves it for once-per-event sites, and an actor's creation is
      // precisely the event a spawn benchmark counts.  `null` here is not "use
      // the noop": it is "do not build the arguments", the same distinction
      // the receive path makes for its counters (#411).
      const metrics = this.system._metricsRegistry;
      if (metrics !== null) {
        metrics.counter(
          'actor_created_total', {},
          { help: 'Cumulative count of actors successfully started.' },
        ).inc();
      }
      // Gated like its counterpart in `finalizeTermination`: the parent-path
      // argument alone forces a path render, and nothing renders a path for an
      // event nobody receives.
      if (this.system.eventStream.hasSubscribers) {
        this.system.eventStream.publish(
          new ActorStarted(this.self, actor.constructor.name, this._parent?.path.toString() ?? null),
        );
      }
      // Gated at the call site, before `this.log` is touched: the getter
      // builds a DisplayNameLogger and renders the path on first use, and an
      // actor that never logs is meant never to pay for either (#867).
      if (this.system._diagnostics.debugLifecycle) {
        this._report('debug', `started — ${actor.constructor.name}`);
      }
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      // Whatever the factory or `preStart` did, drops held for a name that
      // will now never arrive still happened, and a counter that swallowed
      // them would disagree with a caller's own `onDrop` for the same
      // messages.  A no-op unless the flush above already ran.
      this._flushDeferredMailboxDrops('unknown');
      // Supervision first, the report second (#1749).
      this.failToParent(new ActorInitializationError(`Actor ${this.path} failed to start`, err));
      this._report('error', 'Actor initialization failed', err);
    }
  }

  private async onTerminate(): Promise<void> {
    if (this.state === 'terminated' || this.state === 'terminating') return;
    this.state = 'terminating';
    this._clearReceiveTimer();

    if (this._terminationOrder) {
      await this.terminateNextGroup();
      return;
    }

    // Stop all children and wait for them
    const childRefs = Array.from(this._children.values());
    for (const child of childRefs) child.enqueueSystem({ kind: 'terminate' });
    // Children notify us via 'childTerminated'; we finish in finalizeTermination.
    if (this._children.size === 0) {
      await this.finalizeTermination();
    }
  }

  /**
   * Ask the next named child in {@link _terminationOrder} to stop, or finish
   * once every name is drained.
   *
   * Re-entered from `onChildTerminated`, which is what makes the teardown
   * sequential: one `terminate` goes out per round trip.  Names that have no
   * child are skipped rather than waited on, so an order listing a guardian
   * that was never created still completes.
   */
  private async terminateNextGroup(): Promise<void> {
    const order = this._terminationOrder ?? [];
    while (this._terminationGroupIndex < order.length) {
      const child = this._children.get(order[this._terminationGroupIndex]!);
      this._terminationGroupIndex++;
      if (child) {
        child.enqueueSystem({ kind: 'terminate' });
        return;
      }
    }
    // Every named child is gone.  Anything left is unordered — stop it now.
    for (const child of Array.from(this._children.values())) {
      child.enqueueSystem({ kind: 'terminate' });
    }
    if (this._children.size === 0) {
      await this.finalizeTermination();
    }
  }

  private async finalizeTermination(): Promise<void> {
    // Cancel actor-scoped timers before user code runs in postStop so the
    // actor cannot schedule new messages into a mailbox that's about to
    // drain to dead letters.
    this._timers?.cancelAll();
    // Cancel any pending throttle-resume tick — same reasoning as the
    // user timers above.
    this._throttleResumeTimer?.cancel();
    this._throttleResumeTimer = null;
    try {
      await this.actor?.postStop();
    } catch (e) {
      this._report('error', 'postStop threw', e);
    }

    // Drain the stash first — those messages arrived before anything still
    // queued, so this keeps the dead-letter stream in arrival order.
    this.deadLetterStash();

    // Drain any remaining user messages to dead letters
    this.deadLetterQueuedMessages();

    this.state = 'terminated';
    // Once more after the flip.  Each dead letter above is published on this
    // stack, and a callback subscriber runs on it, so whatever such a callback
    // told this cell arrived after the drain and was queued, never to be read.
    // From the flip on a tell dead-letters at once, so this pass is the last.
    this.deadLetterQueuedMessages();
    // Every releasable signal still queued went out with that drain, so none of
    // their releases will ever fire, and the cell stops holding them (#1468).
    // After the state flip rather than beside the drain, so that a release
    // posted from inside it — a dead-letter subscriber running on this stack —
    // is let go of as well.
    this._pendingReleases = null;

    // Drop this actor's event-stream subscriptions.  Nothing else did:
    // `unsubscribe` had exactly one caller in the whole framework, so a
    // subscriber that stopped stayed on the list forever — the list grew
    // without bound and every publish paid an O(N) walk that ended in a
    // dead letter per departed subscriber (#645).  Before the ActorStopped
    // publish below, so a stopping actor is not handed its own stop event.
    // Every bus that keeps subscriptions by ref, not only the node-local one:
    // the cluster event stream held a stopped subscriber for the life of the
    // node, the same failure one layer out (#1731).
    this.system._releaseSubscriptionsOf(this.self);

    // Stock metric: count terminations (clean stop OR post-failure path).
    // Gated like its counterpart in `onCreate`, and for the same reason.
    const metrics = this.system._metricsRegistry;
    if (metrics !== null) {
      metrics.counter(
        'actor_terminated_total', {},
        { help: 'Cumulative count of actors that have been stopped.' },
      ).inc();
    }
    // The event object itself is only worth building if somebody is listening;
    // an unobserved system publishes one per actor stop and iterates nobody.
    if (this.system.eventStream.hasSubscribers) {
      this.system.eventStream.publish(new ActorStopped(this.self));
    }
    if (this.system._diagnostics.debugLifecycle) this._report('debug', 'stopped');

    // Notify watchers.  One shared `Terminated`, one guarded send each — see
    // `_notifyWatcher` for why the loop must not be able to throw.  Built only
    // when there is a watcher to hand it to: most actors are watched by nobody,
    // and the signal was being allocated for them anyway.
    if (this._watchers.size > 0) {
      const terminated = frameworkTerminated(this.self);
      for (const watcher of this._watchers) this._notifyWatcher(watcher, terminated);
      this._watchers.clear();
    }

    // Tell watched targets to drop us from their watcher set — local ones
    // directly, remote ones through the cluster's remote watcher (#918).
    let watchedRemotely = false;
    for (const watched of this._watching.values()) {
      if (watched instanceof LocalActorRef) watched.getCell()._removeWatcher(this.self);
      else watchedRemotely = true;
    }
    if (watchedRemotely) {
      this.system.cluster.forEach((cluster) => cluster._remoteWatcher.unwatchAll(this.self));
    }
    this._watching.clear();
    this._watchWithMessages.clear();

    // Notify parent so it can remove us and run its own supervision hooks
    if (this._parent) {
      this._parent.enqueueSystem({ kind: 'childTerminated', child: this.self });
    } else {
      this.system._rootTerminated(this);
    }

    // Let go of the object graph (#1171).  A `LocalActorRef` holds its cell
    // for as long as the ref lives, and refs to stopped actors are kept
    // routinely — in an ask's closure, a router's routee list, a stored
    // sender — so a cell that kept its instance pinned the actor's whole user
    // state, the behaviour closures over it, and through `_parent` every
    // ancestor's cell and instance up the tree.  Last, after the parent has
    // been told: `childTerminated` needs only `this.self`, and every reader of
    // these fields gates on the state, which is `terminated` from here on.
    // The child map needs nothing: termination waits for every child, so it
    // is already empty here.
    this.actor = null;
    this.behaviorStack = [];
    this._parent = null;
  }

  private async onRecreate(signal: RecreateCommand): Promise<void> {
    const cause = signal.cause;
    // No instance means the constructor itself threw: there is nothing to
    // restart, only a factory that already failed.  Returning here used to
    // leave the cell suspended for good — never stopped, still its parent's
    // child, its watchers never told, its mailbox filling (#914).  Stopping is
    // the only outcome that closes the loop, and it has to happen here rather
    // than in `defaultStrategy`, because a user decider answering `Restart` for
    // an `ActorInitializationError` would otherwise rebuild the zombie.
    if (!this.actor) {
      await this.onTerminate();
      return;
    }

    // Timers and stash belong to the outgoing instance.  The stash cannot
    // carry over — the new instance has none of the state that made those
    // messages un-handleable — but it goes to dead letters rather than
    // being dropped, so a restart does not swallow them silently.
    this._timers?.cancelAll();
    this.deadLetterStash();

    // Let the old instance clean up.  The default is `postStop()`.
    try {
      await this.actor.preRestart(cause);
    } catch (e) {
      this._report('error', 'preRestart threw', e);
    }

    // Tear the children down unless the actor opted out.  This lives here
    // rather than in `preRestart` because it has to be *awaited*: the new
    // instance cannot be built while the old children still hold their names,
    // and an override has no way to tell the cell it started something worth
    // waiting for (#634).
    if (this.actor.stopChildrenOnRestart() && this._children.size > 0) {
      for (const child of Array.from(this._children.values())) {
        child.enqueueSystem({ kind: 'terminate' });
      }
      // Children report back with `childTerminated`, which THIS loop
      // delivers — `run()` drains system messages one at a time and awaits
      // each, so awaiting them here would block the very message that would
      // unblock it.  Park instead; `onChildTerminated` resumes the restart
      // once the last one is gone.
      this._pendingRecreate = signal;
      return;
    }
    await this.completeRecreate(cause);
  }

  /**
   * Second half of a restart: everything that must happen after the outgoing
   * instance's children are gone.
   */
  private async completeRecreate(cause: Error): Promise<void> {
    // Build a new instance.
    try {
      const next = this.blueprint.factory();
      (next as unknown as { _attach(context: ActorContext<TMessage>): void })._attach(this);
      this.actor = next;
      // Fresh instance, fresh chance to name itself — and to be warned about.
      this._displayNameFailed = false;
      this.behaviorStack = [(m: TMessage) => next.onReceive(m)];
      await next.postRestart(cause);
      // The restart was work, not idleness: a timer that ran out while
      // `postRestart` (and the `preStart` it calls) was awaiting starts over
      // from here rather than delivering at once (#922).
      if (this._receiveTimeoutMs > 0) this._resetReceiveTimer();
      this.mailbox.resume();
      // `failToParent` suspended this cell's children along with it.  On the
      // stop-children path they are gone by now and this is a no-op; on the
      // `stopChildrenOnRestart() === false` path they are still here and still
      // suspended, and nothing else would ever resume them — the opt-out would
      // keep the child alive but frozen, with its mailbox filling.
      for (const child of this._children.values()) child.enqueueSystem({ kind: 'resume' });
      this.state = 'running';
      // Stock metric: count restarts, by actor class (#916) — the label that
      // answers "which actor is restarting" while staying bounded by the
      // program; the path would be one series per entity (#658, #745).
      metricsOf(this.system).counter(
        'actor_restarted_total', { class: next.constructor.name },
        { help: 'Cumulative count of supervisor-driven actor restarts.' },
      ).inc();
      this.system.eventStream.publish(new ActorRestarted(this.self, cause));
      if (this.system._diagnostics.debugLifecycle) {
        this._report('debug', () => `restarted after ${cause.name}: ${cause.message}`);
      }
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      this.failToParent(new ActorInitializationError(`Actor ${this.path} failed to restart`, err));
    }
  }

  /**
   * The actor's queue.  Five shapes, in precedence order:
   *
   *   1. `withMailbox(...)` — the caller owns the whole queue, bound and
   *      policy included.  Never replaced, not even for an actor that
   *      declares control messages (shape 5).
   *   2. `withMailboxCapacity(n)` — a `BoundedMailbox`.  The only place the
   *      framework picks an overflow policy on a caller's behalf: the
   *      matching deployment entry's, else the global one, else the built-in.
   *   3. The `mailbox-capacity` of the `actor-ts.deployment` entry matching
   *      the actor's path (#868), else `actor-ts.mailbox.default.capacity` —
   *      the same `BoundedMailbox`, from the operator rather than from the
   *      spawn site (#862), and only for an actor the application wrote.  An
   *      entry's `0` is shape 4 for the paths it names, whatever the global
   *      capacity says.  The framework's own stay unbounded under both: a
   *      shard region or a reliable-delivery producer that sheds messages
   *      breaks an invariant the application never asked about and cannot see.
   *      That scope is {@link _applicationTree} — a child of `/user`, or a
   *      class the framework was *handed* and spawned under `/system` for the
   *      application (a sharded entity, a singleton instance), plus everything
   *      either of those two spawns in turn — so a key reaching into
   *      `/system` names entities and singletons there and nothing else.
   *   4. Nothing — the unbounded base `Mailbox`.  #310 made bounded the
   *      default and #1148 reversed it: a ceiling that discards the oldest
   *      queued message is not one an actor framework can impose unasked,
   *      because the envelope it evicts is as likely to be a delivery
   *      confirmation (#732) as it is to be telemetry.  The heap is the
   *      ceiling now, and drawing a lower one is the caller's — or the
   *      operator's — decision.  Growth is not silent: the cell warns at
   *      `MAILBOX_HIGH_WATER_MARK` and again at each doubling.
   *   5. Declared control messages (#1431) — shapes 2 to 4, rebuilt at the
   *      first start as a `ControlAwareMailbox` with the same bound, when the
   *      actor's `_controlMessages()` names its control messages.  The queue
   *      starts out as one of those three because it has to exist before the
   *      instance does — `tell` works the moment `spawn` returns — and only
   *      the instance can say it wants the other; see {@link _adoptControlLane}.
   *      The WebSocket hub is the actor that declares today.
   *
   * One class of envelope is out of every policy's reach in all five shapes
   * since #729, and what defines the class is the door rather than the
   * message: whatever arrives through {@link postSignalEnvelope} carries
   * {@link Envelope.undroppable} and takes `Mailbox.enqueueSignal`.  Five
   * senders use that door, from six call sites: `ActorCell._notifyWatcher`,
   * with the `Terminated` of a local death; `ActorCell.onWatchNotify`, with
   * the `Terminated` of a death another node reported (#918);
   * `ConnectionWiring.postAcceptCommand`, with the `websocket-accept` that
   * hands an upgraded socket to its hub (#717); `WebsocketConnection.close`,
   * with the `close` a connection sends its own actor (#985);
   * `WebsocketConnectionActor.reportLifecycle`, with the `connected` and
   * `disconnected` a connection reports to its hub (#986); and
   * `DistributedData.offerToSubscriber`, with the `DistributedDataChanged` a
   * replicator posts to an actor subscribed to one of its keys (#1468) — the
   * newest, and the one sender that passes a release.  What a dropped one of
   * those loses is the replicator's mark that a notification is in flight,
   * state outside the mailbox that nothing corrects: at most one is queued per
   * subscriber and key, and it keeps its place at the tail while later changes
   * overwrite its value.  So a caller who bounds an actor is no longer choosing
   * to lose its lifecycle signals, a connection it has already accepted, a
   * `closeAll` it has already issued, or the subscription a notification is
   * holding, along with its backlog.
   *
   * The door decides that an envelope survives the bound, never where it
   * lands (#1431).  Each of the five is queued wherever the mailbox type puts
   * any message — the tail, on a FIFO queue — which is what keeps death watch
   * and reply-then-close in order.  Overtaking is the type's to offer, by
   * classifying the message whichever door it took: shape 5 hands a hub its
   * accept ahead of the frames already queued because the hub's predicate
   * classes the accept as control, not because of the door it came through.
   *
   * Drop reporting is wired *after* the choice rather than inside it — by
   * {@link _wireDropReporting}, which shape 5's replacement goes through too —
   * so every shape gets it the same way.  Wiring it at the construction site
   * is what made shape 1 invisible to `actor_mailbox_dropped_total` (#1149):
   * the cell can only pass `onDrop` into a mailbox it builds itself, and shape
   * 1 is by definition one it did not.
   *
   * Takes `blueprint` as a parameter rather than reading `this.blueprint`:
   * the call sits in the constructor body, and whether the parameter
   * property is assigned by then depends on the emit order for parameter
   * properties versus field initializers.  Passing it makes the question
   * moot.
   */
  private _createMailbox(
    blueprint: ActorBlueprint<TMessage>,
    deployment: DeploymentEntry | undefined,
  ): Mailbox<TMessage> {
    const mailbox = this._buildMailbox(blueprint, deployment);
    this._wireDropReporting(mailbox);
    return mailbox;
  }

  /** Register this cell's drop observer on a queue that reports its drops. */
  private _wireDropReporting(mailbox: Mailbox<TMessage>): void {
    if (!reportsDrops(mailbox)) return;
    // Read once, here, rather than per dropped message: the flag is fixed at
    // the mailbox's construction, and this observer runs on the sender's
    // stack at the moment the system is already past its capacity.
    this._deadLetterMailboxDrops = mailbox.deadLetterDrops === true;
    mailbox.observeDrops((reason, envelope) => this._onMailboxDrop(reason, envelope));
  }

  /** The queue itself, for shapes 1 to 4 — see {@link _createMailbox}. */
  private _buildMailbox(
    blueprint: ActorBlueprint<TMessage>,
    deployment: DeploymentEntry | undefined,
  ): Mailbox<TMessage> {
    if (blueprint.mailbox) return blueprint.mailbox();
    const bound = this._resolveMailboxBound(blueprint, deployment);
    return bound === undefined ? new Mailbox<TMessage>() : new BoundedMailbox<TMessage>(bound);
  }

  /**
   * The bound a queue the framework builds gets, or `undefined` for none — the
   * one place shapes 2 to 4 are decided, so that shape 5 holds exactly the
   * bound of the queue it replaces.
   *
   * Capacity: the spawn site's, else the matching deployment entry's (#868),
   * else — for an actor the application wrote — the global default.  An
   * entry's `0` stops there and means unbounded: it is how an operator exempts
   * a path from a global capacity, so it must not fall through to it.
   * Overflow: the spawn site's, else the entry's, else the global one, else
   * {@link DEFAULT_MAILBOX_OVERFLOW}.  Each leaf on its own, so an entry that
   * names only a policy reshapes a spawn site's capacity, as the global policy
   * already does.
   *
   * The two config layers are applied with a plain `??` and not with
   * `mergeOptions`, which is the same thing for a scalar and the shape
   * `throughput` resolves with in the constructor.  They deliberately do not
   * get folded in earlier, in `actorBlueprintOf`: the merged object goes
   * straight to `ActorOptionsValidator`, whose #661 rule rejects `mailbox`
   * together with `mailboxCapacity` — so folding a configured capacity into
   * the blueprint would make every `withMailbox(...)` spawn it reaches throw
   * the moment an operator set one.
   */
  private _resolveMailboxBound(
    blueprint: ActorBlueprint<TMessage>,
    deployment: DeploymentEntry | undefined,
  ): MailboxBound | undefined {
    const systemDefault = this.system._defaultMailbox;
    const capacity = blueprint.mailboxCapacity
      ?? deployment?.mailboxCapacity
      ?? (this._applicationTree ? systemDefault.capacity : undefined);
    if (capacity === undefined || capacity === 0) return undefined;
    return {
      capacity,
      overflow: blueprint.mailboxOverflow
        ?? deployment?.mailboxOverflow
        ?? systemDefault.overflow
        ?? DEFAULT_MAILBOX_OVERFLOW,
    };
  }

  /**
   * The `actor-ts.deployment` entry for this actor (#868), or `undefined`.
   *
   * Asked only for an actor the application wrote — {@link _applicationTree},
   * the scope the global bound has — so a key that reaches into `/system`
   * reaches the sharded entities and singleton instances there and never one
   * of the framework's own actors, whose queues hold cluster invariants
   * together.  On a system without the block this is one boolean and one null
   * check, which is the whole cost of the feature to a spawn.  Never kept on
   * the cell: the constructor and {@link _adoptControlLane} are its only two
   * readers, and only an actor that declares control messages reaches the
   * second.
   */
  private _deploymentEntry(): DeploymentEntry | undefined {
    const deployment = this.system._deployment;
    return this._applicationTree && deployment !== null ? deployment.lookup(this.path) : undefined;
  }

  /**
   * Shape 5 of {@link _createMailbox}: give an actor that declares control
   * messages the queue that can serve them (#1431).
   *
   * Asked here and only here — on the first start, of the instance just
   * built, before its first message — because this is the earliest the
   * instance exists and the latest a swap is invisible: the queue had to be
   * built in the constructor, before there was anyone to ask, and from the
   * first message on the actor has to see one queue for its whole life.  A
   * restart builds a new instance and asks it nothing; the predicate is
   * module-level by contract, so the queue it configured serves the next
   * incarnation exactly as it served this one.
   *
   * A caller's own `withMailbox` is never replaced: that caller chose the
   * queue, its order and its bound, and keeps exactly what it was given.
   * Shapes 2 to 4 are, with the bound {@link _resolveMailboxBound} gave the
   * queue being replaced — which a `ControlAwareMailbox` applies to ordinary
   * messages only, so a flood is still shed while the control messages stay
   * out of its reach.  The deployment entry that bound may come from is looked
   * up again here rather than kept on every cell: its inputs, the path and
   * the system's compiled block, cannot have changed since the constructor,
   * and only an actor that declares control messages gets this far.
   *
   * What is already queued moves across in order, because `tell` works the
   * moment `spawn` returns and anything told before the first start is
   * waiting in the old queue.  System commands go to the new system lane.
   * User envelopes go through `enqueueSignal`, every one of them, because this
   * is a transfer and not an arrival: the old queue already admitted each one
   * under the same bound — counting control messages against it, which the
   * new queue does not — so there is nothing for the bound to decide again,
   * and the door the bound does not consult makes "nothing is shed or refused
   * here" true by construction rather than by an argument about what can have
   * been queued before a first start.  That door marks nothing: whether an
   * envelope is undroppable travels on the envelope, so a droppable one stays
   * droppable at every later eviction, and the predicate classes each one
   * exactly as it would a fresh arrival.  Suspension carries over, and the
   * cell's drop observer is registered on the new queue like on any other.
   */
  private _adoptControlLane(actor: Actor<TMessage>): void {
    if (this.blueprint.mailbox !== undefined) return;
    const isControl = actor._controlMessages();
    if (isControl === undefined) return;
    const bound = this._resolveMailboxBound(this.blueprint, this._deploymentEntry());
    const next = new ControlAwareMailbox<TMessage>(
      bound === undefined ? { isControl } : { isControl, ...bound },
    );
    const previous = this.mailbox;
    for (const envelope of previous.drainSystem()) next.enqueueSystem(envelope);
    for (const envelope of previous.drainUser()) next.enqueueSignal(envelope);
    if (previous.suspended) next.suspend();
    this.mailbox = next;
    this._wireDropReporting(next);
  }

  /**
   * The mailbox has crossed its next warning threshold.  Since #1148 removed
   * the default bound, this is the framework's only unconditional signal
   * that an actor is losing to its producers — it fires whether or not
   * metrics are enabled, because a backlog heading for an OOM should not
   * require an observability stack to notice.
   *
   * A bounded mailbox whose capacity sits below the mark never reaches it,
   * which is correct: it already has a ceiling and reports its drops.
   */
  private _onMailboxHighWaterMark(): void {
    const depth = this.mailbox.size;
    this.log.warn(
      `mailbox depth ${depth} — this actor is falling behind its producers; `
      + 'bound it with ActorOptions.withMailboxCapacity(...) or slow the senders',
    );
    this._mailboxWarnAt = depth * 2;
  }

  /**
   * Observer registered on any mailbox that reports its drops — fires once
   * per discarded message.  Increments `actor_mailbox_dropped_total` with
   * labels {class, reason} so operators can spot slow-consumer signals on
   * the standard observability stack.  Cheap when metrics are disabled (the
   * noop registry's counter is a single object lookup).
   *
   * **There is deliberately no `path` label** (#658, #745).  It answered a
   * question operators genuinely ask — *which* actor is shedding — but it
   * was the one stock label whose values the framework derived per instance
   * instead of the deployment declaring them: under sharding a path is
   * `entity-<entityId>`, i.e. chosen by whoever addresses the shard region,
   * and `spawnAnonymous` mints a fresh one per spawn forever.  Shedding is
   * a bounded mailbox's *designed* behaviour rather than an anomaly, so
   * every such actor minted a permanent series in a system doing nothing
   * wrong.  #745 gave the registry a `remove`, which does not bring the
   * label back: eviction is honest for a gauge, whose reading is about now,
   * and not for a counter, whose series disappearing and returning reads
   * downstream as a reset that never happened.  `class` is a
   * source-code constant and `reason` a closed pair, so the family is now
   * bounded by the program instead of by its traffic.  The one value that
   * is not a class name, `'unknown'`, is reachable only from a cell whose
   * actor failed to start, which is a distinct condition rather than a
   * timing artifact — see {@link _flushDeferredMailboxDrops}.
   *
   * Per-actor drop counts did not disappear, they moved to where the
   * cardinality budget belongs: `observeDrops` appends rather than assigns,
   * so a caller's own `onDrop` still fires alongside this observer and can
   * mint a path-labelled series they have sized their own monitoring for.
   *
   * **The dead letter comes first, and does not depend on metrics** (#773).
   * Overflow used to be the one loss path in this file that left no forensic
   * record — {@link deadLetterStash}, the termination drain, a tell to a
   * terminated cell and a watcher that refused its `Terminated` all
   * dead-letter — and the rationale written beside those applies here
   * unchanged: "I told an actor and nothing happened, anywhere" is
   * unfalsifiable from the outside.  A mailbox opts in because the cost is
   * real (see {@link _deadLetterMailboxDrops}), and once it has, a system
   * running without a metrics registry must still get the record — which is
   * why this sits above the early return rather than below it.
   *
   * The letter carries the message, the sender and this actor, and — since the
   * event was widened — the envelope's MDC `context` and tracing `trace` as
   * {@link DeadLetter.attribution} (#773).  This is the site that made the
   * widening worth doing: it is the only loss path that still holds a whole
   * envelope at the moment it gives up on it, so it is the only one that can
   * say which *request* lost the message rather than only that one was lost.
   * Every other site here builds its letter from a bare message and a sender,
   * and an empty attribution there is the truth rather than an omission.
   */
  private _onMailboxDrop(reason: MailboxDropReason, envelope: Envelope<TMessage>): void {
    // A dropped tick counts as handled, or its fixed-delay timer would wait
    // for it forever (#921).  Optional: a mailbox of the application's own may
    // report a drop without the envelope, as its observer contract allows.
    const timerTick = (envelope as Envelope<TMessage> | undefined)?.timerTick;
    if (timerTick !== undefined) this._timers?._onTickDone(timerTick);
    if (this._deadLetterMailboxDrops) {
      this.system.deadLetters.tell(new DeadLetter(
        envelope.message,
        envelope.sender,
        this.self,
        { context: envelope.context, trace: envelope.trace },
      ));
    }
    // The one metric site here that is hot exactly when the system is in
    // trouble: a mailbox sheds load under saturation, so this runs per dropped
    // message.  Walking the extension chain to reach a registry that may not
    // exist is the wrong thing to do in that moment (#974).
    const metrics = this.system._metricsRegistry;
    if (metrics === null) return;
    const actor = this.actor;
    // `tell` enqueues on the *sender's* stack, so a burst issued in the same
    // tick as the spawn overflows before this cell has run its `create` and
    // before the instance exists.  Counting those under a placeholder class
    // minted a second, meaningless series for an actor that mints its real
    // one moments later (#745), so they are held until the name is known.
    if (actor === null && !this._actorCreationSettled) {
      const deferred = this._deferredMailboxDrops ?? new Map<MailboxDropReason, number>();
      deferred.set(reason, (deferred.get(reason) ?? 0) + 1);
      this._deferredMailboxDrops = deferred;
      return;
    }
    countMailboxDrops(metrics, actor?.constructor.name ?? 'unknown', reason, 1);
  }

  /**
   * Attribute the drops held back by {@link _onMailboxDrop} now that the
   * class name is settled.
   *
   * Called on both ends of `onCreate`: with the real name when the instance
   * was built, and with `'unknown'` when it was not.  The second is not the
   * placeholder this fix removed — it is the same word recovered as a real
   * signal, because a cell whose actor never came into existence genuinely
   * has no class, and dropping the counts instead would leave a counter
   * quietly short of what a caller's own `onDrop` saw.
   *
   * Closing the deferral window is the other half of the job, and is why the
   * flag is set before the early return: a cell whose actor failed to start
   * can keep receiving and shedding until it finishes terminating, and those
   * drops must count on the spot rather than pile into a tally nothing will
   * ever flush.
   */
  private _flushDeferredMailboxDrops(className: string): void {
    this._actorCreationSettled = true;
    const deferred = this._deferredMailboxDrops;
    if (deferred === null) return;
    this._deferredMailboxDrops = null;
    const metrics = this.system._metricsRegistry;
    if (metrics === null) return;
    for (const [reason, count] of deferred) {
      countMailboxDrops(metrics, className, reason, count);
    }
  }

  /**
   * Returns `void | Promise<void>` rather than always a promise, and every
   * caller awaits only what is actually thenable.
   *
   * An `async` method allocates a promise and a heap frame and costs a
   * microtask hop whether or not anything in it ever suspends — and the
   * common receive handler does not suspend: it counts something, updates
   * a field, forwards a message and returns nothing.  Three of these were
   * stacked on the path of every message (this one, `_dispatchToBehavior`,
   * and the `await` on the behavior itself), so a handler that returned
   * `undefined` still paid for two promises, two frames and three microtask
   * jobs before the next message could be touched.
   */
  private handleUserMessage(env: Envelope<TMessage>): void | Promise<void> {
    const message = env.message;

    if (message === (PoisonPill.instance as unknown as TMessage)) {
      return this.onTerminate();
    }
    if (message === (Kill.instance as unknown as TMessage)) {
      this.failToParent(new ActorKilledError(), message);
      return;
    }

    // Both instrumentation handles are read straight off the system rather
    // than through `metricsOf` / `tracerOf`, which walk the extension chain —
    // four such lookups per message is what #411 removes.  Read here, once,
    // and passed down: re-reading them inside the dispatch would reintroduce
    // the cost, and caching them on the cell would break the runtime swap
    // (DevTools installs and removes both while cells are draining).
    const metrics = this.system._metricsRegistry;
    // `null` is not "use the noop" here — it is "do not build the arguments".
    // The two literals below are the whole per-message metric allocation, and
    // they were being built at the call site for a noop that discards them.
    if (metrics !== null) {
      metrics.counter(
        'actor_messages_delivered_total', {},
        { help: 'Cumulative count of user messages delivered to actor onReceive.' },
      ).inc();
      // How long this message sat in the queue before its turn — the
      // companion to `actor_message_handler_seconds`, which measures only
      // what happens after.  A slow actor and a busy one look identical in
      // the handler histogram; they differ here.
      //
      // Two populations are skipped rather than mismeasured.  An envelope
      // with no stamp was queued before anything was reading stamps (metrics
      // switched on mid-flight, or a `prependUserMessages` replay), and a
      // replayed one carries the stamp of an arrival that predates its
      // current residency — see `Envelope.replayed`.  `Math.max` guards the
      // clock going backwards under an NTP step, which would otherwise put a
      // negative number into the histogram's sum and make the derived
      // average nonsense long after the correction.
      if (env.enqueuedAtMs !== undefined && env.replayed !== true) {
        metrics.histogram(
          'actor_mailbox_wait_seconds', {},
          {
            help: 'Time user messages spent queued in a mailbox before delivery, seconds.',
            buckets: MAILBOX_WAIT_BUCKETS_SECONDS,
          },
        ).observe(Math.max(0, Date.now() - env.enqueuedAtMs) / 1000);
      }
      // How deep the queue was when this message was picked — the
      // *distribution* `actor_mailbox_size` cannot be.  That gauge samples an
      // instant every 2 s and mints nothing below
      // `MAILBOX_DEPTH_REPORTING_FLOOR`, because the `path` label it needs to
      // say *which* actor is behind is only affordable that far up (#745).
      // The range it is blind on is 1-9 999, which is the range a burst
      // actually lives in, and a spike between two of its ticks is recorded
      // nowhere at all.  This family is the other half: no labels, so the
      // whole thing costs one series per bucket however many actors or
      // entities exist, and one observation per delivery, so nothing is
      // missed between samples.
      //
      // `+ 1` because the envelope has already been dequeued by the time it
      // gets here: `mailbox.size` is what is *still* waiting, and the depth a
      // reader means is the one that included this message.  It also makes 1
      // the floor rather than 0, so "quiet" is a bucket rather than an
      // absence.  `size` is O(1) on every mailbox shape in the tree — the base
      // reads a ring buffer's length, `PriorityMailbox` its ordered array's.
      metrics.histogram(
        'actor_mailbox_depth', {},
        {
          help: 'Queued user messages at the moment one was delivered, including itself.',
          buckets: MAILBOX_DEPTH_BUCKETS_MESSAGES,
        },
      ).observe(this.mailbox.size + 1);
    }

    // The tracer DOES fall back to the noop rather than being skipped: an
    // envelope can arrive from a peer that traces while this node does not,
    // and `startSpan` returning `NOOP_SPAN` is what keeps that message's
    // explain entry the shape it has always been.
    // Held separately from the noop fallback below: the span condition has to
    // be able to ask "is anything tracing at all?" without making a call.
    const activeTracer = this.system._tracer;
    const tracer = activeTracer ?? NOOP_TRACER;
    // Open a server-kind `actor.receive` span when tracing is enabled
    // and either we have a parent in the envelope or we're starting a
    // root.  Span is the "active" one for the duration of `behavior(message)`
    // so child tells from inside the handler get this span as parent.
    //
    // Lazily started once we know tracing is enabled and the envelope is an
    // "interesting" message (skip Terminated etc?  Spans for
    // system-message-shaped envelopes are still useful — the path is what
    // matters).  `null` parent → root span; envelope-supplied SpanContext →
    // child of the originating tell.
    //
    // A tooling actor is never part of the application's trace — not as a
    // root and not as a child.  Excluding it only from roots was not enough:
    // DevTools' probes receive event-stream publishes *during* an application
    // message, so they inherited its trace and reappeared in the middle of
    // the route.
    //
    // The `_traceRootSpans` read used to be justified in a comment claiming it
    // "costs one boolean instead of walking the extension chain".  It did the
    // opposite: `||` short-circuits on a *truthy* operand, so on the ordinary
    // path — no `env.trace`, no root recording — both earlier terms are falsy
    // and the third one ran, resolving the tracing extension a second time for
    // every message (#411).  With `tracer` already in hand it became a method
    // call on an object we hold — but on the ordinary path that object is the
    // noop, so it was still a virtual call per message to be told `null`.  The
    // null check in front of it answers the same question by reading a field
    // and short-circuits before the call whenever nothing is tracing.
    let span: Span | null = null;
    if (!this._internal
      && (env.trace || this.system._traceRootSpans || (activeTracer !== null && activeTracer.activeSpan()))) {
      // The sender and the payload are what turn a flame graph into a
      // readable message trail; the payload only when something is
      // watching, since serialising every message is not free.
      const attributes: Record<string, string> = {
        'actor.path': this.path.toString(),
        'actor.message.type': describeMessageType(message),
        'actor.sender': env.sender?.path.toString() ?? '',
      };
      if (this.system._traceMessagePayloads) {
        const payload = describeMessagePayload(message);
        if (payload !== null) attributes['actor.message.payload'] = payload;
      }
      span = tracer.startSpan('actor.receive', {
        parent: env.trace ?? undefined,
        kind: 'consumer',
        attributes,
      });
    }

    // Establish the MDC scope for the duration of `behavior(message)`.  Any
    // `tell`s issued from inside the handler snapshot this same context
    // (LocalActorRef + RemoteActorRef both read `LogContext.get()`), so the
    // trail propagates downstream without manual plumbing.  An empty context
    // skips the wrapper entirely — and skips the only closure on this path,
    // since `LogContext.run` needs a thunk and `_dispatchToBehavior` does not
    // (#411).
    //
    // Skipping it is only safe because the *turn* already runs under a cleared
    // context: `runReported` opens one `LogContext.runFresh` per turn, so the
    // `else` here means "no context", not "whatever store armed this turn"
    // (#718).  Reverse that and this branch silently inherits again.
    // `LogContext.run` is `run<T>(context, () => T): T` — it hands back
    // whatever the thunk returns, so a synchronous dispatch stays synchronous
    // through the MDC branch as well as around it.
    //
    // A recording span puts its `traceId` / `spanId` into that scope (#995), so
    // every line the handler logs joins its trace — the MDC integration
    // `Tracer.ts` promises.  Only on the tracing path: the `span === null` path
    // is the one above, unchanged, and a noop span's all-zero ids say nothing.
    const context = span !== null ? withSpanIds(env.context, span) : env.context;
    if (context) {
      return LogContext.run(context, () => this._dispatchToBehavior(env, span, tracer, metrics));
    }
    return this._dispatchToBehavior(env, span, tracer, metrics);
  }

  /**
   * Run the current behavior over one envelope, with the instrumentation the
   * caller already resolved.
   *
   * A private method rather than the closure it used to be, because a closure
   * is allocated per message and this one captured six variables (#411).  The
   * arguments are the same six, passed rather than captured — which costs
   * nothing, since arguments live on the stack while a closure's environment
   * lives on the heap.  It stays a separate method rather than being inlined
   * into {@link handleUserMessage} because the MDC branch needs to be able to
   * call it through `LogContext.run`.
   */
  private _dispatchToBehavior(
    env: Envelope<TMessage>,
    span: Span | null,
    tracer: Tracer,
    metrics: MetricsRegistry | null,
  ): void | Promise<void> {
    const message = env.message;
    this._currentSender = env.sender;
    this._currentEnvelope = env;
    // This one read stays unconditional, and the reason is a requirement rather
    // than an oversight: a recorder switched on from *inside* this handler was
    // off when the message started, so gating the read on "is anything
    // recording?" would leave that message with no way to know when it began —
    // and `handleTimeMs` for it would have to be invented.  There is no cheaper
    // source for the answer; the start of the handler is only knowable by
    // having read the clock at the start of the handler.  The end read in
    // {@link _dispatchEpilogue} *is* gated, because nothing reads a duration
    // nobody asked for.  See `tests/unit/devtools/ExplainPlan.test.ts` — "a
    // recorder switched on mid-handling still gets a real atMs (#411)" is the
    // test that forbids it.
    const startNs = performance.now();
    // Wall clock at the start — read only when a recorder is already on, so
    // the uninstrumented message still pays no `Date.now()` here (#411).
    //
    // #411 dropped the read outright and rebuilt the stamp in the epilogue as
    // `Date.now() - elapsedMs`.  That subtraction cannot be exact: the end read
    // floors to whole milliseconds while `elapsedMs` is fractional, so the
    // result sits up to 1 ms BEFORE the handling really began — always in that
    // direction, since truncation is one-sided.  Invisible in `atMs` alone and
    // fatal one field over, because `mailboxWaitMs` subtracts an integral
    // `enqueuedAtMs` from it: an idle actor, whose true wait is microseconds,
    // reported a negative wait for all but a handful of its messages, and
    // stamps ran backwards through a ring the panel sorts by them.
    //
    // So the read comes back, gated on its only reader rather than
    // unconditional — which is what #411 was actually measuring.
    const startedAtMs = this._explain !== null ? Date.now() : -1;
    // What the behavior actually sees.  Differs from `message` only for a
    // `watchWith` registration, which swaps the signal for the watcher's
    // own domain message just below.
    let delivered = message;
    let failure: Error | null = null;
    // A `Terminated` this cell is not going to honour is refused rather than
    // delivered — but it is still a dispatch, so it still ends in the epilogue,
    // exactly as it did when that epilogue was a `finally` and this was an
    // early `return` through it.  Two reasons reach it: the signal has no
    // provenance, or it names a subject we are not watching.  Both dead-letter
    // it on the way out (#1098), so neither is a silent drop.
    let consumed = false;
    let result: void | Promise<void> = undefined;
    try {
      if (message instanceof Terminated) {
        // Provenance first, before any watch bookkeeping is touched.  A watch
        // registration is retired here on the strength of one message, and the
        // message names its subject rather than proving anything about it — so
        // a `Terminated` anyone could construct was enough to convince a
        // watcher that a live actor had died, take its watch with it, and make
        // the genuine notification arrive later as unwatched (#769).
        //
        // Dead-lettered rather than dropped: an unbranded `Terminated` is
        // either a forgery or a caller forwarding a signal that was never
        // theirs to forward, and both are worth being able to see.  The
        // envelope's sender rides along, so the dead letter names whoever sent
        // it.
        if (!isFrameworkTerminated(message)) {
          this.system.deadLetters.tell(new DeadLetter(message, env.sender, this.self));
          consumed = true;
        } else {
          const key = watchKeyOf(message.actor);
          if (!this._watching.has(key)) {
            // Ours, but naming a subject this cell no longer watches — an
            // `unwatch` that lost the race with a death already queued, a
            // notification for a watch a restart outlived, or the replay of a
            // notification the behavior stashed, because the registration is
            // retired by the *first* delivery and a stash does not put it back
            // (#1098).  Whichever it was, the cell has nothing left to tell
            // them apart with, so this used to end as a silent drop: an actor
            // that parked a death while it was busy never heard about it
            // again and nothing anywhere said so.
            //
            // Dead-lettered like the no-provenance branch above, and for the
            // same reason `fundamentals/death-watch.mdx` gives: a notification
            // that cannot be delivered is visible rather than gone.  Not
            // redelivered — that would mean holding the registration open
            // across the stash, which is a different change and needs a seam
            // the typed `StashBuffer` does not have yet (#1319).
            this.system.deadLetters.tell(new DeadLetter(message, env.sender, this.self));
            consumed = true;
          } else {
            this._watching.delete(key);
            // The substitution belongs on the watcher, not on the dying cell:
            // that one notifies through `_watchers`, a set of *refs*, and has
            // no way to reach the per-watcher map.  Doing it here also covers
            // the immediate `Terminated` that `_addWatcher` sends when the
            // target is already gone, because `watchWith` records the message
            // before it registers.
            if (this._watchWithMessages.has(key)) {
              delivered = this._watchWithMessages.get(key) as TMessage;
              this._watchWithMessages.delete(key);
              // Re-point the envelope the stash would park at the message the
              // behavior is actually handed (#1098).  `watchWith` exists to
              // say "tell me in my own protocol", and a protocol message that
              // was parked has to come back — but `stash()` parks
              // `_currentEnvelope`, which still carried the signal, so the
              // replay met the retired-watch gate above and was consumed.  The
              // copy is what moves: `env` itself is untouched, so the trace
              // and the explain-plan entry for *this* dispatch still name the
              // death that caused it, and only the stashed copy reads as the
              // domain message it will replay as.
              this._currentEnvelope = { ...env, message: delivered };
            }
          }
        }
      }
      if (!consumed) {
        // The hand-over, and the only place a release fires (#1468): before
        // the behavior is called, so a handler that throws cannot skip it.
        // While no release is pending — always, for an actor no releasing
        // sender talks to — a message pays this one null compare and nothing
        // more: no closure, no clock read, no microtask.
        if (this._pendingReleases !== null) this._releaseBeforeHandOver(message);
        // The two signals go to their own hooks, past the behavior stack, so
        // `onReceive` — and any `become` — sees only the actor's protocol
        // (#662).  A `watchWith` message replaced its `Terminated` above and
        // is the actor's own, so it goes to the behavior like any other.
        const behavior = delivered instanceof Terminated
          ? signalTerminated(this.actor!, delivered)
          : delivered === ReceiveTimeout.instance
            ? signalReceiveTimeout(this.actor!)
            : this.behaviorStack[this.behaviorStack.length - 1]!;
        result = span
          ? tracer.withActiveSpan(span, () => behavior(delivered))
          : behavior(delivered);
      } else if (this._pendingReleases !== null) {
        // Refused and dead-lettered above, so never handed over: the release
        // is let go of without being called.
        this._takeRelease(message);
      }
    } catch (e) {
      // A handler that threw synchronously — or the watch bookkeeping above,
      // which stays inside the `try` so that a malformed `Terminated` reaches
      // supervision rather than the dispatcher's error sink, as it always did.
      failure = this._dispatchFailed(e, delivered, span);
    }

    if (consumed || failure !== null) {
      this._dispatchEpilogue(env, span, metrics, startNs, startedAtMs, failure);
      return;
    }
    // The fork, and the only place the two paths diverge.  `undefined` is the
    // overwhelmingly common return of a receive handler, and testing for a
    // `then` costs one property read — against the promise, the heap frame and
    // the microtask that an `await` would have cost unconditionally.
    if (result !== undefined && typeof (result as Promise<void>).then === 'function') {
      return (result as Promise<void>).then(
        () => {
          this._dispatchSucceeded(span);
          this._dispatchEpilogue(env, span, metrics, startNs, startedAtMs, null);
        },
        (e: unknown) => {
          const asyncFailure = this._dispatchFailed(e, delivered, span);
          this._dispatchEpilogue(env, span, metrics, startNs, startedAtMs, asyncFailure);
        },
      );
    }
    this._dispatchSucceeded(span);
    this._dispatchEpilogue(env, span, metrics, startNs, startedAtMs, null);
  }

  /**
   * The success tail, shared by both paths so that "the handler returned" has
   * one implementation rather than two transcriptions of it.
   */
  private _dispatchSucceeded(span: Span | null): void {
    this._resetReceiveTimer();
    if (span) span.setStatus('ok');
  }

  /**
   * The failure tail, shared the same way — a synchronous `throw` and a
   * rejected promise have to reach supervision by the same route, carrying the
   * same message identity, or the two paths are equivalent only until
   * something goes wrong.
   */
  private _dispatchFailed(cause: unknown, delivered: TMessage, span: Span | null): Error {
    const err = cause instanceof Error ? cause : new Error(String(cause));
    if (span) {
      span.recordException(err);
      span.setStatus('error', err.message);
    }
    // The message supervision is told about is the one the handler
    // actually choked on — under `watchWith` that is the domain message,
    // not the `Terminated` it replaced.
    this.failToParent(err, delivered);
    return err;
  }

  /**
   * Everything that has to happen once a dispatch is over, however it ended.
   *
   * This was a `finally` block, and a `finally` is precisely what a fork in the
   * control flow costs you: the synchronous path and the promise path cannot
   * share one.  A method keeps the guarantee the `finally` gave — every path
   * runs it, exactly once — without either path owning a copy of it.
   */
  private _dispatchEpilogue(
    env: Envelope<TMessage>,
    span: Span | null,
    metrics: MetricsRegistry | null,
    startNs: number,
    startedAtMs: number,
    failure: Error | null,
  ): void {
    if (span) span.end();
    // The next tick of a fixed-delay timer is armed from here, once this one is
    // done — handled or failed — and not when it fired (#921).
    if (env.timerTick !== undefined) this._timers?._onTickDone(env.timerTick);
    // The second clock read, and the one that can be skipped: its three
    // consumers below are each null-gated, so with metrics, the explain
    // recorder and the dispatch observer all off, this was a `performance.now()`
    // per message computing a number nobody would look at.  `schedule` has
    // gated its own read this way since #411.  `0` is never observed — every
    // reader of `elapsedMs` sits behind the same condition that produced it.
    const observer = this.system._dispatchObserver;
    const elapsedMs = metrics !== null || this._explain !== null || observer !== null
      ? performance.now() - startNs
      : 0;
    // Record handler duration in seconds — Prom convention.  Skipped
    // entirely, not sent to a noop, so the two literals are not built for
    // a call that discards them (#411).
    if (metrics !== null) {
      // Labelled by class, like the restart counter, so one slow handler among
      // a hundred healthy ones has a series of its own (#999).  Not by path:
      // under sharding that is one series per entity (#658).
      metrics.histogram(
        'actor_message_handler_seconds', { class: this.actor?.constructor.name ?? 'unknown' },
        {
          help: 'Time spent inside actor onReceive handlers, seconds.',
          buckets: ACTOR_MESSAGE_HANDLER_BUCKETS_SECONDS,
        },
      ).observe(elapsedMs / 1000);
    }
    // One null check on the hot path; the recorder only exists
    // while somebody is inspecting this actor.
    //
    // The stamp taken on the way in is used whenever there was one.  It is
    // missing for exactly one message — the one whose own handler switched
    // the recorder on, so `_explain` was null at the top and is not here —
    // and for that one the end read minus the duration is the only estimate
    // available.  `Math.ceil` undoes its bias rather than leaving it: the
    // error is known to lie in [0, 1) ms and to be one-directional, so
    // rounding up lands on the millisecond the clock would have shown at
    // the start, or the one after, and never on the one before.  That is
    // what keeps `mailboxWaitMs` from going negative here too.
    if (this._explain !== null) {
      this._recordExplain(
        env,
        startedAtMs >= 0 ? startedAtMs : Math.ceil(Date.now() - elapsedMs),
        elapsedMs,
        failure,
        span,
      );
    }
    // The whole-system profiler (#226).  Read directly off the system rather
    // than through the extension chain, and read once — the gate above needs
    // the same answer this call does.
    if (observer !== null) this._observeDispatch(observer, env, elapsedMs, failure);
    this._currentSender = null;
    this._currentEnvelope = null;
  }

  /* =============================== Supervision ============================== */

  private failToParent(cause: Error, message?: unknown): void {
    this.mailbox.suspend();
    if (this.state === 'running') this.state = 'suspended';
    for (const child of this._children.values()) child.enqueueSystem({ kind: 'suspend' });

    if (this._parent) {
      this._parent.enqueueSystem({ kind: 'failure', cause, child: this.self, message });
    } else {
      // Root guardian failed — terminate the system, then say so.
      this.enqueueSystem({ kind: 'terminate' });
      this._report('error', `Guardian ${this.path} failed; terminating system`, cause);
    }
  }

  private async onFailure(signal: FailureCommand): Promise<void> {
    const cause = signal.cause;
    const childRef = signal.child;
    const message = signal.message;
    const child = this.findChildByRef(childRef);
    if (!child) return;

    // The failing child's own options win, then this actor's strategy, then
    // the framework default.  `withSupervisorStrategy` states how *that*
    // actor is supervised, so it has to be read here, on the parent — the
    // child never gets to answer for its own failure.
    //
    // One consequence of expressing a per-child override through parent-side
    // machinery, deliberate: an `all-for-one` strategy in a child's options
    // still widens to every sibling — and then spends the group's shared
    // allowance in `registerRestart`, where a one-for-one failure spends only
    // the failing child's own (#917).
    //
    // Choosing a strategy and asking it for a directive both run user code.
    // A throw from either used to leave `onFailure` before any directive went
    // out, so the child — already suspended by `failToParent` — stayed
    // suspended for good, with a dispatcher error as the only trace (the
    // #914 family).  It is a failure of this actor, the supervisor, so it
    // escalates like one: this cell suspends its subtree and its own parent
    // decides, and whatever that decides — a restart stops the children, a
    // resume resumes them, a stop stops them — reaches the stranded child too.
    let strategy: SupervisorStrategy;
    let directive: Directive;
    try {
      strategy = child.blueprint.supervisorStrategy
        ?? this.actor?.supervisorStrategy()
        ?? defaultStrategy;
      directive = strategy.decider(cause);
    } catch (e) {
      const deciderError = e instanceof Error ? e : new Error(String(e));
      this.failToParent(deciderError, message);
      this._report('error', `supervisor strategy threw while deciding on a failure of ${child.path} — escalating`, deciderError);
      return;
    }

    const affected = strategy.scope === 'all-for-one'
      ? Array.from(this._children.values())
      : [child];

    // Act first, report second (#1749): the report runs user code — the
    // logger, the cause's own getters — and must not be able to cost the
    // failure its directive.
    let budgetSpent = false;
    switch (directive) {
      case Directive.Resume:
        for (const child of affected) child.enqueueSystem({ kind: 'resume' });
        break;
      case Directive.Restart: {
        const withinLimit = this.registerRestart(strategy, child);
        if (!withinLimit) {
          budgetSpent = true;
          for (const child of affected) child.enqueueSystem({ kind: 'terminate' });
        } else {
          for (const child of affected) child.enqueueSystem({ kind: 'recreate', cause });
        }
        break;
      }
      case Directive.Stop:
        for (const child of affected) child.enqueueSystem({ kind: 'terminate' });
        break;
      case Directive.Escalate:
        this.failToParent(cause, message);
        break;
    }

    this.reportChildFailure(child, cause, message, directive, budgetSpent);
    if (budgetSpent) {
      this._report(
        'warn',
        `Restart threshold exceeded (${strategy.maxRetries} in ${strategy.withinTimeRangeMs}ms) — stopping children`,
      );
    }
  }

  /**
   * Log one supervised failure of `child`, naming the actor, the message it
   * failed on, the cause and the directive taken (#916).
   *
   * Before this an actor that threw in `onReceive` and was restarted left no
   * line at any level — the only traces were an unlabelled counter in a
   * registry that is off by default and an event nothing subscribes to — so a
   * crash loop surfaced first as a downstream symptom.  Logged on the parent,
   * because the parent is where the directive is known, with the cause as an
   * argument so the logger renders its stack.
   *
   * `Resume` is a warning, everything else an error: a resumed actor keeps its
   * state and its next message, so nothing was lost but the one it failed on.
   * Throttled per child to one line per {@link FAILURE_LOG_INTERVAL_MS} — the
   * restart budget bounds a crash loop under the default strategy, but a
   * `Resume` decider or an unlimited budget does not, and an actor failing on
   * every message must not drown the log it is trying to appear in.  The next
   * line after a quiet interval counts what was held back.  The threshold
   * warning on a spent budget is not throttled; it fires once per stop.
   */
  private reportChildFailure(
    child: ActorCell<any>, cause: Error, message: unknown, directive: Directive, budgetSpent: boolean,
  ): void {
    const now = this.system.clock.now();
    if (child._failureLoggedAt !== null && now - child._failureLoggedAt < FAILURE_LOG_INTERVAL_MS) {
      child._failuresNotLogged++;
      return;
    }
    const notLogged = child._failuresNotLogged;
    child._failureLoggedAt = now;
    child._failuresNotLogged = 0;
    this._report(
      directive === Directive.Resume ? 'warn' : 'error',
      () => {
        const failedOn = message === undefined ? '' : ` handling ${describeMessageType(message)}`;
        const heldBack = notLogged === 0 ? '' : ` (${notLogged} further failures not logged since the last report)`;
        const outcome = budgetSpent ? `${directive} refused, restart budget spent — stop` : directive;
        return `${child.path} failed${failedOn}: ${cause.name}: ${cause.message} — ${outcome}${heldBack}`;
      },
      cause,
    );
  }

  /**
   * Ask the budget that `strategy` charges for one restart: the failing
   * child's own under one-for-one, the group's under all-for-one (#917).
   * Delegated rather than computed here: `RestartBudget` is the same sliding
   * window over the same two allowance fields, and keeping a second copy is
   * what let the two drift apart in the first place.  See
   * {@link _childRestartBudgets}.
   *
   * The window is measured on `system.clock`, not the budget's wall-clock
   * default: a parent under a `ManualScheduler` has to see "a minute passed"
   * when the test says so, or `withinTimeRangeMs` can only be crossed by
   * sleeping through it (#1019, #1424).
   */
  private registerRestart(strategy: SupervisorStrategy, child: ActorCell<any>): boolean {
    if (strategy.scope === 'all-for-one') {
      this._groupRestartBudget = this.budgetFor(this._groupRestartBudget, strategy);
      return this._groupRestartBudget.registerRestart();
    }
    const budgets = this._childRestartBudgets ??= new Map();
    const name = child.self.path.name;
    const budget = this.budgetFor(budgets.get(name) ?? null, strategy);
    budgets.set(name, budget);
    return budget.registerRestart();
  }

  /**
   * Forget the tallies of names with no live child that nothing can draw on
   * any more: one whose window holds no restart, and one with no window at
   * all, which would otherwise never empty.  Run whenever a child terminates,
   * so the map is bounded by the live children plus the names that failed
   * within their window.  See {@link _childRestartBudgets}.
   */
  private pruneRestartBudgets(): void {
    const budgets = this._childRestartBudgets;
    if (budgets === null) return;
    for (const [name, budget] of budgets) {
      if (this._children.has(name)) continue;
      if (!budget.windowed || !budget.holdsRestarts()) budgets.delete(name);
    }
    if (budgets.size === 0) this._childRestartBudgets = null;
  }

  /**
   * Keep `current` while it was built for the allowance `strategy` states,
   * else start a fresh tally.  By allowance, not by object: see
   * {@link RestartBudget.hasAllowanceOf}.
   */
  private budgetFor(current: RestartBudget | null, strategy: SupervisorStrategy): RestartBudget {
    if (current !== null && current.hasAllowanceOf(strategy)) return current;
    return new RestartBudget(strategy, this.system.clock);
  }

  private findChildByRef(ref: ActorRef): ActorCell<any> | null {
    for (const child of this._children.values()) if (child.self.equals(ref)) return child;
    return null;
  }

  private async onChildTerminated(signal: ChildTerminatedCommand): Promise<void> {
    const childRef = signal.child;
    const key = childRef.path.name;
    if (this._children.has(key)) this._children.delete(key);
    this.pruneRestartBudgets();
    // Any Terminated(childRef) owed to us was already delivered via the
    // child's watcher set in finalizeTermination — no double delivery here.

    // A restart parked here waiting for exactly this.  Checked before the
    // `terminating` guard below: a restarting cell is `restarting`, not
    // `terminating`, so the guard would return first and the restart would
    // never resume.
    if (this._pendingRecreate !== null && this._children.size === 0) {
      const parked = this._pendingRecreate;
      this._pendingRecreate = null;
      // A `terminate` that arrived while the restart was parked wins.  Both
      // halves of that matter: rebuilding here revives an actor that has been
      // ordered to stop, and — because `onTerminate` returns early on a cell
      // that is already `terminating` — the final stop then becomes a no-op,
      // so `finalizeTermination` never runs and `terminate()` never settles.
      if (this.state !== 'terminating' && this.state !== 'terminated') {
        await this.completeRecreate(parked.cause);
        return;
      }
    }

    if (this.state !== 'terminating') return;
    if (this._terminationOrder) {
      await this.terminateNextGroup();
      return;
    }
    if (this._children.size === 0) {
      await this.finalizeTermination();
    }
  }

  /* ========================= Receive-timeout plumbing ======================= */

  private _resetReceiveTimer(): void {
    // Asked before clearing, because this runs after every successfully handled
    // message and almost no actor sets a receive timeout.  The order is safe by
    // invariant rather than by luck: `_receiveTimeoutHandle` is only ever armed
    // below, after this same check, and the only two writers of
    // `_receiveTimeoutMs` — `setReceiveTimeout` and `cancelReceiveTimeout` —
    // both clear the handle on their way to a non-positive value.  So a
    // non-positive timeout always means there is no handle to clear.
    if (this._receiveTimeoutMs <= 0) {
      this._clearReceiveTimer();
      return;
    }
    this._clearReceiveTimer();
    // Through the system scheduler rather than a raw `setTimeout`, so a
    // `ManualScheduler` fires it: a receive timeout is a duration a test wants
    // to cross deliberately, and on the wall clock the only way to cross a
    // realistic one is to wait for it (#1424).
    const generation = this._receiveTimeoutGeneration;
    this._receiveTimeoutHandle = this.system.scheduler.scheduleOnceFunction(
      this._receiveTimeoutMs,
      () => { this.enqueueSystem({ kind: 'receiveTimeout', generation }); },
    );
  }

  /**
   * Cancel the timer and retire its generation, so a command it already
   * queued is recognised as stale when it is dispatched (#922).
   */
  private _clearReceiveTimer(): void {
    this._receiveTimeoutGeneration++;
    if (this._receiveTimeoutHandle) {
      this._receiveTimeoutHandle.cancel();
      this._receiveTimeoutHandle = null;
    }
  }
}

/** A bound the framework puts on a queue it builds — see `ActorCell._resolveMailboxBound`. */
type MailboxBound = {
  readonly capacity: number;
  readonly overflow: BoundedMailboxOverflow;
};

/**
 * @internal The single writer of `actor_mailbox_dropped_total`.
 *
 * Two sites in the cell report here — the drop observer, and the flush of the
 * drops deferred while no class was known.  A `WebsocketServerActor` used to
 * be a third, counting a frame a `reject` connection queue threw back at it;
 * `reject` reports through the observer like every other policy now (#919).
 * One function rather than one `counter(...)` call per site, so the family's
 * labels and help text cannot drift apart between them.
 */
function countMailboxDrops(
  metrics: MetricsRegistry, className: string, reason: MailboxDropReason, delta: number,
): void {
  metrics.counter(
    'actor_mailbox_dropped_total',
    { class: className, reason },
    { help: 'Cumulative count of user messages a mailbox discarded rather than queued.' },
  ).inc(delta);
}

/* ============================= Timer scheduler ============================ */

/** A running fixed-delay timer — see `CellTimerScheduler.startTimerWithFixedDelay`. */
type FixedDelayTimer<TMessage> = {
  readonly message: TMessage;
  readonly intervalMs: number;
  readonly generation: number;
};

class CellTimerScheduler<TMessage> implements TimerScheduler<TMessage> {
  private readonly handles = new Map<string, Cancellable>();
  /** Fixed-delay timers by key, whose next tick waits on the previous one (#921). */
  private readonly fixedDelay = new Map<string, FixedDelayTimer<TMessage>>();
  /** Distinguishes one start of a key from the next, so a stale tick re-arms nothing. */
  private generationCounter = 0;

  constructor(private readonly cell: ActorCell<TMessage>) {}

  startSingleTimer(key: string, message: TMessage, delayMs: number): void {
    this.cancel(key);
    const handle = this.cell.system.scheduler.scheduleOnce(
      delayMs, this.cell.self, message, null,
    );
    this.handles.set(key, handle);
  }

  /**
   * One tick at a time (#921).  This was `scheduleAtFixedRate` — a free-running
   * interval — so a handler slower than the interval accumulated ticks, and
   * under the default `drop-head` bound those ticks evicted the actor's real
   * work.  Now each tick is a one-shot that carries its timer's key and
   * generation on the envelope; {@link _onTickDone} arms the next one when the
   * cell has handled that tick, or a bound has dropped it.
   */
  startTimerWithFixedDelay(
    key: string,
    message: TMessage,
    intervalMs: number,
    initialDelayMs: number = intervalMs,
  ): void {
    this.cancel(key);
    const generation = ++this.generationCounter;
    this.fixedDelay.set(key, { message, intervalMs, generation });
    this.armFixedDelayTick(key, message, generation, initialDelayMs);
  }

  startTimerAtFixedRate(
    key: string,
    message: TMessage,
    intervalMs: number,
    initialDelayMs: number = intervalMs,
  ): void {
    this.cancel(key);
    const handle = this.cell.system.scheduler.scheduleAtFixedRate(
      initialDelayMs, intervalMs, this.cell.self, message, null,
    );
    this.handles.set(key, handle);
  }

  /**
   * @internal The cell is done with a fixed-delay tick — handled, or dropped by
   * a bound — so the next one may be armed, `intervalMs` from now.  Ignored
   * for a timer that was cancelled or restarted since, and while a tick is
   * already armed: a tick the actor stashed comes back through here a second
   * time when it is replayed.
   */
  _onTickDone(tick: TimerTick): void {
    const timer = this.fixedDelay.get(tick.key);
    if (timer === undefined || timer.generation !== tick.generation) return;
    const armed = this.handles.get(tick.key);
    if (armed !== undefined && !armed.isCancelled) return;
    this.armFixedDelayTick(tick.key, timer.message, timer.generation, timer.intervalMs);
  }

  private armFixedDelayTick(key: string, message: TMessage, generation: number, delayMs: number): void {
    const handle = this.cell.system.scheduler.scheduleOnceFunction(delayMs, () => {
      // Off the table before the tick is posted: a bound can drop it inside
      // this very call, and {@link _onTickDone} must then see no armed tick,
      // or it would leave the timer waiting on one that has already fired.
      if (this.handles.get(key) === handle) this.handles.delete(key);
      this.cell.postUserEnvelope({ message, sender: null, timerTick: { key, generation } });
    });
    this.handles.set(key, handle);
  }

  cancel(key: string): boolean {
    const stoppedFixedDelay = this.fixedDelay.delete(key);
    const handle = this.handles.get(key);
    // A fixed-delay timer between two ticks has a fired one-shot here and its
    // tick still queued; dropping the entry above is what stops it.
    if (!handle) return stoppedFixedDelay;
    this.handles.delete(key);
    if (stoppedFixedDelay) {
      handle.cancel();
      return true;
    }
    // The handle's own answer, not `true` unconditionally: a one-shot that
    // already fired has nothing left to cancel, and reporting otherwise made
    // "did I get there in time?" unanswerable (#642).
    return handle.cancel();
  }

  cancelAll(): void {
    for (const handle of this.handles.values()) handle.cancel();
    this.handles.clear();
    this.fixedDelay.clear();
  }

  isTimerActive(key: string): boolean {
    this.pruneSettled();
    return this.handles.has(key) || this.fixedDelay.has(key);
  }

  activeKeys(): string[] {
    this.pruneSettled();
    return Array.from(new Set([...this.handles.keys(), ...this.fixedDelay.keys()]));
  }

  /**
   * Drop handles whose schedule is over.
   *
   * A fired one-shot leaves its entry behind — nothing calls back into this
   * map when a timer runs — so `activeKeys()` listed timers that were long
   * gone and, for an actor that cycles through timer keys, the map grew for
   * the life of the actor.  Pruning on read rather than on a timer callback
   * keeps the scheduler unaware of its callers; the map is small and these
   * are not hot paths.
   */
  private pruneSettled(): void {
    for (const [key, handle] of this.handles) {
      if (handle.isCancelled) this.handles.delete(key);
    }
  }
}
