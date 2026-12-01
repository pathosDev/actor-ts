import { OptionsBuilder } from '../util/OptionsBuilder.js';
import { OptionsValidator } from '../util/OptionsValidator.js';
import { ConfigError } from '../config/Config.js';
import type { Config } from '../config/Config.js';
import { ConfigKeys } from '../config/ConfigKeys.js';
import { ClusterReadinessOptionsValidator } from './ClusterReadiness.js';
import type { ClusterReadinessOptions } from './ClusterReadiness.js';
import type { ActorSystemOptionsType } from '../ActorSystemOptions.js';
import type { SeedProvider } from '../discovery/index.js';
import type { DurableStateStore } from '../persistence/DurableStateStore.js';
import type { ClusterOptionsType } from './ClusterOptions.js';
import type { StableObservationTuning } from './bootstrap/StableObservationOptions.js';
import type { ProcessSignal } from '../util/ProcessSignal.js';

/**
 * Built-in timeout for {@link ClusterBootstrapOptionsType.awaitReady} when it
 * is `true` rather than a number of milliseconds — how long `bootstrap`
 * waits for the node to reach `up` before giving up.
 */
export const DEFAULT_AWAIT_READY_MS = 5_000;

/**
 * The `discovery:` values `actor-ts.cluster.bootstrap.discovery.method` can
 * name — the string half of {@link ClusterBootstrapOptionsType.discovery},
 * since the object halves (a `SeedProvider`, a `{ providers }` chain) are
 * shapes HOCON cannot express.
 *
 * One list, three consumers: the option's own type is
 * {@link DiscoveryMethod}, the reader validates against this array, and the
 * published enum in `reference.conf` is documented from it.  A second copy
 * anywhere would be a place for the three to drift.
 */
export const DISCOVERY_METHODS = ['auto', 'kubernetes', 'dns', 'config'] as const;

/** One of {@link DISCOVERY_METHODS}. */
export type DiscoveryMethod = (typeof DISCOVERY_METHODS)[number];

/**
 * Built-in default for {@link ClusterBootstrapOptionsType.discovery} — the
 * env-driven ladder rather than one pinned provider.
 *
 * Named out of the two `?? 'auto'` literals in `ClusterBootstrap` so
 * `actor-ts.cluster.bootstrap.discovery.method` has a constant to be pinned
 * against (#860).  `'auto'` is also why the published enum lists four values
 * and not the issue's three: a key that could not express the behaviour the
 * framework already ships would be a trap, not a knob.  Annotated rather than
 * inferred so a typo here is a compile error rather than a fifth method.
 */
export const DEFAULT_DISCOVERY_METHOD: DiscoveryMethod = 'auto';

/**
 * Built-in default for {@link ClusterBootstrapOptionsType.newClusterEnabled}
 * — on, so a deployment's first start and single-node development need no
 * configuration to form a cluster (#860).  The cost of on is carried by the
 * warning `bootstrapCluster` logs at every start while it is, not by the
 * default: a default of off would make every first start fail.
 */
export const DEFAULT_NEW_CLUSTER_ENABLED = true;

/**
 * Built-in default for {@link ClusterBootstrapOptionsType.allowNewCluster} —
 * off: a node that remembers a cluster does not found another unless told to
 * once, for one start (#1549).
 */
export const DEFAULT_ALLOW_NEW_CLUSTER = false;

/**
 * Options accepted by {@link Cluster.bootstrap}.  Everything is
 * optional except `name`; sensible defaults turn the call into a
 * single-line hello-cluster.  Build one with {@link ClusterBootstrapOptions}.
 *
 * **What a bootstrap forwards (#860).**  Beside the fields that are its own —
 * discovery, stable observation, `newClusterEnabled`, readiness, the signal
 * handlers, the receptionist — it carries a fixed set of the fields of the two
 * option types it builds a node from, under their names there:
 *
 *   - to `ActorSystem.create`: `logger`, `otelLogs`, `logSinks`, `logLevel`,
 *     `config`, `configFile`, `persistence`;
 *   - to `Cluster.join`: `host`, `port`, `advertisedHost`, `advertisedPort`
 *     (each resolved through its own chain first), `transport`, the seeds
 *     (`seeds`, or what discovery found), `roles`, `appVersion`,
 *     `failureDetector`, `failureDetectorAutoDown`, `gossipIntervalMs`,
 *     `downing`, `splitBrainResolver`, `shutdownAfterUnsuccessfulJoinMs`.
 *
 * Each travels only when it is set.  Whatever is forwarded is an explicit
 * option and outranks the config file in the system's and the join's merge,
 * so an unset field forwarded as a default would shadow the file without a
 * word — the #836 defect.  `selfElection` is not among them: it is the
 * bootstrap's own decision, derived from stable observation and
 * `newClusterEnabled`.
 *
 * **Every other field of `ClusterOptionsType` and `ActorSystemOptionsType` is
 * HOCON-only on this path** — set under `actor-ts.cluster.*`,
 * `actor-ts.remote.*` or the system's own blocks, in `application.conf` or
 * through `config` / `configFile`.  Nothing is lost by that: the system and
 * the join read their keys themselves, so a HOCON-only field reaches a
 * bootstrapped node with the precedence it has on a direct join.  Forwarding
 * every field instead would make this a second copy of two option types,
 * where each forwarded field is one more place a change to its target has to
 * remember, and a forward that is missed or made unconditional is silent —
 * the target still validates and the file still parses.  The set is what an
 * application decides in code: the node's identity, its membership, how
 * failures are handled, the join's deadline and where the logs go.  What
 * HOCON cannot express (a dispatcher instance, a scheduler, startup tasks)
 * needs `ActorSystem.create` + `Cluster.join`.  The config profile, which no
 * file can select for itself, still answers to `ACTOR_TS_PROFILE`, and the
 * project `reference.conf`, the secrets file and the `.env` file answer to
 * `ACTOR_TS_REFERENCE_CONFIG`, `ACTOR_TS_SECRETS_CONF` and `ACTOR_TS_ENV_FILE`
 * (#1769).
 */
export type ClusterBootstrapOptionsType = {
  /* ----------------------------- System -------------------------------- */

  /** ActorSystem name. */
  readonly name: string;

  /** Optional logger / log level / config overrides — forwarded to `ActorSystem.create`. */
  readonly logger?: ActorSystemOptionsType['logger'];
  readonly logLevel?: ActorSystemOptionsType['logLevel'];
  readonly config?: ActorSystemOptionsType['config'];
  readonly configFile?: ActorSystemOptionsType['configFile'];
  readonly persistence?: ActorSystemOptionsType['persistence'];

  /**
   * The system logger built from the OpenTelemetry Logs API — see
   * `ActorSystemOptionsType.otelLogs` (#1466).  The system builds it, so
   * `actor-ts.tracing.logger-name` / `logger-version` layer under these
   * options as they do on `ActorSystem.create`.  {@link logger} wins over it;
   * it wins over {@link logSinks} and the `actor-ts.logger.sinks.*` block.
   */
  readonly otelLogs?: ActorSystemOptionsType['otelLogs'];

  /**
   * Log destinations, wrapped in a `MultiSinkLogger` by the system — see
   * `ActorSystemOptionsType.logSinks`.  Set, the list replaces the
   * `actor-ts.logger.sinks.*` block wholesale, an empty list included; unset,
   * the block decides.
   */
  readonly logSinks?: ActorSystemOptionsType['logSinks'];

  /**
   * Whether the bootstrap helper installs `SIGTERM` + `SIGINT`
   * handlers that call the returned `shutdown()` once.  Set
   * to a list of signals to customise, or to `false` to disable.
   *
   * Left unset, the default comes from
   * `actor-ts.coordinated-shutdown.run-by-process-signals` (itself `true`),
   * so a deployment can take the handlers off every bootstrapped node from
   * its config file.  Any value here is explicit and wins over that key.
   */
  readonly shutdownOnSignals?: boolean | ReadonlyArray<ProcessSignal>;

  /* ----------------------------- Cluster ------------------------------- */

  /**
   * The interface to bind — **and, unless {@link advertisedHost} says
   * otherwise, the address this node gossips for peers to dial back.**
   *
   * That second half is the part worth reading twice.  The value does not stay
   * a bind target: it becomes `selfAddress`, which travels in every gossip
   * frame, every heartbeat and every member record, and which the
   * stable-observation election orders on.  Naming one routable host here is
   * the ordinary case and covers both jobs; naming a wildcard binds every
   * interface and leaves the advertised address to be derived (#944).
   *
   * Resolution order for the bind host — the framework's usual precedence
   * with the environment appended at the bottom (#1435):
   *   1. `options.host`
   *   2. `actor-ts.remote.tcp.host`
   *   3. `process.env.CLUSTER_HOST`
   *   4. `process.env.POD_IP` (Kubernetes, via the downward API)
   *   5. `process.env.HOSTNAME`
   *   6. `DEFAULT_BIND_HOST` (`'0.0.0.0'`, in `ClusterOptions.ts`)
   *
   * The key sits above the variables, as `actor-ts.discovery.*` does above
   * the `CLUSTER_*` variables discovery reads, and ships comment-only for the
   * same reason: a published value would be the config layer on every node
   * and leave the variables below it unreachable.  A deployment that wants a
   * variable to win over its own file lifts it with a substitution —
   * `host = ${?CLUSTER_HOST}` — which is a read during parsing, not a fourth
   * layer.
   *
   * Two caveats on the environment stages, both of which cost a cluster when
   * they are assumed away.  `POD_IP` exists only if the pod spec exports it —
   * it is not automatic.  And `HOSTNAME` is a *shell* variable: Docker and
   * Kubernetes put it in the environment, but a service started by systemd or
   * a process manager on a plain host sees `process.env.HOSTNAME === undefined`.
   * Even when present it is the pod name, which resolves under a StatefulSet
   * with a headless service and nowhere else — under a Deployment it is a name
   * no peer can dial.
   */
  readonly host?: string;

  /**
   * The address peers dial, when it differs from the bound interface (#944).
   *
   * The Kubernetes shape, and the reason the two are separate fields: bind
   * `0.0.0.0` because the pod does not know its address, advertise `POD_IP`
   * because that is the one the platform assigned. A wildcard is rejected
   * here — an address meaning "every interface" identifies nothing, and every
   * node that claimed it would claim the same string.
   *
   * Unset resolves through `actor-ts.remote.tcp.advertised-host`, then
   * {@link host} (when that is not a wildcard), then `CLUSTER_HOST` /
   * `POD_IP` / `HOSTNAME`, then loopback — the chain `Cluster.join` runs, so
   * the identity the bootstrap elects on is the one the node announces.
   */
  readonly advertisedHost?: string;

  /**
   * The port to bind — and, unless {@link advertisedPort} overrides it, the
   * port peers dial.  Resolution order, the same shape as {@link host}'s
   * (#1435): `options.port`, then `actor-ts.remote.tcp.port`, then
   * `process.env.CLUSTER_PORT` (when present and a positive integer), then
   * `DEFAULT_PORT` (`2552`, in `ClusterOptions.ts`).  A port in the file
   * therefore outranks `CLUSTER_PORT`; the variable answers on a node whose
   * file names none.
   */
  readonly port?: number;

  /**
   * The port peers dial, when it differs from the bound one (#845).
   *
   * The published-container-port shape: the process listens on 2552 and the
   * outside world reaches it on whatever `docker run -p 3000:2552` published,
   * so 3000 is what belongs in the seed lists and the gossip frames.  There is
   * no environment stage behind it — unlike {@link port}, which reads
   * `CLUSTER_PORT` — because no platform publishes the mapping anywhere a
   * process can read it.
   *
   * Unset means `actor-ts.remote.tcp.advertised-port`, and without that the
   * same as {@link port}.
   */
  readonly advertisedPort?: number;

  /** Transport override.  Default: `TcpTransport`. */
  readonly transport?: ClusterOptionsType['transport'];

  /**
   * Explicit seed list.  When set, `discovery` is ignored and the
   * cluster contacts exactly these addresses.
   */
  readonly seeds?: ReadonlyArray<string>;

  /**
   * Discovery strategy.  Values:
   *
   *   - `'auto'` (default) — the {@link autoDiscovery} ladder.
   *   - `'kubernetes' | 'dns' | 'config'` — pin to a single provider.
   *   - a `SeedProvider` instance — use as-is.
   *   - `{ providers: [...] }` — assemble a custom aggregate chain.
   *
   * Unset, the string half falls through to
   * `actor-ts.cluster.bootstrap.discovery.method` and then to
   * {@link DEFAULT_DISCOVERY_METHOD}; the two object halves are code-only,
   * since HOCON cannot express either.  Whichever provider results reads its
   * own settings from `actor-ts.discovery.*` and then from the `CLUSTER_*`
   * variables (#860).
   *
   * Ignored when `seeds` is set.
   */
  readonly discovery?:
    | DiscoveryMethod
    | SeedProvider
    | { readonly providers: ReadonlyArray<SeedProvider> };

  /**
   * Addresses the DNS seed provider may hand back (#1107) — CIDRs in A-record
   * mode, host suffixes in SRV mode; see `DnsSeedProviderOptionsType.pinnedAddresses`
   * for the entry rules.  Anything outside the list is discarded instead of
   * being offered to the cluster as a seed, which is the DNS-hijack mitigation
   * (#145).
   *
   * For the `'auto'` and `'dns'` shorthands of {@link discovery}, which build
   * the provider themselves.  Unset falls through to
   * `actor-ts.discovery.dns.pinned-addresses`, and unset there means no
   * pinning.  Refused together with {@link seeds} or a `SeedProvider` /
   * `{ providers }` {@link discovery}: neither builds a DNS provider, so the
   * pin would apply to nothing.
   */
  readonly dnsPinnedAddresses?: ReadonlyArray<string>;

  /**
   * Addresses the Kubernetes seed provider may hand back (#1107) — CIDRs only,
   * since Endpoints resolve to pod IPs.  The `'auto'` and `'kubernetes'`
   * counterpart of {@link dnsPinnedAddresses}, with the same fall-through to
   * `actor-ts.discovery.kubernetes.pinned-addresses` and the same refusals.
   */
  readonly kubernetesPinnedAddresses?: ReadonlyArray<string>;

  /**
   * Run the **stable-observation** phase before joining (#148).
   *
   *   - unset / `false` (default) — resolve the seeds once and join, the
   *     v0.9.0 behaviour.
   *   - `true` — poll discovery until the contact-point set has been
   *     unchanged for the stable margin, then let exactly one node (the
   *     lowest-addressed) form a cluster if no peer promoted it in time.
   *   - an options object — the same, with the timings overridden.  Unset
   *     fields fall through to `actor-ts.cluster.bootstrap.*` and then to
   *     the built-in defaults.
   *
   * Turn it on wherever nodes start simultaneously and discovery is dynamic —
   * a Kubernetes Deployment, an autoscaling group, anything where DNS
   * propagation races pod readiness.  It closes the cold-start split brain
   * (each node forming a cluster out of the subset it happened to see) and
   * the symmetric-seed-list deadlock (every node listing every other, so no
   * node has the empty seed list that `'immediate'` self-election needs).
   *
   * It costs at least `stableMarginMs` of startup latency and requires this
   * node's advertised {@link host} to be a real address rather than a
   * wildcard — the election is ordered on it (see #944).
   *
   * Works with an explicit {@link seeds} list too: discovery is then a fixed
   * set, the margin is satisfied on the second poll, and what remains is the
   * election — which is exactly what a symmetric seed list is missing.
   */
  readonly stableObservation?: boolean | StableObservationTuning;

  /**
   * May this node **form a new cluster** when it finds nobody to join (#860)?
   *
   *   - `true` — yes, which is what a deployment's very first start needs and
   *     what single-node development relies on.  The bootstrap logs one WARN
   *     per start while it is on, naming
   *     `actor-ts.cluster.bootstrap.new-cluster-enabled`.
   *   - `false` — never.  The self-election policy handed to the join is
   *     `'never'` on both paths — the plain one, where it would otherwise be
   *     `'immediate'`, and stable observation, where the elected node would
   *     otherwise self-elect after its grace — and an explicit `seeds: []`,
   *     which says "I am the first node", is refused with an `OptionsError`.
   *     A node that then finds nobody stays `joining`: under the default
   *     {@link awaitReady} the start rejects with `ClusterReadyTimeoutError`;
   *     with `awaitReady: false` it resolves and goes on waiting for a leader
   *     to promote it.
   *
   * Unset falls through to `actor-ts.cluster.bootstrap.new-cluster-enabled`
   * and then to {@link DEFAULT_NEW_CLUSTER_ENABLED}.  Turn it off once the
   * cluster exists: on every start after the first, a node cut off from its
   * peers would otherwise found a second cluster beside the running one.
   */
  readonly newClusterEnabled?: boolean;

  /**
   * Where this node remembers the clusters it has belonged to (#1549) — a
   * `DurableStateStore` of its own, typically the SQLite one on the node's
   * volume.  The first time the node is `up` it writes a record there, keyed
   * `cluster-bootstrap|<name>`; a later start that finds the record and nobody
   * to join refuses with `NewClusterRefusedError` instead of founding a cluster
   * of one beside the one it used to be part of, and joins with
   * `selfElection: 'never'` when it does find peers.
   *
   * Complements {@link newClusterEnabled}, which covers nodes that have never
   * been members — and works without a deployment remembering to turn that
   * off.  Unset or `null`, nothing is remembered: the behaviour before #1549.
   * Code-only — a store is an object, not something HOCON can name.
   */
  readonly formationMemory?: DurableStateStore | null;

  /**
   * Let a node that remembers a cluster found a new one anyway — for the one
   * start after the old cluster is truly gone (#1549).  The founding raises
   * the record's epoch.  Every start with it on warns, since left on it
   * removes the protection {@link formationMemory} gives.  Unset falls through
   * to `actor-ts.cluster.bootstrap.allow-new-cluster` and then to
   * {@link DEFAULT_ALLOW_NEW_CLUSTER}.  Has no effect while
   * {@link newClusterEnabled} is off, which forbids founding outright.
   */
  readonly allowNewCluster?: boolean;

  readonly roles?: ClusterOptionsType['roles'];

  /**
   * TLS for the cluster transport the bootstrap builds — see
   * `ClusterOptionsType.tls` (#1854).  Forwarded only when set, so
   * `actor-ts.remote.tls.*` answers otherwise.
   */
  readonly tls?: ClusterOptionsType['tls'];

  /** See `ClusterOptionsType.requirePeerIdentity`.  Forwarded only when set. */
  readonly requirePeerIdentity?: boolean;

  /**
   * The application version this node states to its peers — see
   * `ClusterOptionsType.appVersion`.  Unset, `actor-ts.cluster.app-version`
   * answers, which is the usual home for it (`app-version = ${?APP_VERSION}`).
   * A value from the environment is read as JSON first, so an unquoted
   * `APP_VERSION=1.10` reaches the peers as `1.1`; quote such a value inside
   * the variable (`APP_VERSION='"1.10"'`), or set it in code.
   */
  readonly appVersion?: ClusterOptionsType['appVersion'];

  readonly failureDetector?: ClusterOptionsType['failureDetector'];

  /**
   * Whether the failure detector removes an unreachable peer itself when no
   * {@link downing} provider is configured — see
   * `ClusterOptionsType.failureDetectorAutoDown`.  Unset,
   * `actor-ts.cluster.failure-detector.auto-down` answers.
   */
  readonly failureDetectorAutoDown?: ClusterOptionsType['failureDetectorAutoDown'];

  readonly gossipIntervalMs?: ClusterOptionsType['gossipIntervalMs'];
  readonly downing?: ClusterOptionsType['downing'];

  /**
   * *When* {@link downing} is consulted — the stability window and the
   * unstable-escalation switch; see `ClusterOptionsType.splitBrainResolver`.
   * Merged per field over `actor-ts.cluster.split-brain-resolver`, so a field
   * left out here still comes from the file.
   */
  readonly splitBrainResolver?: ClusterOptionsType['splitBrainResolver'];

  /**
   * How long the join may stay `joining` before it gives up, in ms — see
   * `ClusterOptionsType.shutdownAfterUnsuccessfulJoinMs` (#1500); `0` sets no
   * deadline.  Unset, `actor-ts.cluster.shutdown-after-unsuccessful-join`
   * answers.  The value here, or the file's when this is unset, is the one
   * the join arms, so it is also the one {@link awaitReady} composes with and
   * the one held to the election budget behind {@link stableObservation}.
   */
  readonly shutdownAfterUnsuccessfulJoinMs?: ClusterOptionsType['shutdownAfterUnsuccessfulJoinMs'];

  /**
   * Auto-start the {@link Receptionist} extension so service-key
   * lookups (`Find`, `Subscribe`) work without explicit wiring.
   * Default: `true`.
   */
  readonly receptionist?: boolean;

  /**
   * Wait for the cluster to be **ready** — self a full member (`up`) and at
   * least `minimumMembers` members up — before resolving.
   *
   *   - `true` (default) — wait with the computed budget:
   *     `actor-ts.cluster.bootstrap.await-ready` if set, else the
   *     self-election grace + 5 000 ms behind stable observation, else a
   *     flat 5 000 ms.
   *   - `false` / `0`    — return immediately, without waiting.
   *   - a number         — the budget in ms.
   *   - a {@link ClusterReadinessOptions} bag — full control; unset fields
   *     fall through to the HOCON layer and then the computed budget.
   *
   * **On timeout the bootstrap runs the coordinated-shutdown pipeline and
   * rejects with `ClusterReadyTimeoutError`** — a resolved `bootstrap()` now
   * means a formed cluster, never a node still `joining` (#943).  To restore
   * the old fire-and-forget shape, pass `awaitReady: false` and wait (or
   * don't) yourself via `cluster.awaitReady().catch(…)`.
   *
   * **It composes with the join's own deadline** —
   * {@link shutdownAfterUnsuccessfulJoinMs}, or
   * `actor-ts.cluster.shutdown-after-unsuccessful-join` where that is unset —
   * which the join under every `bootstrap()` arms when it is set, counted from
   * the join, so after discovery and any stable observation (#1500):
   *
   *   - this budget fires first → the rejection above; the pipeline runs with
   *     `ClusterJoinUnsuccessfulReason`, the reason the give-up passes too;
   *   - the give-up fires first → the wait ends at once, the bootstrap awaits
   *     the pipeline the give-up started, and it rejects with a
   *     `ClusterReadyTimeoutError` that names that key and carries its
   *     deadline as `timeoutMs`;
   *   - `false` / `0` → the give-up is the only deadline left once
   *     `bootstrap()` has returned;
   *   - behind {@link stableObservation}, a give-up that does not exceed the
   *     self-election grace + 5 000 ms — the computed budget above — is
   *     refused before the join with an `OptionsError` naming both keys: every
   *     node but the elected one waits for that grace to run out with nothing
   *     able to promote it, and would give up on a cluster about to form.
   */
  readonly awaitReady?: boolean | number | ClusterReadinessOptions;
};

/**
 * Fluent builder for {@link ClusterBootstrapOptionsType} — the sole input
 * to {@link Cluster.bootstrap}.  `name` is required; everything else has
 * a sensible default.  Polymorphic / whole-value fields (`transport`,
 * `downing`, `splitBrainResolver`, `discovery`, `failureDetector`, `seeds`,
 * `roles`, the logger / config / persistence forwards) are passed as-is via a
 * single `withX(value)`.
 *
 *     const { system, cluster, shutdown } = await Cluster.bootstrap(
 *       ClusterBootstrapOptions.create('my-app').withPort(2552),
 *     );
 */
export class ClusterBootstrapOptionsBuilder extends OptionsBuilder<ClusterBootstrapOptionsType> {
  /**
   * Start a fresh builder for the given ActorSystem name.  `name` is the
   * one required field, so it is taken up-front rather than via a
   * separate `withX`.
   */
  static create(name: string): ClusterBootstrapOptionsBuilder {
    return new ClusterBootstrapOptionsBuilder().set('name', name);
  }

  /* ----------------------------- System -------------------------------- */

  /** Logger forwarded to `ActorSystem.create`. */
  withLogger(logger: NonNullable<ClusterBootstrapOptionsType['logger']>): this {
    return this.set('logger', logger);
  }

  /**
   * Build the system logger from the OpenTelemetry Logs API — forwarded to
   * `ActorSystem.create`, which layers `actor-ts.tracing.logger-name` /
   * `logger-version` under these options.  Ignored if `withLogger` is set;
   * wins over `withLogSinks` and the HOCON sinks.
   */
  withOtelLogs(otelLogs: NonNullable<ClusterBootstrapOptionsType['otelLogs']>): this {
    return this.set('otelLogs', otelLogs);
  }

  /**
   * Log destinations forwarded to `ActorSystem.create`, which wraps them in a
   * `MultiSinkLogger`.  Ignored if `withLogger` or `withOtelLogs` is set.
   */
  withLogSinks(logSinks: NonNullable<ClusterBootstrapOptionsType['logSinks']>): this {
    return this.set('logSinks', logSinks);
  }

  /** Log level forwarded to `ActorSystem.create`. */
  withLogLevel(logLevel: NonNullable<ClusterBootstrapOptionsType['logLevel']>): this {
    return this.set('logLevel', logLevel);
  }

  /** Inline HOCON / config object forwarded to `ActorSystem.create`. */
  withConfig(config: NonNullable<ClusterBootstrapOptionsType['config']>): this {
    return this.set('config', config);
  }

  /** Config file path forwarded to `ActorSystem.create`; `false` reads no application file. */
  withConfigFile(configFile: NonNullable<ClusterBootstrapOptionsType['configFile']>): this {
    return this.set('configFile', configFile);
  }

  /** Persistence options forwarded to `ActorSystem.create`. */
  withPersistence(persistence: NonNullable<ClusterBootstrapOptionsType['persistence']>): this {
    return this.set('persistence', persistence);
  }

  /**
   * Signals that trigger `shutdown()`.  `true` (default) uses
   * `['SIGTERM','SIGINT']`; pass a list to customise or `false` to
   * disable.
   */
  withShutdownOnSignals(signals: NonNullable<ClusterBootstrapOptionsType['shutdownOnSignals']>): this {
    return this.set('shutdownOnSignals', signals);
  }

  /* ----------------------------- Cluster ------------------------------- */

  /**
   * The interface to bind — and, unless {@link withAdvertisedHost} overrides
   * it, the address gossiped for peers to dial back.  Unset resolves via
   * `actor-ts.remote.tcp.host`, then `CLUSTER_HOST` / `POD_IP` / `HOSTNAME`,
   * then `0.0.0.0`.
   */
  withHost(host: string): this {
    return this.set('host', host);
  }

  /**
   * The address peers dial, when it differs from the bound interface — bind
   * `0.0.0.0`, advertise the pod IP.  A wildcard is rejected (#944).
   */
  withAdvertisedHost(advertisedHost: string): this {
    return this.set('advertisedHost', advertisedHost);
  }

  /**
   * The port to bind — and, unless {@link withAdvertisedPort} overrides it,
   * the port gossiped for peers to dial back.  Unset resolves via
   * `actor-ts.remote.tcp.port`, then the `CLUSTER_PORT` env var, then `2552`.
   */
  withPort(port: number): this {
    return this.set('port', port);
  }

  /**
   * The port peers dial, when it differs from the bound one — the published
   * port of a `docker run -p 3000:2552` (#845).
   */
  withAdvertisedPort(advertisedPort: number): this {
    return this.set('advertisedPort', advertisedPort);
  }

  /** Transport override.  Default: `TcpTransport`. */
  withTransport(transport: NonNullable<ClusterBootstrapOptionsType['transport']>): this {
    return this.set('transport', transport);
  }

  /** Explicit seed list.  When set, `discovery` is ignored. */
  withSeeds(seeds: NonNullable<ClusterBootstrapOptionsType['seeds']>): this {
    return this.set('seeds', seeds);
  }

  /** Discovery strategy — `'auto'`, a named provider, or a custom aggregate. */
  withDiscovery(discovery: NonNullable<ClusterBootstrapOptionsType['discovery']>): this {
    return this.set('discovery', discovery);
  }

  /**
   * Pin what the DNS seed provider may return — see
   * {@link ClusterBootstrapOptionsType.dnsPinnedAddresses}.
   */
  withDnsPinnedAddresses(dnsPinnedAddresses: ReadonlyArray<string>): this {
    return this.set('dnsPinnedAddresses', dnsPinnedAddresses);
  }

  /**
   * Pin what the Kubernetes seed provider may return — see
   * {@link ClusterBootstrapOptionsType.kubernetesPinnedAddresses}.
   */
  withKubernetesPinnedAddresses(kubernetesPinnedAddresses: ReadonlyArray<string>): this {
    return this.set('kubernetesPinnedAddresses', kubernetesPinnedAddresses);
  }

  /**
   * Run the stable-observation phase before joining — `true` for the
   * defaults, or an options object to override the timings.  Default: off.
   */
  withStableObservation(stableObservation: boolean | StableObservationTuning = true): this {
    return this.set('stableObservation', stableObservation);
  }

  /**
   * Whether this node may form a new cluster when it finds nobody to join —
   * `true` (the default), or `false`, the setting for every start after a
   * deployment's first.  See
   * {@link ClusterBootstrapOptionsType.newClusterEnabled}.
   */
  withNewClusterEnabled(enabled = true): this {
    return this.set('newClusterEnabled', enabled);
  }

  /**
   * Remember membership in `store`, so a later start that finds nobody does
   * not found a second cluster.  See
   * {@link ClusterBootstrapOptionsType.formationMemory}.
   */
  withFormationMemory(formationMemory: DurableStateStore | null): this {
    return this.set('formationMemory', formationMemory);
  }

  /**
   * Let a node that remembers a cluster found a new one on this start.  See
   * {@link ClusterBootstrapOptionsType.allowNewCluster}.
   */
  withAllowNewCluster(allowNewCluster = true): this {
    return this.set('allowNewCluster', allowNewCluster);
  }

  /** TLS for the cluster transport; `null` for plaintext.  See {@link ClusterBootstrapOptionsType.tls}. */
  withTls(tls: NonNullable<ClusterBootstrapOptionsType['tls']> | null): this {
    return this.set('tls', tls);
  }

  /** Refuse peers that prove no identity.  See {@link ClusterBootstrapOptionsType.requirePeerIdentity}. */
  withRequirePeerIdentity(requirePeerIdentity = true): this {
    return this.set('requirePeerIdentity', requirePeerIdentity);
  }

  /** Role tags exposed to other members. */
  withRoles(roles: NonNullable<ClusterBootstrapOptionsType['roles']>): this {
    return this.set('roles', roles);
  }

  /**
   * The application version this node states to its peers — an advisory
   * label for operators; nothing places, routes or downs on it.
   */
  withAppVersion(appVersion: string): this {
    return this.set('appVersion', appVersion);
  }

  /** Failure-detector thresholds. */
  withFailureDetector(failureDetector: NonNullable<ClusterBootstrapOptionsType['failureDetector']>): this {
    return this.set('failureDetector', failureDetector);
  }

  /**
   * Whether the failure detector removes an unreachable peer itself when no
   * downing provider is configured.  Default `true`, the peer removed at
   * `down-after`; `false` parks it at `unreachable` until a strategy or an
   * operator decides (#1426).
   */
  withFailureDetectorAutoDown(autoDown: boolean): this {
    return this.set('failureDetectorAutoDown', autoDown);
  }

  /** How often gossip is pushed to a random reachable peer. */
  withGossipIntervalMs(ms: number): this {
    return this.set('gossipIntervalMs', ms);
  }

  /** Optional split-brain resolver. */
  withDowning(downing: NonNullable<ClusterBootstrapOptionsType['downing']>): this {
    return this.set('downing', downing);
  }

  /**
   * When the resolver is consulted — the stability window and the
   * unstable-escalation switch (#839).  Merged per field over the config
   * file's values, like {@link withFailureDetector}.
   */
  withSplitBrainResolver(splitBrainResolver: NonNullable<ClusterBootstrapOptionsType['splitBrainResolver']>): this {
    return this.set('splitBrainResolver', splitBrainResolver);
  }

  /**
   * Give the join up after this many ms, if nothing can promote this node by
   * then — warn, leave, and run the coordinated-shutdown pipeline with
   * `ClusterJoinUnsuccessfulReason`.  0 sets no deadline (default) (#1500).
   */
  withShutdownAfterUnsuccessfulJoinMs(ms: number): this {
    return this.set('shutdownAfterUnsuccessfulJoinMs', ms);
  }

  /** Auto-start the Receptionist extension.  Default `true`. */
  withReceptionist(enabled = true): this {
    return this.set('receptionist', enabled);
  }

  /**
   * Wait for cluster readiness before resolving — `true` (computed budget),
   * `false`/`0` (skip), a millisecond budget, or a full
   * {@link ClusterReadinessOptions} bag.  On timeout the bootstrap tears the
   * system down and rejects; see {@link ClusterBootstrapOptionsType.awaitReady}.
   */
  withAwaitReady(awaitReady: boolean | number | ClusterReadinessOptions): this {
    return this.set('awaitReady', awaitReady);
  }
}

/** Validates resolved {@link ClusterBootstrapOptionsType} settings. */
export class ClusterBootstrapOptionsValidator extends OptionsValidator<ClusterBootstrapOptionsType> {
  constructor() {
    super('ClusterBootstrapOptions');
  }
  protected rules(s: Partial<ClusterBootstrapOptionsType>): void {
    this.nonEmptyString('name');
    this.nonEmptyString('host');
    // Only non-emptiness here; the wildcard rule lives on
    // `ClusterOptionsValidator`, which every path reaches — including a direct
    // `Cluster.join` that never sees these options at all (#944).
    this.nonEmptyString('advertisedHost');
    // Positive integer (not the TCP 1..65535 range) — the bootstrap port may
    // be a synthetic InMemoryTransport node id, same as ClusterOptions.port.
    this.positiveInt('port');
    // Same helper for the same reason as `port` — the advertised port is an
    // identity discriminator, not necessarily a TCP port number (#845).
    this.positiveInt('advertisedPort');
    this.positiveNumber('gossipIntervalMs');
    // The join's own rule for the field, checked here as well because the
    // bootstrap judges the deadline itself — against the election budget,
    // before the join's validator ever sees it — and `NaN` would otherwise be
    // refused there for the wrong reason, after a system had been built.
    this.nonNegativeNumber('shutdownAfterUnsuccessfulJoinMs');
    // awaitReady is boolean | number(ms) | readiness bag; a numeric budget
    // must be >= 0 (0 = skip), and a bag is held to the readiness rules here
    // — before the ActorSystem exists — rather than only at consume time.
    if (typeof s.awaitReady === 'number' && (!Number.isFinite(s.awaitReady) || s.awaitReady < 0)) {
      this.fail('awaitReady', 'must be a boolean, a non-negative number of ms, or a readiness options object', s.awaitReady);
    }
    if (typeof s.awaitReady === 'object' && s.awaitReady !== null) {
      new ClusterReadinessOptionsValidator().validate(s.awaitReady);
    }
    // A pin only reaches a provider the bootstrap builds itself (#1107).  The
    // entries are checked by that provider's own validator, when it is built.
    for (const field of ['dnsPinnedAddresses', 'kubernetesPinnedAddresses'] as const) {
      if (s[field] === undefined) continue;
      if (s.seeds !== undefined) {
        this.fail(field, 'does nothing with an explicit seeds list, which skips discovery — drop one of the two');
      }
      if (s.discovery !== undefined && typeof s.discovery !== 'string') {
        this.fail(
          field,
          'applies only to a provider the bootstrap builds from a discovery shorthand — '
          + 'set pinnedAddresses on the SeedProvider you pass instead',
        );
      }
    }
  }
}

/**
 * The readiness knobs of the `actor-ts.cluster.bootstrap` block, in the
 * shape {@link bootstrapCluster} and `Cluster.awaitReady` layer between the
 * explicit options and the built-in defaults.  `awaitReadyMs` has no
 * `reference.conf` value on purpose: a leaf that is always present could not
 * express "unset", and unset is what selects the grace-aware computed
 * default (#1086) — the same reasoning as `advertised-host`.
 */
export type ClusterBootstrapConfigDefaults = {
  readonly awaitReadyMs?: number;
  readonly minimumMembers?: number;
};

/**
 * The half of `actor-ts.cluster.bootstrap` that decides the join plan — which
 * provider the bootstrap builds, what it asks about, and what an empty answer
 * means (#860).
 *
 * Its own type and its own reader rather than more fields on
 * {@link ClusterBootstrapConfigDefaults}, for the reason the block already
 * has two readers instead of one: they have different consumers and different
 * lifetimes.  The timings behind `readStableObservationOptionsFromConfig` are
 * read only under stable observation, the readiness pair is read after the
 * join, and these are read before it.  Widening the readiness type would
 * also have made every exact-object assertion about it an assertion about
 * discovery, which is how a test stops saying what its name says.
 *
 * `newClusterEnabled` sits beside the `discovery` pair rather than in a reader
 * of its own because it shares their consumer and their moment: it is the
 * other half of the same decision — a provider that answers nothing is "join
 * nobody", and this flag says whether "nobody" may mean "found a cluster".
 */
export type ClusterBootstrapDiscoveryDefaults = {
  /**
   * Which seed provider the bootstrap builds when the caller named no
   * `discovery:` — the string half of that option only.  A `SeedProvider`
   * instance and a `{ providers }` chain stay code-only: they are objects
   * HOCON cannot express, and a name-to-instance registry is #160's shape,
   * not this one's.
   */
  readonly method?: DiscoveryMethod;
  /**
   * The service the provider asks about — the DNS name resolved and the
   * Kubernetes Service whose `Endpoints` are read.  Layered above
   * `CLUSTER_SERVICE_NAME` rather than below it; see
   * `AutoDiscoveryOptionsType`.
   */
  readonly serviceName?: string;
  /**
   * `actor-ts.cluster.bootstrap.new-cluster-enabled` — whether a node that
   * finds nobody may form a new cluster.  Published `on`, so it is present
   * on every node that loads the reference layer; absent only from a config
   * built without it.
   */
  readonly newClusterEnabled?: boolean;
  /**
   * `actor-ts.cluster.bootstrap.allow-new-cluster` — whether a node that
   * remembers a cluster may found a new one on this start (#1549).
   */
  readonly allowNewCluster?: boolean;
};

/**
 * Read the readiness pair of the bootstrap block.  Only keys actually
 * present are returned, so an absent one falls through to the computed /
 * built-in default instead of landing as an explicit `undefined`.
 */
export function readClusterBootstrapDefaultsFromConfig(
  config: Config,
): ClusterBootstrapConfigDefaults {
  const keys = ConfigKeys.cluster.bootstrap;
  // Mutable while being filled; consumers see the readonly shape.
  const out: {
    -readonly [K in keyof ClusterBootstrapConfigDefaults]:
    ClusterBootstrapConfigDefaults[K]
  } = {};
  if (config.hasPath(keys.awaitReady)) out.awaitReadyMs = config.getDuration(keys.awaitReady);
  if (config.hasPath(keys.minimumMembers)) out.minimumMembers = config.getInt(keys.minimumMembers);
  return out;
}

/**
 * Read the `discovery` sub-block and `new-cluster-enabled` — what
 * `bootstrapCluster` layers under the caller's `discovery:` and
 * `newClusterEnabled` options (#860).  Absent keys stay absent, for the
 * reason the reader above gives.
 *
 * `service-name` is additionally dropped when it is the empty string it
 * ships as: `""` is the published *shape* of the key, not a service anyone
 * runs with, and passing it on would shadow `CLUSTER_SERVICE_NAME` with a
 * value nobody wrote — the reading `readDowningFromConfig` gives the three
 * `role` placeholders.
 *
 * `method` is rejected rather than ignored when it names something outside
 * {@link DISCOVERY_METHODS}: a typo would otherwise select the `auto` ladder
 * silently, and a node that quietly discovers *differently* from its peers is
 * the split-brain shape the bootstrap exists to close.  A `ConfigError` here
 * reaches the caller through `bootstrapCluster`'s own guard, which terminates
 * the just-created system before rethrowing.
 */
export function readClusterBootstrapDiscoveryFromConfig(
  config: Config,
): ClusterBootstrapDiscoveryDefaults {
  const keys = ConfigKeys.cluster.bootstrap;
  const out: {
    -readonly [K in keyof ClusterBootstrapDiscoveryDefaults]:
    ClusterBootstrapDiscoveryDefaults[K]
  } = {};
  if (config.hasPath(keys.discovery.method)) {
    const method = config.getString(keys.discovery.method);
    if (!(DISCOVERY_METHODS as readonly string[]).includes(method)) {
      throw new ConfigError(
        `${keys.discovery.method} must be one of ${DISCOVERY_METHODS.join(' | ')} — got "${method}"`,
      );
    }
    out.method = method as DiscoveryMethod;
  }
  if (config.hasPath(keys.discovery.serviceName)) {
    const serviceName = config.getString(keys.discovery.serviceName).trim();
    if (serviceName.length > 0) out.serviceName = serviceName;
  }
  // `getBoolean` refuses anything that is not one of HOCON's six boolean
  // spellings, which reaches the caller through the bootstrap's guard.  A
  // malformed formation switch guessed either way is the wrong outcome on
  // half the deployments that wrote it.
  if (config.hasPath(keys.newClusterEnabled)) out.newClusterEnabled = config.getBoolean(keys.newClusterEnabled);
  if (config.hasPath(keys.allowNewCluster)) out.allowNewCluster = config.getBoolean(keys.allowNewCluster);
  return out;
}

/**
 * Accepted input for {@link Cluster.bootstrap}: the fluent
 * {@link ClusterBootstrapOptionsBuilder} OR a plain
 * {@link ClusterBootstrapOptionsType} object.
 */
export type ClusterBootstrapOptions = ClusterBootstrapOptionsBuilder | Partial<ClusterBootstrapOptionsType>;
/** Value alias so `ClusterBootstrapOptions.create()` / `new ClusterBootstrapOptions()` resolve to the builder. */
export const ClusterBootstrapOptions = ClusterBootstrapOptionsBuilder;
