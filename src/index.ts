/*
 * actor-ts — an actor-model framework for TypeScript on Bun.
 *
 *   Quick start:
 *     import { ActorSystem, Actor } from 'actor-ts';
 *
 *     class Hello extends Actor<string> {
 *       onReceive(message: string) { console.log('hello', message); }
 *     }
 *
 *     const system = ActorSystem.create('demo');
 *     const ref = system.spawn(Hello, 'hello');
 *     ref.tell('world');
 *     await system.terminate();
 */

// Option<T> — explicit "might not have a value" type.
export {
  Some,
  None,
  none,
  some,
  fromNullable,
  fromPredicate,
  firstSome,
} from './util/Option.js';
export type { Option } from './util/Option.js';

// Lazy<T> — Scala-style `lazy val`: compute once on first .get(), memoise.
export { Lazy, lazy } from './util/Lazy.js';

// Try<T> — Success<T> / Failure wrapper for synchronous throwing computations.
export {
  Success,
  Failure,
  success,
  failure,
  tryOf,
  trySequence,
} from './util/Try.js';
export type { Try } from './util/Try.js';

// Either<L, R> — right-biased disjoint union for typed-error flows.
export {
  Left,
  Right,
  left,
  right,
  eitherOf,
  eitherSequence,
} from './util/Either.js';
export type { Either } from './util/Either.js';

// BidirectionalMap<K, V> — a Map that also answers value → key, keeping the
// inverse index in step for you.  Persists as a real instance.
export { BidirectionalMap } from './util/BidirectionalMap.js';
export type { BidirectionalMapJson } from './util/BidirectionalMap.js';

// BidirectionalMultiMap<L, R> — the same idea for a many-to-many relation:
// drop a participant on one side and it leaves no trace on the other.
export { BidirectionalMultiMap } from './util/BidirectionalMultiMap.js';
export type { BidirectionalMultiMapJson } from './util/BidirectionalMultiMap.js';

// RingBuffer<T> — a FIFO queue whose removal from the front is O(1) instead of
// the O(n) reindex `Array.prototype.shift()` performs.  Backs both mailbox
// queues and the ThroughputDispatcher work queue; exported because a queue
// that stays fast when it gets deep is not framework-specific.
export { RingBuffer } from './util/RingBuffer.js';

export { OptionsBuilder } from './util/OptionsBuilder.js';
export { OptionsValidator, OptionsError } from './util/OptionsValidator.js';

// Random strings — crypto entropy, no modulo bias, exact length, and an optional
// collision predicate that redraws for you.  The same source the framework names
// its own actors and reply refs from.
export { randomString, randomHex, randomId, randomUuid } from './util/RandomString.js';
export type { ExistsPredicate, RandomStringOptions } from './util/RandomString.js';

// safeStringify — JSON.stringify for log and error paths, which cannot throw.
export { safeStringify } from './util/SafeStringify.js';

// URL redaction for log and error paths.  The framework runs every connection
// URL it reports through these; exported so an application's own log line — or
// a MultiSinkLogger `transform` — can hold the same line.
export {
  redactErrorCredentials,
  redactParsedUrlCredentials,
  redactUrlCredentials,
  redactedUrlLabel,
} from './util/RedactUrlCredentials.js';

// lazyImportModule — import an optional peer dependency, or fail with a message
// that names the package and how to install it.
export { lazyImportModule } from './util/LazyImport.js';
export type { LazyImportOptions } from './util/LazyImport.js';

// Core API
export { Actor } from './Actor.js';
export { ActorRef, Nobody, NobodyRef } from './ActorRef.js';
export { ActorPath } from './ActorPath.js';
export { ActorSelection, parseSelectionPath } from './ActorSelection.js';
export { ActorSystem } from './ActorSystem.js';
export type { TerminateOptions } from './ActorSystem.js';
export { ActorSystemOptions, ActorSystemOptionsBuilder } from './ActorSystemOptions.js';
export type { ActorSystemOptionsType } from './ActorSystemOptions.js';
export type { ActorContext, Receive, TimerScheduler } from './ActorContext.js';
export { StashOverflowError, StashOutsideHandlerError } from './ActorContext.js';
export { ThrottleOptions, ThrottleOptionsBuilder, ThrottleOptionsValidator } from './ThrottleOptions.js';
export type { ThrottleOptionsType, ThrottleOnExcess } from './ThrottleOptions.js';
export { ActorOptions, ActorOptionsBuilder, ActorOptionsValidator } from './ActorOptions.js';
export type { ActorOptionsType, MailboxFactory } from './ActorOptions.js';
export type { ActorClassOrFactory, ActorFactory } from './Actor.js';
export type { EntityContext } from './EntityContext.js';

// Supervision
export {
  Directive,
  OneForOneStrategy,
  AllForOneStrategy,
  RestartBudget,
  defaultStrategy,
  stoppingStrategy,
  escalatingStrategy,
  decideBy,
  ActorInitializationError,
  DeathPactError,
} from './Supervision.js';
export type { Decider, SupervisorStrategy, StrategyOptions } from './Supervision.js';

// Runtime services
export { SystemClock, systemClock } from './Clock.js';
export type { Clock } from './Clock.js';
export { Scheduler } from './Scheduler.js';
export type { Cancellable, SchedulerErrorSink } from './Scheduler.js';
export {
  Dispatchers,
  HybridDispatcher,
  ImmediateDispatcher,
  MicrotaskDispatcher,
  ThroughputDispatcher,
} from './Dispatcher.js';
export type { Dispatcher, DispatcherErrorSink } from './Dispatcher.js';
export { EventStream } from './EventStream.js';
export { EventKey } from './EventKey.js';
export type { EventChannel, EventClass, KindOf } from './EventKey.js';
export { ConsoleLogger, NoopLogger, JsonLogger, LogLevel, DISPLAY_NAME_FIELD } from './Logger.js';
export type { Logger, JsonLogSink } from './Logger.js';
export { LogContext } from './LogContext.js';
export type { LogContextData, LogContextEntry } from './LogContext.js';



// System messages
export {
  PoisonPill,
  Kill,
  Terminated,
  ReceiveTimeout,
  DeadLetter,
  ActorLifecycleEvent,
  ActorStarted,
  ActorStopped,
  ActorRestarted,
  DispatcherError,
  SchedulerError,
  ActorKilledError,
  AskTimeoutError,
} from './SystemMessages.js';
export type { DeadLetterAttribution } from './SystemMessages.js';

// Patterns — Success / Failure live in util/Try.js (already exported above).
export {
  gracefulStop,
  pipeTo,
  after,
  retry,
  CircuitBreaker,
  CircuitBreakerOpenError,
  CircuitBreakerTimeoutError,
  CircuitBreakerOptions,
  CircuitBreakerOptionsBuilder,
  CircuitBreakerOptionsValidator,
  CircuitBreakerExtension,
  CircuitBreakerExtensionId,
  DEFAULT_CIRCUIT_BREAKER_ID,
  readCircuitBreakerOptionsFromConfig,
  circuitBreakerKeysUnder,
  exponentialBackoff,
  linearBackoff,
  BackoffSupervisor,
  BackoffSupervisorOptions,
  BackoffSupervisorOptionsBuilder,
  BackoffSupervisorOptionsValidator,
} from './pattern/index.js';
export type {
  PipeToOptions,
  CancellablePromise,
  RetryOptions,
  CircuitBreakerKeys,
  CircuitBreakerOptionsType,
  CircuitState,
  BackoffPolicy,
  ExponentialBackoffOptions,
  LinearBackoffOptions,
  BackoffSupervisorOptionsType,
  ResetCounter,
  ForwardStrategy,
  TerminationTrigger,
} from './pattern/index.js';
export {
  Router,
  Broadcast,
  roundRobinStrategy,
  randomStrategy,
  broadcastStrategy,
  smallestMailboxStrategy,
} from './Router.js';
export type { RoutingStrategy, RouterState } from './Router.js';
export {
  ScatterGatherOptions,
  ScatterGatherOptionsBuilder,
  ScatterGatherOptionsValidator,
} from './ScatterGatherOptions.js';
export type { ScatterGatherOptionsType } from './ScatterGatherOptions.js';


// Configuration (HOCON with code overrides).  `ConfigKeys` is the typed list
// of paths the framework reads — the single source of truth `reference.conf`
// is checked against — so an application layering its own HOCON on top needs
// to name it rather than retype the strings (#1403).
export {
  Config,
  ConfigError,
  ConfigKeys,
  parseDuration,
  parseSize,
  parseHocon,
  resolveSubstitutions,
  deepMerge,
  isPlainObject,
  REFERENCE_CONF,
} from './config/index.js';
export type { LoadOptions, ConfigObject, ConfigValue } from './config/index.js';


// Extensions mechanism.
export { Extensions, extensionId } from './Extension.js';
export type { Extension, ExtensionId } from './Extension.js';

// Coordinated Shutdown (phase-ordered graceful termination).
export {
  CoordinatedShutdown,
  CoordinatedShutdownId,
  Phases,
  Reason,
  UnknownReason,
  ActorSystemTerminateReason,
  ClusterLeavingReason,
  ClusterDowningReason,
  ClusterJoinUnsuccessfulReason,
  ProcessTerminateReason,
} from './CoordinatedShutdown.js';
export type { ShutdownTask, PhaseDefinition } from './CoordinatedShutdown.js';

// Coordinated Startup (the phase graph the system runs as the last step of
// `create`, awaited through `system.whenReady()` — #1473).
export {
  CoordinatedStartup,
  CoordinatedStartupId,
  StartupPhases,
  StartupFailedReason,
} from './CoordinatedStartup.js';
export type { StartupTask } from './CoordinatedStartup.js';
export {
  CoordinatedStartupOptions,
  CoordinatedStartupOptionsBuilder,
  CoordinatedStartupOptionsValidator,
  DEFAULT_STARTUP_PHASE_TIMEOUT_MS,
} from './CoordinatedStartupOptions.js';
export type {
  CoordinatedStartupOptionsType,
  StartupTaskRegistration,
} from './CoordinatedStartupOptions.js';

// Parallelism — actors on worker threads from configuration alone (#1563).
// Folded into the root rather than published as a subpath, like
// `diagnostics`: one options family a consumer meets while configuring the
// system, the extension id for `system.extension(...)`, and the pending ref
// because `instanceof` on what `spawn` returned is a legitimate question for
// a test to ask.  Everything the folded barrel emits is here, which
// `tests/unit/ExportSurface.test.ts` holds it to.
export {
  ParallelismExtension,
  ParallelismExtensionId,
  ParallelismOptions,
  ParallelismOptionsBuilder,
  ParallelismOptionsValidator,
  PendingRemoteActorRef,
  DEFAULT_PARALLELISM_WORKERS,
  DEFAULT_PARALLELISM_OFFLOAD,
  DEFAULT_PARALLELISM_PLACEMENT,
  DEFAULT_PARALLELISM_LEADER,
  DEFAULT_PARALLELISM_SPAWN_TIMEOUT_MS,
  DEFAULT_PARALLELISM_BUFFER_SIZE,
} from './parallelism/index.js';
// Function-level offload (#1558): what `context.offload(task, args)` needs
// in scope — the task naming, the extension id and the errors a run rejects
// with.  The pool class and its options family stay on `actor-ts/worker`.
export {
  defineOffloadTask,
  OffloadExtensionId,
  OffloadTaskError,
  OffloadArgumentsError,
  OffloadQueueFullError,
  OffloadTimeoutError,
  OffloadAbortedError,
  OffloadWorkerLostError,
  OffloadPoolUnavailableError,
} from './worker/index.js';
export type { OffloadTask, OffloadRunOptions } from './worker/index.js';
export type {
  ParallelismOptionsType,
  PlacementStrategy,
  MeshLeader,
  ParallelismSpawnMessage,
  ParallelismSpawnedMessage,
  ParallelismSpawnFailedMessage,
  ParallelismTerminateMessage,
  ParallelismTerminatedMessage,
  ParallelismWireMessage,
} from './parallelism/index.js';

// Dead-letter queue — capture, inspection and replay of undeliverable
// messages.  Reached at runtime through `system.deadLetterQueue`; what the
// barrel carries is the class, the entry/filter shapes an application names
// when it reads them, and the options family that configures the thing.
export {
  DEAD_LETTER_STORES,
  DEFAULT_DEAD_LETTER_MAX_ENTRIES,
  DEFAULT_DEAD_LETTER_MAX_REPLAYS,
  DEFAULT_DEAD_LETTER_RETENTION_MS,
  DEFAULT_DEAD_LETTER_STORE,
  DeadLetterQueue,
  DeadLetterQueueOptions,
  DeadLetterQueueOptionsBuilder,
  DeadLetterQueueOptionsValidator,
  defaultDeadLetterPersistenceId,
  readDeadLetterQueueOptionsFromConfig,
} from './deadletters/index.js';
export type {
  CapturedPayload,
  DeadLetterEntry,
  DeadLetterFilter,
  DeadLetterPayload,
  DeadLetterQueueOptionsType,
  DeadLetterReplayResult,
  DeadLetterStore,
  DegradedPayload,
  DegradedPayloadResult,
  QuarantinedResult,
  ReplayedResult,
  UnknownEntryResult,
  UnresolvedRecipientResult,
} from './deadletters/index.js';

// Diagnostics — `actor-ts.diagnostics.*`, what the runtime says about
// itself: the dead-letter log record and its throttle, the boot config dump,
// and the three debug traces.  The family is reachable so
// `ActorSystemOptions.withDiagnostics(...)` has something to name, and so the
// published defaults can be read back rather than restated;
// `configDumpLines` renders the same text the boot dump writes, for an
// application that wants it at a moment of its own choosing.
export {
  configDumpLines,
  startupRecordLine,
  DEFAULT_DEBUG_EVENT_STREAM,
  DEFAULT_DEBUG_LIFECYCLE,
  DEFAULT_DEBUG_UNHANDLED,
  DEFAULT_LOG_CONFIG_ON_START,
  DEFAULT_LOG_DEAD_LETTERS,
  DEFAULT_LOG_DEAD_LETTERS_DURING_SHUTDOWN,
  DEFAULT_LOG_DEAD_LETTERS_SUSPEND_DURATION_MS,
  DiagnosticsOptions,
  DiagnosticsOptionsBuilder,
  DiagnosticsOptionsValidator,
  readDiagnosticsOptionsFromConfig,
  DEFAULT_MESSAGE_BOUNDARY_SERIALIZER_ROUND_TRIP,
  DEFAULT_MESSAGE_BOUNDARY_STRUCTURED_CLONE,
  MessageBoundaryOptions,
  MessageBoundaryOptionsBuilder,
  MessageBoundaryOptionsValidator,
  readMessageBoundaryOptionsFromConfig,
  MessageBoundaryCheck,
  MessageBoundaryError,
  describeMessageType,
  structuredCloneProblem,
} from './diagnostics/index.js';
export type {
  DiagnosticsOptionsType,
  ResolvedDiagnostics,
  MessageBoundaryMode,
  MessageBoundaryOptionsType,
  MessageBoundaryHost,
} from './diagnostics/index.js';

// ProcessSignal — the POSIX signal names `installProcessHooks` and the
// cluster bootstrap's `shutdownOnSignals` accept.  A verbatim mirror of
// `NodeJS.Signals`, so the published types need no `@types/node`.
export type { ProcessSignal } from './util/ProcessSignal.js';








// Mailboxes: the unbounded base (the default since #1148) and its variants.
export {
  Mailbox,
  DroppingMailbox,
  BoundedMailbox,
  MailboxFullError,
  PriorityMailbox,
  BoundedMailboxOptions,
  BoundedMailboxOptionsBuilder,
  BoundedMailboxOptionsValidator,
  PriorityMailboxOptions,
  PriorityMailboxOptionsBuilder,
  PriorityMailboxOptionsValidator,
  ControlAwareMailbox,
  ControlAwareMailboxOptions,
  ControlAwareMailboxOptionsBuilder,
  ControlAwareMailboxOptionsValidator,
} from './mailbox/index.js';
export type {
  DropReportingMailbox,
  Envelope,
  MailboxDropObserver,
  MailboxDropReason,
  BoundedMailboxOptionsType,
  BoundedMailboxOverflow,
  PriorityMailboxOptionsType,
  PriorityMailboxOverflow,
  PriorityFunction,
  ControlAwareMailboxOptionsType,
} from './mailbox/index.js';




// Typed Behaviors DSL (functional facade over the OO Actor API).
export {
  Behaviors,
  TypedActor,
  typedActor,
  same,
  stopped,
  unhandled,
  empty,
  ignore,
} from './typed/index.js';
export type {
  Behavior,
  BehaviorInterceptor,
  BehaviorInterceptorTarget,
  Signal,
  StashBuffer,
  TypedActorContext,
  ReceiveBehavior,
  SetupBehavior,
  WithTimersBehavior,
  WithStashBehavior,
  SuperviseBehavior,
  InterceptBehavior,
  SameBehavior,
  StoppedBehavior,
  UnhandledBehavior,
  EmptyBehavior,
  IgnoreBehavior,
  SuperviseBuilder,
  LogMessagesOptions,
} from './typed/index.js';

