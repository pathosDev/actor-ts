import { match, P } from 'ts-pattern';
import type { Actor, ActorClassOrFactory } from '../../Actor.js';
import { parsePathSegments } from '../../ActorPath.js';
import type { ActorRef } from '../../ActorRef.js';
import type { ActorSystem } from '../../ActorSystem.js';
import { ConfigKeys } from '../../config/ConfigKeys.js';
import type { Lease } from '../../coordination/Lease.js';
import { configuredLeaseFor } from '../../coordination/LeaseFromConfig.js';
import { actorFactoryOf } from '../../internal/ActorBlueprint.js';
import { gracefulStop } from '../../pattern/GracefulStop.js';
import { PersistenceExtensionId } from '../../persistence/PersistenceExtension.js';
import { StorageLocalityError } from '../../persistence/StorageLocality.js';
import { mergeOptions } from '../../util/OptionsMerge.js';
import {
  SystemGroups,
  assertSpawnedAt,
  shardCoordinatorName,
  shardRegionName,
} from '../../internal/SystemPaths.js';
import type { Cluster } from '../Cluster.js';
import {
  MemberDown,
  MemberRemoved,
  SelfRemoved,
  ShardMapChanged,
  ShardRegionRegistered,
  ShardRegionRegistrationRefused,
  type ClusterEvent,
} from '../ClusterEvents.js';
import type { EnvelopeMessage } from '../Protocol.js';
import { HashAllocationStrategy } from './AllocationStrategy.js';
import {
  JournalRememberEntitiesStore,
  type RememberEntitiesStore,
} from './RememberEntitiesStore.js';
import { JournalCoordinatorStateStore, type CoordinatorStateStore } from './CoordinatorState.js';
import { EntityRef } from './EntityRef.js';
import type { ShardMessage } from './Shard.js';
import type { ShardInfo } from './ShardInfo.js';
import { shardMapViewOf, type ShardMapView } from './ShardMapView.js';
import { DEFAULT_NUM_SHARDS } from './ShardingOptions.js';
import {
  ShardRegion,
  coordinatorPath,
} from './ShardRegion.js';
import { ShardCoordinator } from './ShardCoordinator.js';
import { DEFAULT_HAND_OFF_TIMEOUT_MS, ShardCoordinatorOptions } from './ShardCoordinatorOptions.js';
import {
  ShardKey,
  shardKeyOf,
  type ShardEntityClass,
  type ShardKeyedClass,
  type ShardReference,
} from './ShardKey.js';
import {
  DEFAULT_SHARD_REGION_QUERY_TIMEOUT_MS,
  StartShardingOptionsValidator,
  readShardingOptionsFromConfig,
} from './StartShardingOptions.js';
import type { StartShardingOptions, StartShardingOptionsType } from './StartShardingOptions.js';
import { isShardingMessage } from './ShardingProtocol.js';
import type { GetShardLocation, GetShards } from './ShardingProtocol.js';

/**
 * User-facing entry point.  Attaches to an ActorSystem + Cluster pair and
 * lets you start a sharded region for each entity type.  A `ShardCoordinator`
 * is spawned lazily on every node; only the one hosted by the current
 * cluster leader is active — the rest act as warm standbys.
 */
export class ClusterSharding {
  private readonly regionsByPath = new Map<string, ActorRef<unknown>>();
  /**
   * Type name → region path.  `regionsByPath` is a dispatch registry keyed on
   * the exact path and holds coordinators as well as regions, so resolving a
   * region by type used to mean suffix-matching every entry in it — O(n) in
   * the number of started types, on a path `start` takes for every message
   * send through {@link entityRefFor}.
   *
   * Deliberately a plain `Map` and not a `BidirectionalMap`: nothing here
   * needs to go from a region path back to a type name, and an index nobody
   * reads is one more thing to keep in step.  (The coordinator side does need
   * that direction, but it parses the path rather than looking it up, which
   * also answers for coordinators this node never registered.)
   */
  private readonly regionPathsByType = new Map<string, string>();
  private readonly coordinators = new Map<string, ActorRef<unknown>>();
  /** Shard count per started type — the entity→shard hash needs it. */
  private readonly numShardsByType = new Map<string, number>();
  /** Whether the region started for a type is a proxy — see {@link start}. */
  private readonly proxyByType = new Map<string, boolean>();
  /**
   * Type name → the default wait its {@link shards} / {@link shardRefFor}
   * queries use when the caller names no timeout (#849).
   *
   * Held here rather than on the region, because it configures how *this node
   * queries* rather than anything the region does.  The region is handed the
   * same value for one purpose only: it keeps a query's caller at least this
   * long, so a query that waits longer than a minute is not forgotten before
   * its answer arrives (#1436).
   * Filled from the same merged options every other per-type default arrives
   * through, so `actor-ts.sharding.shard-region-query-timeout` reaches it and
   * an explicit `withShardRegionQueryTimeoutMs` beats the file.
   */
  private readonly queryTimeoutByType = new Map<string, number>();
  /**
   * Type name → the last shard map this node was told about.  Read by
   * {@link shardMap}, fed by the `ShardMapChanged` subscription below.
   *
   * Kept here rather than derived on demand because the map has no local
   * owner to ask: the coordinator holds it, runs only on the leader, and
   * answers over the wire.  Every node's region already receives the
   * broadcast and republishes it, so remembering the last one costs one
   * assignment per publish and turns a round trip into a field read (#682).
   */
  private readonly shardMapsByType = new Map<string, ShardMapView>();

  /**
   * Types whose region on *this* node is registered with the coordinator
   * (#1317).  Added to by `ShardRegionRegistered`, through the same
   * subscription that feeds {@link shardMapsByType}; taken out again by
   * `ShardRegionRegistrationRefused`, and by the region itself when the
   * coordinator evicts it or it stops (#1465) — see
   * {@link onShardRegionRegistrationLost}.
   *
   * A set rather than a per-type flag on some region record, because there is
   * no such record here: this class holds refs, and the registration state
   * lives inside the region actor where nothing outside its mailbox can read
   * it.  Mirroring the one bit is what makes it readable without an `ask` —
   * and a mirror is only worth reading while every way the bit can clear
   * reaches it.
   */
  private readonly registeredTypes = new Set<string>();

  /**
   * The last refusal per type (#1300), fed by `ShardRegionRegistrationRefused`
   * and cleared when a later registration is accepted.
   *
   * The event itself is kept rather than a boolean, because "refused" without
   * "and here are the two shard counts" is the report that sends an operator
   * back to the logs — which is the thing this replaces.
   */
  private readonly registrationRefusals = new Map<string, ShardRegionRegistrationRefused>();

  /**
   * Type name → how long its region may take to hand its shards off when the
   * cluster leaves (#1465): the type's `hand-off-timeout`, the bound the
   * coordinator already gives a region to hand off one shard.  Filled from the
   * same merged options as every other per-type setting here.
   */
  private readonly handOffTimeoutByType = new Map<string, number>();

  /**
   * The stop {@link _shutdown} began when this facade's cluster started to
   * leave, or `null` while it has not (#1465).  One promise rather than a flag,
   * so the shutdown phase's task and `leave()` itself wait on the same stop
   * instead of racing two — and `start` refuses once it is set.
   */
  private shutdownBegun: Promise<void> | null = null;

  private constructor(
    public readonly system: ActorSystem,
    public readonly cluster: Cluster,
  ) {
    cluster._setEnvelopeHandler((env: EnvelopeMessage) => this.dispatchEnvelope(env));
    // Subscribed here, not on the first `start`, so no publish can slip past
    // between construction and the first region: a type started later still
    // sees its own first broadcast.  `snapshot` replay because this listener
    // discards membership anyway — one event to ignore instead of N.  Never
    // unsubscribed: the instance is memoised per cluster (see `get`) and both
    // it and the listener die with the Cluster that holds them.
    cluster.subscribe((event) => this.onClusterEvent(event), { replayMode: 'snapshot' });
  }

  private static instances = new WeakMap<ActorSystem, WeakMap<Cluster, ClusterSharding>>();

  /**
   * The facade for `cluster` on `system`, built on first use and memoised per
   * system **and per cluster** (#1465).
   *
   * Everything a facade does goes through the cluster it was built with: its
   * regions register and route over that cluster, and it subscribes to that
   * cluster's events.  It used to be memoised per `ActorSystem` alone and
   * ignore the cluster it was asked for, so after a `leave()` and a new
   * `Cluster.join` on the same system the new cluster was handed the facade of
   * the one that had left — a region started through it never registered, and
   * a `shard-region:<type>` readiness check stayed red for good.  Any first
   * touch pinned it, including the one `Cluster.join` makes itself when
   * `actor-ts.sharding.healthcheck.names` is set.
   *
   * So each incarnation of a system's cluster gets a facade of its own, and
   * repeated reads through one cluster still return one instance.  Keyed
   * weakly at both levels, so a facade goes with the cluster it belongs to.
   * The regions and coordinators a left cluster's facade started are not
   * carried over: they belong to that cluster, and leaving stops them — see
   * {@link _shutdown} — which also frees their well-known names, so the new
   * cluster's facade can start the same type again.
   */
  static get(system: ActorSystem, cluster: Cluster): ClusterSharding {
    let byCluster = ClusterSharding.instances.get(system);
    if (byCluster === undefined) {
      byCluster = new WeakMap<Cluster, ClusterSharding>();
      ClusterSharding.instances.set(system, byCluster);
    }
    const existing = byCluster.get(cluster);
    if (existing) return existing;
    const created = new ClusterSharding(system, cluster);
    byCluster.set(cluster, created);
    return created;
  }

  /**
   * @internal The facade `cluster` was given on `system`, or `undefined` when
   * nothing has asked for one — {@link get} without building one.  A cluster
   * on its way out asks this, because a facade built then would subscribe to
   * a cluster that is leaving and have nothing to stop (#1465).
   */
  static _existing(system: ActorSystem, cluster: Cluster): ClusterSharding | undefined {
    return ClusterSharding.instances.get(system)?.get(cluster);
  }

  /**
   * Start a sharded region for a type.  Several calling shapes:
   *
   * ```ts
   * // The entity class declares its own key, including how a command names
   * // its entity — nothing left to repeat at the call site.
   * sharding.start(UserActor);
   *
   * // Same, but the entity needs dependencies.
   * sharding.start(CartActor, () => new CartActor(deps));
   *
   * // Shorthand: pass the entity class by name.
   * sharding.start('counter', CounterEntity, {
   *   extractEntityId: (message) => message.id,
   * });
   *
   * // Shorthand: pass a factory.  Useful for closures / DI / no-arg new.
   * sharding.start('cart', () => new CartEntity(deps),
   *   StartShardingOptions.create<CartMessage>().withExtractEntityId((message) => message.entityId));
   *
   * // Full-form: every option via the builder.
   * sharding.start(
   *   StartShardingOptions.create<CounterMessage>()
   *     .withTypeName('counter')
   *     .withEntityActor(CounterEntity)
   *     .withExtractEntityId((message) => message.id),
   * );
   * ```
   */
  start<TMessage>(
    entityClass: ShardEntityClass<TMessage>,
    options?: StartShardingOptions<TMessage>,
  ): ActorRef<TMessage>;
  start<TMessage>(
    entityClass: ShardKeyedClass<TMessage>,
    factory: () => Actor<TMessage>,
    options?: StartShardingOptions<TMessage>,
  ): ActorRef<TMessage>;
  start<TMessage>(
    key: ShardKey<TMessage>,
    entity: ActorClassOrFactory<TMessage>,
    options?: StartShardingOptions<TMessage>,
  ): ActorRef<TMessage>;
  start<TMessage>(options: StartShardingOptions<TMessage>): ActorRef<TMessage>;
  start<TMessage>(
    typeName: string,
    entity: ActorClassOrFactory<TMessage>,
    options?: StartShardingOptions<TMessage>,
  ): ActorRef<TMessage>;
  start<TMessage>(arg1: unknown, arg2?: unknown, arg3?: unknown): ActorRef<TMessage> {
    const options = this.withConfigDefaults(this.resolveStartOptions<TMessage>(arg1, arg2, arg3));
    new StartShardingOptionsValidator<TMessage>().validate(options);
    // A start after the shutdown would bind fresh actors to a cluster that has
    // left — the very state the shutdown exists to end — and take the names a
    // re-join needs for the same type (#1465).
    if (this.shutdownBegun !== null) {
      throw new Error(
        `[sharding] cannot start '${options.typeName}': the cluster this sharding belongs to `
        + `(${this.cluster.selfAddress}) has left, or is leaving, and its regions and coordinators `
        + "are stopped.  After a re-join, start the type through the new cluster's `sharding`.",
      );
    }

    // Resolve the config BEFORE anything reads a shard count.  This used to
    // sit below `ensureCoordinator`, which read `numShardsByType` — a map
    // `start` does not populate until the line after this one, so on the
    // first (and only) start of a type the lookup always missed and every
    // coordinator was built with `DEFAULT_NUM_SHARDS` whatever the caller
    // configured (#1026).  The region hashed with the real value while the
    // coordinator bounded with 64, so every `GetShardHome` for a shard id at
    // or above 64 was refused and its messages piled up in the region's
    // unbounded buffer.  `settingsToConfig` is pure, so hoisting it is safe;
    // the count now travels as an argument and no longer depends on which
    // statement ran first.
    const queryTimeoutMs = options.shardRegionQueryTimeoutMs ?? DEFAULT_SHARD_REGION_QUERY_TIMEOUT_MS;
    const config = {
      ...ShardRegion.settingsToConfig(
        options,
        this.cluster,
        (path: string) => this.regionsByPath.get(path) ?? null,
      ),
      // The region keeps a query's caller at least as long as the query waits,
      // so the answer to a long one is not forgotten before it arrives (#1436).
      queryTimeoutMs,
      // How the region takes back an `isRegistered` it can no longer stand
      // behind — evicted, or stopped (#1465).
      onRegistrationLost: () => this.onShardRegionRegistrationLost(options.typeName),
      // And a refusal whose leader term has ended (#1465).
      onRegistrationRefusalLapsed: () => this.onShardRegionRegistrationRefusalLapsed(options.typeName),
    };

    this.ensureCoordinator(options as StartShardingOptionsType<unknown>, config.numShards);
    const existing = this.findRegionByType(options.typeName);
    if (existing) {
      // A second call for a type this node already started is a no-op — except
      // when the two disagree about hosting.  `startProxy` then `start` handed
      // the caller the *proxy* back, and a proxy throws from its placeholder
      // entity factory, so the first message for a local shard died in a spawn
      // the caller never wrote.  The reverse order is just as wrong: the caller
      // asked for a routing-only node and got one that hosts entities.
      const existingProxy = this.proxyByType.get(options.typeName) ?? false;
      const requestedProxy = options.proxy ?? false;
      if (existingProxy !== requestedProxy) {
        throw new Error(
          `[sharding] type '${options.typeName}' is already started on this node as `
          + `${existingProxy ? 'a proxy region' : 'a hosting region'} — `
          + `${requestedProxy ? 'startProxy()' : 'start()'} cannot change that. `
          + `Start each type once per node, as either a hosting region or a proxy.`,
        );
      }
      return existing as ActorRef<TMessage>;
    }

    this.numShardsByType.set(options.typeName, config.numShards);
    this.proxyByType.set(options.typeName, config.proxy);
    this.queryTimeoutByType.set(options.typeName, queryTimeoutMs);
    this.handOffTimeoutByType.set(options.typeName, options.handOffTimeoutMs ?? DEFAULT_HAND_OFF_TIMEOUT_MS);
    const ref = this.system._spawnSystemActor<TMessage>(
      // ShardRegion internally handles extra envelope types; cast to Actor<TMessage>
      // so the returned ref presents the user-facing signature.
      () => new ShardRegion<TMessage>(config) as unknown as Actor<TMessage>,
      SystemGroups.clusterSharding,
      shardRegionName(options.typeName),
    );
    const regionPath = ref.path.toString();
    this.regionsByPath.set(regionPath, ref as ActorRef<unknown>);
    // Regions only — a coordinator also lands in `regionsByPath` (see
    // `ensureCoordinator`), and letting one in here would make
    // `findRegionByType` hand back a coordinator ref.
    this.regionPathsByType.set(options.typeName, regionPath);
    return ref;
  }

  /**
   * Normalize every calling shape of {@link start} into one options object.
   *
   * The runtime forms are mutually exclusive: a `ShardKey` instance, a string
   * typeName, a function (the entity class), or an object (a builder or a
   * plain options object — both read identically, since a builder *is* its
   * settings).  Each shorthand assembles a COMPLETE options object before
   * validation, so the validator sees one shape whichever door was used.
   */
  private resolveStartOptions<TMessage>(
    arg1: unknown,
    arg2: unknown,
    arg3: unknown,
  ): StartShardingOptionsType<TMessage> {
    if (typeof arg1 === 'string') {
      return this.buildOptionsFromShorthand(
        arg1,
        arg2 as ActorClassOrFactory<TMessage>,
        arg3 as StartShardingOptions<TMessage> | undefined,
      );
    }
    if (arg1 instanceof ShardKey) {
      return this.buildOptionsFromShorthand(
        arg1 as ShardKey<TMessage>,
        arg2 as ActorClassOrFactory<TMessage>,
        arg3 as StartShardingOptions<TMessage> | undefined,
      );
    }
    if (typeof arg1 === 'function') {
      const key = (arg1 as Partial<ShardKeyedClass<TMessage>>).shard;
      if (!(key instanceof ShardKey)) {
        throw new Error(
          `${(arg1 as { name?: string }).name ?? 'The entity class'} does not declare a shard key — `
          + 'add `static readonly shard = ShardKey.of<Command>(\'type-name\', (command) => command.id)`, '
          + 'or pass the typeName explicitly as the first argument',
        );
      }
      // `start(TheClass, factory, options?)` vs `start(TheClass, options?)`: only
      // the DI form puts a function in the second slot, and a zero-argument
      // class is its own factory.
      const hasFactory = typeof arg2 === 'function';
      return this.buildOptionsFromShorthand(
        key,
        (hasFactory ? arg2 : arg1) as ActorClassOrFactory<TMessage>,
        (hasFactory ? arg3 : arg2) as StartShardingOptions<TMessage> | undefined,
      );
    }
    return arg1 as StartShardingOptionsType<TMessage>;
  }

  /**
   * Layer the `actor-ts.sharding.*` block under the caller's options, giving
   * a sharded type the precedence the rest of the framework documents:
   * **explicit options > HOCON > built-in defaults**.
   *
   * It happens here, and not in `ShardRegion`, because `start` is the only
   * point that feeds *both* the region and — through {@link ensureCoordinator}
   * — its coordinator; `rebalance-interval` and `hand-off-timeout` never
   * reach the region at all.  Running before the validator is what lets a
   * cross-field rule see the values the node will actually run with.
   *
   * The defaults layer is empty on purpose: the built-in fallbacks already
   * live at their point of use (`settingsToConfig`'s `??` chain, the
   * coordinator's own defaults), and duplicating them here would give the
   * project two places to disagree about what `64` means.
   */
  private withConfigDefaults<TMessage>(
    options: StartShardingOptionsType<TMessage>,
  ): StartShardingOptionsType<TMessage> {
    return mergeOptions<StartShardingOptionsType<TMessage>>(
      {},
      readShardingOptionsFromConfig(this.system.config),
      options,
    );
  }

  /** @internal — normalize the shorthand entity arg + assemble full options. */
  private buildOptionsFromShorthand<TMessage>(
    type: string | ShardKey<TMessage>,
    entity: ActorClassOrFactory<TMessage>,
    options: StartShardingOptions<TMessage> | undefined,
  ): StartShardingOptionsType<TMessage> {
    const partialOptions = (options ?? {}) as Partial<StartShardingOptionsType<TMessage>>;
    const key = typeof type === 'string' ? null : type;
    return {
      // An extractor on the key is a default the declaring class supplies; an
      // explicit one in the options is the caller overriding it for this region.
      ...(key?.extractEntityId ? { extractEntityId: key.extractEntityId } : {}),
      ...partialOptions,
      typeName: key ? key.typeName : type,
      entityActor: actorFactoryOf(entity),
    } as StartShardingOptionsType<TMessage>;
  }

  /**
   * Start a proxy region — routes to the cluster but never hosts entities.
   * Takes a key (or the class declaring one) or the same builder as
   * {@link start}; `proxy` is forced on internally, so any `withProxy(...)` on
   * the passed builder is overridden.
   *
   * A proxy hosts nothing, so it needs neither an entity actor nor an extractor
   * — placeholders stand in for both, which is what lets the key form be a
   * single argument.
   */
  startProxy<TMessage>(
    key: ShardKey<TMessage> | ShardKeyedClass<TMessage>,
  ): ActorRef<TMessage>;
  startProxy<TMessage>(options: StartShardingOptions<TMessage>): ActorRef<TMessage>;
  startProxy<TMessage>(
    arg: ShardKey<TMessage> | ShardKeyedClass<TMessage> | StartShardingOptions<TMessage>,
  ): ActorRef<TMessage> {
    const fromKey = arg instanceof ShardKey || typeof (arg as ShardKeyedClass<TMessage>).shard === 'object';
    const base: Partial<StartShardingOptionsType<TMessage>> = fromKey
      ? this.proxyOptionsFor(shardKeyOf(arg as ShardKey<TMessage> | ShardKeyedClass<TMessage>))
      : (arg as Partial<StartShardingOptionsType<TMessage>>);
    // Force `proxy: true` regardless of what the caller passed.  Resolve to a
    // plain options object first so both builder and plain-object inputs are
    // handled uniformly (a `Partial<StartShardingOptionsType>` has no `.withProxy`).
    return this.start({ ...base, proxy: true });
  }

  /** Placeholder region options for a node that routes but never hosts. */
  private proxyOptionsFor<TMessage>(key: ShardKey<TMessage>): Partial<StartShardingOptionsType<TMessage>> {
    return {
      typeName: key.typeName,
      entityActor: (): never => {
        throw new Error(`shard '${key.typeName}' is a proxy region on this node and never hosts entities`);
      },
      extractEntityId: key.extractEntityId ?? ((): string => {
        throw new Error(
          `shard '${key.typeName}' is a proxy region started from a key with no extractEntityId — `
          + 'address entities through `entityRefFor(key, id)` rather than telling the region directly',
        );
      }),
    };
  }

  /**
   * A handle to one entity, addressed by id.  Location-transparent: the
   * entity may live on this node or any other, and it may move between them —
   * the handle keeps working, because it routes through the local region
   * exactly like a normal message does.
   *
   * ```ts
   * const entity = cluster.sharding.entityRefFor<Command>('counter', 'user-42');
   * entity.tell({ kind: 'increment', by: 1 });     // no id inside the message
   * const value = await entity.ask<number>({ kind: 'get' });
   * ```
   *
   * Synchronous by design — the shard id is `hash(entityId) % numShards`, so
   * nothing has to be looked up, and a message for a shard whose home is not
   * known yet is buffered by the region just as it always was.
   *
   * Unlike the region ref, messages sent through the handle do **not** go
   * through `extractEntityId`: the envelope names its entity, so the message
   * type no longer has to carry a routing key of its own.
   *
   * @throws if no region for `typeName` has been started on this node — a
   *   proxy region (`startProxy`) is enough.
   */
  entityRefFor<TMessage>(
    key: ShardKey<TMessage> | ShardKeyedClass<TMessage>,
    entityId: string,
  ): ActorRef<TMessage>;
  entityRefFor<TMessage>(typeName: string, entityId: string): ActorRef<TMessage>;
  entityRefFor<TMessage>(reference: ShardReference<TMessage>, entityId: string): ActorRef<TMessage> {
    const { typeName } = shardKeyOf(reference);
    const region = this.regionOrThrow(typeName);
    return new EntityRef<TMessage>(
      region,
      typeName,
      entityId,
      this.numShardsByType.get(typeName) ?? DEFAULT_NUM_SHARDS,
      this.system.name,
    );
  }

  /**
   * Every shard of `typeName` that currently has a home, cluster-wide —
   * where it lives, how many entities it is holding, and a live ref to it
   * (#151).
   *
   * ```ts
   * for (const shard of await cluster.sharding.shards<Command>('counter')) {
   *   console.log(shard.shardId, `${shard.node}`, shard.entityCount);
   * }
   * ```
   *
   * The coordinator owns the shard map but not the entity counts — only the
   * region hosting a shard knows those — so this costs one fan-out to the
   * registered regions.  A region that does not answer in time contributes
   * `entityCount: 0` rather than failing the whole call; the result is a
   * snapshot, not a subscription (for a live feed, subscribe to
   * `ShardMapChanged`).
   *
   * Shards with no home yet are absent: nothing has asked for them, so the
   * coordinator has had no reason to allocate them.  Use
   * {@link shardRefFor} to place one on purpose.
   *
   * `timeoutMs` defaults to `actor-ts.sharding.shard-region-query-timeout`
   * (5 s out of the box), or to whatever `withShardRegionQueryTimeoutMs`
   * this type was started with — an explicit argument still wins over both.
   *
   * A `timeoutMs` longer than the region's lifetime for a waiting query is not
   * waited out in full.  The region cannot see a per-call wait, so it forgets
   * an unanswered query after a minute, or after `actor-ts.actor.ask-timeout`
   * or this type's query timeout when either is longer (#1436).  An answer
   * that arrives later reaches nobody — and that includes the coordinator's
   * partial answer, which comes after 0.6 × `timeoutMs` when a region is
   * slow — so the call fails with `AskTimeoutError` once its own `timeoutMs`
   * runs out.  To wait longer, raise this type's query timeout instead, which
   * raises the lifetime with it.
   *
   * @throws if no region for `typeName` has been started on this node, or if
   *   the coordinator does not answer within `timeoutMs` (`AskTimeoutError`) —
   *   which is what a leader election in flight looks like from here — or
   *   answers only after the region stopped waiting (above).
   */
  async shards<TMessage = unknown>(
    typeName: string,
    timeoutMs?: number,
  ): Promise<ReadonlyArray<ShardInfo<TMessage>>> {
    const region = this.regionOrThrow(typeName);
    const waitMs = timeoutMs ?? this.queryTimeoutOf(typeName);
    // Leave the coordinator's fan-out a shorter fuse than our own ask, so a
    // slow region degrades into a partial answer instead of no answer at all.
    const fanOutTimeoutMs = Math.max(250, Math.floor(waitMs * 0.6));
    const query: GetShards = { kind: 'sharding.GetShards', timeoutMs: fanOutTimeoutMs };
    return await region.ask<ReadonlyArray<ShardInfo<TMessage>>>(query as never, waitMs);
  }

  /**
   * The last shard map this node was told about, as plain JSON — the
   * serialisable counterpart to {@link shards} (#682).
   *
   * ```ts
   * const map = cluster.sharding.shardMap('counter');
   * if (map) console.log(map.regions.length, map.shardHome.length);
   * ```
   *
   * Synchronous and free: the coordinator broadcasts the map to every
   * registered region on each change, each region republishes it as a local
   * `ShardMapChanged`, and this returns the last one. So it needs no round
   * trip, no DistributedData and no `coordinatorStateStore` — which is what
   * the `/cluster/shards` management endpoint reads it for.
   *
   * `null` until the coordinator has published once for the type, which
   * includes every case where this node has started neither a region nor a
   * proxy for it: nothing broadcasts to a node that never registered. Use
   * {@link shards} when you need entity counts or live refs, and subscribe to
   * `ShardMapChanged` when you need the changes rather than the latest state.
   *
   * `shardHome` is empty until a shard has been placed — nothing asks the
   * coordinator to allocate one before an entity is addressed — while
   * `regions` is populated from the first registration. Read `regions` to
   * answer "who is participating", `shardHome` to answer "what is placed".
   *
   * **How stale it can be.**  As current as the last broadcast that reached
   * this node, and no more: a node partitioned from the coordinator keeps the
   * map it last heard, with its `takenAt` and `leader` saying when and from
   * whom.  What it cannot outlive is this node's membership (#1251).  Once
   * this node is leaving, downed or removed — a leave, a force-down, a downing
   * provider — this answers `null`, so `/cluster/shards` is a
   * 404 rather than a 200 carrying the allocation of a cluster the node is no
   * longer part of.
   */
  shardMap(typeName: string): ShardMapView | null {
    // Checked here as well as on the event that drops the maps: a region's
    // late republish can still land after this node was removed, and it must
    // not refill what that event emptied.
    if (this.selfIsGone()) return null;
    return this.shardMapsByType.get(typeName) ?? null;
  }

  /**
   * Whether this node is on its way out of the cluster or already out of it
   * (#1251).  `leaving` counts: a leave moves self there only
   * after the sharding on this node has shut down, and a leaving node never
   * sees its own `SelfRemoved` — that is a peer's gossip, and its gossip has
   * stopped by then.
   */
  private selfIsGone(): boolean {
    const status = this.cluster.selfMember()?.status;
    return status === 'leaving' || status === 'down' || status === 'removed';
  }

  /**
   * Has the region this node started for `typeName` registered with the
   * coordinator (#1317)?
   *
   * The question a readiness probe asks, and the one **membership convergence
   * does not answer**: a region registers with the coordinator on the leader,
   * over a retry timer of its own, so a fully converged cluster can still hold
   * an unregistered region.  Synchronous and free — it reads a set fed by the
   * `ShardRegionRegistered` subscription, the same way {@link shardMap} reads
   * one fed by `ShardMapChanged`.
   *
   * `false` for a type this node never started; for one whose registration the
   * coordinator refused over a `numShards` mismatch; for one whose region was
   * told it had been evicted for going silent (stale-region detection), until
   * the region's new registration is acknowledged; and for one whose region has
   * stopped (#1465).  In each of those the coordinator places no shard of the
   * type here, which is what a readiness probe reading this must not report as
   * ready.
   *
   * It is this node's account, built from what its region was told, and two
   * situations are worth knowing exactly:
   *
   * - **A leader change does not turn it `false`.**  The region re-registers
   *   with the new coordinator and the node keeps reading as registered while
   *   it does, so an election does not take every node out of rotation at once
   *   — also when the new leader runs no coordinator for the type at all, which
   *   this reading cannot tell apart from a re-registration still in flight.  A
   *   refusal the old leader issued lapses with it: from the change until the
   *   new coordinator answers, {@link registrationRefusal} is `null` and this
   *   stays `false`, waiting rather than refused.
   * - **An eviction is learnt from the coordinator's notice**, a single,
   *   unacknowledged frame.  Should it be lost, this keeps reading `true` while
   *   the coordinator holds no entry for the region — until the region's next
   *   beat reaches it, which the coordinator answers with a request to register:
   *   one `heartbeat-interval` and a round trip.  Without stale-region detection
   *   nothing is evicted, so there is no such window.
   *
   * **What it does *not* gate is message loss.**  A message sent before
   * registration lands is buffered by the region and delivered once the
   * coordinator answers with a shard home — `route` buffers whenever the home
   * is unknown, and `register` re-asks for everything buffered.  A
   * {@link shards} or {@link shardRefFor} query made in that window is asked
   * again once the coordinator acknowledges the region (#1436).  What can
   * still expire is an `ask` wrapped around such a message, or such a query,
   * because each carries its own deadline and that deadline runs while it
   * waits.  So this is the signal to wait on before an `ask` with a tight
   * budget, not a precondition for `tell`.
   */
  isRegistered(typeName: string): boolean {
    return this.registeredTypes.has(typeName);
  }

  /**
   * Why the coordinator refused this node's region for `typeName`, or `null`
   * if it did not (#1300).
   *
   * The refusal used to be one `log.error` and nothing else, which is not
   * something an alert can be built on — and the consequence of missing it is
   * not a missing diagnostic: a refused region keeps running and keeps
   * accepting traffic for the type, everything it accepts buffers, and the end
   * state of an unnoticed refusal is a node out of memory.
   *
   * Carries both shard counts, because "refused" on its own is the report that
   * sends an operator back to the logs.  There is also a counter,
   * `cluster_sharding_registrations_refused_total { type, reason }`, for the
   * alert itself.
   *
   * Cleared when a later registration is accepted, so a rolling deploy that
   * fixes the mismatch stops reporting one — and when the leader moves: a
   * refusal is the verdict of the coordinator that issued it, and from the
   * leader change until the next coordinator answers there is none to report
   * (#1465).  A stop or an eviction leaves it standing; neither says anything
   * about the shard counts it reports.
   */
  registrationRefusal(typeName: string): ShardRegionRegistrationRefused | null {
    return this.registrationRefusals.get(typeName) ?? null;
  }

  /**
   * A ref to one shard.  Allocates the shard if it has no home yet — the same
   * thing a first message for it would have done.
   *
   * The ref is the real thing: the local shard actor when this node hosts it,
   * a `RemoteActorRef` at `/system/cluster/sharding/region-<type>/shard-<n>`
   * otherwise.  `tell`
   * therefore works from anywhere.  `ask` only works when the shard is local,
   * because a one-shot ask ref is not addressable from another node — to query
   * a remote shard, send `GetShardStats` with your own actor's `self` as
   * `replyTo`, or use {@link shards} for the cluster-wide picture.
   *
   * `timeoutMs` defaults to `actor-ts.sharding.shard-region-query-timeout`,
   * exactly as {@link shards} does, and the same lifetime bounds it: a
   * `timeoutMs` longer than a minute — or than `actor-ts.actor.ask-timeout` or
   * this type's query timeout, when either is longer — is not waited out in
   * full.  A placement reported after the region forgot the caller reaches
   * nobody, and the call fails with `AskTimeoutError` once its own `timeoutMs`
   * runs out (#1436).
   *
   * @throws if no region for `typeName` has been started on this node; a
   *   `RangeError`, at once, if `shardId` is not an integer in
   *   `0..numShards - 1` — no coordinator places such a shard, so there is
   *   nothing to wait for (#1436); or if the shard cannot be placed within
   *   `timeoutMs` (`AskTimeoutError`), or only after the region stopped
   *   waiting (above).
   */
  async shardRefFor<TMessage = unknown>(
    typeName: string,
    shardId: number,
    timeoutMs?: number,
  ): Promise<ActorRef<ShardMessage<TMessage>>> {
    const region = this.regionOrThrow(typeName);
    const query: GetShardLocation = { kind: 'sharding.GetShardLocation', shardId };
    return await region.ask<ActorRef<ShardMessage<TMessage>>>(
      query as never,
      timeoutMs ?? this.queryTimeoutOf(typeName),
    );
  }

  /**
   * @internal Hand off this node's shards for every type started through this
   * facade, then stop its coordinators — the cluster is leaving (#1465).  Run
   * by the `cluster-sharding-shutdown-region` phase task and by
   * `Cluster.leave()` before anything else it does; both get the same promise.
   *
   * Leaving used to stop none of it.  The regions, their entities and the
   * coordinators stayed alive, bound to a cluster that had gone, while the
   * remaining members re-homed the shards on `MemberRemoved` — so a shard had
   * two live homes until the process ended, a second writer for a persistent
   * entity fed by local traffic.  And a re-join on the same system could not
   * start a type the left incarnation ran: the old actors held its names.
   *
   * **Regions first, and to the end.**  Stopping a region stops its shards and
   * their entities — each finishes the message it is handling, so a persistent
   * one's write lands, and runs `postStop` — and only then does the region tell
   * the coordinator it is gone.  That makes the coordinator's re-home of those
   * shards start after the last entity here stopped, and the caller holds the
   * leave broadcast back until this resolves, so a peer's `MemberRemoved`
   * cannot overtake it either.  Each region gets its type's `hand-off-timeout`;
   * past it the stop escalates and the leave goes on without it, so an entity
   * stuck in its handler can still overlap its new home — the bound is what
   * keeps a stuck entity from holding the node in the cluster for good.
   * **Coordinators after**: one here may be the
   * active coordinator, and the notices its own regions sent it on the way down
   * are queued ahead of its stop.
   *
   * Resolves once every name is free again, not merely once every actor has
   * stopped — see {@link stopReleasingName}.
   */
  _shutdown(): Promise<void> {
    this.shutdownBegun ??= this.stopShardingActors();
    return this.shutdownBegun;
  }

  private async stopShardingActors(): Promise<void> {
    await Promise.all(Array.from(this.regionPathsByType, ([typeName, path]) => {
      const region = this.regionsByPath.get(path);
      return region === undefined ? undefined : this.stopReleasingName(region, typeName, 'region');
    }));
    await Promise.all(Array.from(this.coordinators, ([typeName, coordinator]) =>
      this.stopReleasingName(coordinator, typeName, 'coordinator')));
  }

  /**
   * Stop `actor` gracefully, within `typeName`'s hand-off timeout, and resolve
   * once its name is free.
   *
   * `gracefulStop` resolves on the `Terminated`, and the runtime tells a
   * watcher before it tells the parent — so for a turn or two after that the
   * parent still holds the name, and a re-join starting the type on the next
   * line collided on it.  The parent's notice is already queued by then; only
   * the event loop has to reach it, which is all the loop below waits for, with
   * the same budget as a bound.
   */
  private async stopReleasingName(
    actor: ActorRef<unknown>,
    typeName: string,
    role: 'region' | 'coordinator',
  ): Promise<void> {
    const budgetMs = this.handOffTimeoutByType.get(typeName) ?? DEFAULT_HAND_OFF_TIMEOUT_MS;
    let expired = false;
    const deadline = this.system.scheduler.scheduleOnceFunction(budgetMs, () => { expired = true; });
    try {
      const stopped = await gracefulStop(actor, budgetMs);
      const segments = parsePathSegments(actor.path.toString());
      while (!expired && this.system._resolvePath(segments).exists((current) => current === actor)) {
        await nextMacrotask();
      }
      if (!stopped || expired) {
        this.system.log.warn(
          `[sharding] the ${role} for '${typeName}' did not stop within its hand-off timeout of `
          + `${budgetMs} ms while the cluster was leaving; it has been told to stop at once and the leave `
          + 'goes on without it.  Until it has gone, what it still runs may overlap its new home, and a '
          + 're-join cannot start the type',
        );
      }
    } finally {
      deadline.cancel();
    }
  }

  /**
   * The configured query wait for a type, or the built-in one.
   *
   * The fallback covers a type started before this node learned about it —
   * there is none today, since {@link regionOrThrow} runs first and every
   * `start` fills the map, but a lookup that can miss should not return
   * `undefined` into an `ask`.
   */
  private queryTimeoutOf(typeName: string): number {
    return this.queryTimeoutByType.get(typeName) ?? DEFAULT_SHARD_REGION_QUERY_TIMEOUT_MS;
  }

  private regionOrThrow(typeName: string): ActorRef<unknown> {
    const region = this.findRegionByType(typeName);
    if (!region) {
      throw new Error(
        `[sharding] no region for type '${typeName}' on this node — `
        + `call sharding.start(...) or sharding.startProxy(...) first`,
      );
    }
    return region;
  }

  /* ------------------------------- Internal -------------------------------- */

  /**
   * The cluster event stream, of which exactly one event is ours.  Membership
   * belongs to whoever else subscribed; sharding only reacts to the shard map
   * its own regions republish.
   */
  private onClusterEvent(event: ClusterEvent): void {
    match(event)
      .with(P.instanceOf(ShardMapChanged), (e) => this.onShardMapChanged(e))
      // One arm for both member events, ahead of SelfRemoved: the three classes
      // have the same shape, so any earlier arm narrows the others away.
      .with(P.union(P.instanceOf(MemberDown), P.instanceOf(MemberRemoved)), (e) => this.onMemberDownOrRemoved(e))
      .with(P.instanceOf(SelfRemoved), () => this.onSelfRemoved())
      .with(P.instanceOf(ShardRegionRegistered), (e) => this.onShardRegionRegistered(e))
      .with(
        P.instanceOf(ShardRegionRegistrationRefused),
        (e) => this.onShardRegionRegistrationRefused(e),
      )
      .otherwise(() => this.onOtherClusterEvent());
  }

  private onShardRegionRegistered(event: ShardRegionRegistered): void {
    this.registeredTypes.add(event.type);
    // An accepted registration ends the refusal it may have followed: a
    // rolling deploy that fixes `numShards` re-registers, and a stale refusal
    // left standing here would keep reporting a problem that is over.
    this.registrationRefusals.delete(event.type);
  }

  private onShardRegionRegistrationRefused(event: ShardRegionRegistrationRefused): void {
    this.registrationRefusals.set(event.type, event);
    this.registeredTypes.delete(event.type);
  }

  /**
   * This node's region for `typeName` stopped being registered without a
   * refusal: the coordinator evicted it for going silent, or the region
   * stopped (#1465).  Called by the region itself — see
   * `ShardRegionConfig.onRegistrationLost` — on its own turn, so it lands in
   * order with the `ShardRegionRegistered` that announces the registration
   * after it.
   *
   * A refusal on record is left alone: an eviction or a stop says nothing about
   * the shard counts the refusal reports.
   */
  private onShardRegionRegistrationLost(typeName: string): void {
    this.registeredTypes.delete(typeName);
  }

  /**
   * The leader moved while this node's region for `typeName` stood refused
   * (#1465).  A refusal is a verdict of one leader term — the region drops its
   * own latch and asks the new coordinator — so the record goes too, rather
   * than naming a coordinator that no longer governs the type for as long as
   * no new one answers.  The type is not registered either way: a new verdict,
   * acceptance or refusal, arrives as an event of its own.
   */
  private onShardRegionRegistrationRefusalLapsed(typeName: string): void {
    this.registrationRefusals.delete(typeName);
  }

  /**
   * Stamped with the receiving node's clock and its own view of the leader,
   * because that is what this node can honestly claim: the event carries
   * neither, and the coordinator that produced it publishes only while it is
   * the active one, so the leader at arrival time is the map's author.
   */
  private onShardMapChanged(event: ShardMapChanged): void {
    const leader = this.cluster.leader().fold(() => '', (member) => member.address.toString());
    this.shardMapsByType.set(event.type, shardMapViewOf(event, leader, Date.now()));
  }

  /** This node left the cluster: its maps describe a cluster it is not in (#1251). */
  private onSelfRemoved(): void {
    this.dropShardMaps();
  }

  /**
   * Downed — by a provider, the detector or an operator — or removed without
   * the `SelfRemoved` of a leave, when it is this node (#1251).
   */
  private onMemberDownOrRemoved(event: MemberDown | MemberRemoved): void {
    if (event.member.address.equals(this.cluster.selfAddress)) this.dropShardMaps();
  }

  private dropShardMaps(): void {
    this.shardMapsByType.clear();
  }

  /**
   * Leadership, a replayed snapshot, and membership changes of other nodes.
   * All of them can move the shard map, and none of them says how — the
   * coordinator recomputes and publishes `ShardMapChanged`, which is the only
   * event that can.  This node's own removal is the exception, handled above:
   * no map is current for a node outside the cluster.
   */
  private onOtherClusterEvent(): void {}

  /**
   * @param numShards Resolved by the caller from the same options the region
   *   is built with.  Passed rather than looked up: reading it back out of
   *   `numShardsByType` made the result depend on whether `start` had reached
   *   the line that populates that map, and on the first start of a type it
   *   had not (#1026).
   */
  private ensureCoordinator(options: StartShardingOptionsType<unknown>, numShards: number): void {
    if (this.coordinators.has(options.typeName)) return;
    // Resolved before anything is spawned, so a switch with no backend behind
    // it is refused by `start()` itself and leaves no coordinator behind.
    const lease = options.lease ?? this.leaseFromConfiguration(options);
    const coordinatorOptions = ShardCoordinatorOptions.create()
      .withTypeName(options.typeName)
      .withCluster(this.cluster)
      .withAllocationStrategy(options.allocationStrategy ?? new HashAllocationStrategy())
      .withNumShards(numShards)
      .withLocalResolver((path) =>
        this.regionsByPath.get(path)
        ?? this.coordinators.get(this.typeNameFromCoordinatorPath(path) ?? '')
        ?? null);
    if (options.role !== undefined) coordinatorOptions.withRole(options.role);
    if (options.rebalanceIntervalMs !== undefined) coordinatorOptions.withRebalanceIntervalMs(options.rebalanceIntervalMs);
    if (options.handOffTimeoutMs !== undefined) coordinatorOptions.withHandOffTimeoutMs(options.handOffTimeoutMs);
    if (options.rebalanceAbsoluteLimit !== undefined) coordinatorOptions.withRebalanceAbsoluteLimit(options.rebalanceAbsoluteLimit);
    if (options.rebalanceRelativeLimit !== undefined) coordinatorOptions.withRebalanceRelativeLimit(options.rebalanceRelativeLimit);
    if (options.rememberEntities !== undefined) coordinatorOptions.withRememberEntities(options.rememberEntities);
    const store = this.resolveRememberEntitiesStore(options);
    if (store !== undefined) coordinatorOptions.withRememberEntitiesStore(store);
    const coordinatorStateStore = this.resolveCoordinatorStateStore(options);
    if (coordinatorStateStore !== undefined) coordinatorOptions.withCoordinatorStateStore(coordinatorStateStore);
    if (options.coordinatorStateLoadTimeoutMs !== undefined) {
      coordinatorOptions.withCoordinatorStateLoadTimeoutMs(options.coordinatorStateLoadTimeoutMs);
    }
    if (lease !== undefined) coordinatorOptions.withLease(lease);
    if (options.acquireRetryIntervalMs !== undefined) coordinatorOptions.withAcquireRetryIntervalMs(options.acquireRetryIntervalMs);
    // The coordinator half of stale-region detection (#853).  The region reads
    // the switch too — it is what makes it beat — and `regionHeartbeatIntervalMs`
    // never comes here, the same split `rebalanceIntervalMs` has in reverse.
    if (options.staleRegionDetection !== undefined) coordinatorOptions.withStaleRegionDetection(options.staleRegionDetection);
    if (options.regionStaleAfterMs !== undefined) coordinatorOptions.withRegionStaleAfterMs(options.regionStaleAfterMs);
    const ref = this.system._spawnSystemActor(
      () => new ShardCoordinator(coordinatorOptions),
      SystemGroups.clusterSharding,
      shardCoordinatorName(options.typeName),
    );
    this.coordinators.set(options.typeName, ref as ActorRef<unknown>);
    const wellKnownPath = coordinatorPath(this.system.name, options.typeName);
    // The registry is keyed on the well-known path, so a drift between it and
    // the spawn location would silently route past this handler.
    assertSpawnedAt(wellKnownPath, ref);
    this.regionsByPath.set(wellKnownPath, ref as ActorRef<unknown>);
  }

  /**
   * The coordinator's lease when `useLease` asks for one and no `withLease(…)`
   * supplied it — built from `actor-ts.coordination.lease` in this system's
   * config, named after the type and owned by this node (#1454).
   *
   * The system's scheduler arms the renewal, which keeps the lease on the
   * system's clock and stops it with the system.
   */
  private leaseFromConfiguration(options: StartShardingOptionsType<unknown>): Lease | undefined {
    if (options.useLease !== true) return undefined;
    const requestedBy = `${ConfigKeys.sharding.useLease} (or withUseLease(true)) for sharded type '${options.typeName}'`;
    return configuredLeaseFor(this.system.config, requestedBy).build(
      { kind: 'sharding', typeName: options.typeName },
      this.cluster.selfAddress,
      this.system.scheduler,
    );
  }

  /**
   * Resolve the `rememberEntitiesStore` for a sharded type:
   *
   *   - User passed `null`           → keep registry in-memory only.
   *   - User passed an instance      → use it as-is.
   *   - rememberEntities=false       → no persistence regardless.
   *   - rememberEntities=true (default path) → auto-instantiate
   *     `JournalRememberEntitiesStore` from the system's persistence
   *     extension so the registry survives cluster cold-starts
   *     without the user wiring anything up.
   */
  private resolveRememberEntitiesStore(
    options: StartShardingOptionsType<unknown>,
  ): RememberEntitiesStore | undefined {
    if (!options.rememberEntities) return undefined;
    if (options.rememberEntitiesStore === null) return undefined;
    if (options.rememberEntitiesStore) return options.rememberEntitiesStore;
    const persistenceExtension = this.system.extension(PersistenceExtensionId);
    const journal = persistenceExtension.journal;
    // The one fail-fast of the storage-locality guard (#1356), and only on
    // this auto path — an explicit store or `null` above is the user's own
    // wiring.  The registry must be one database for the whole cluster: the
    // coordinator is leader-hosted, and on failover the next leader calls
    // `store.load(typeName)` against whatever ITS node's journal holds — the
    // multi-node suite hand-injects one shared journal into every role
    // precisely because of this, and nothing else checks it.
    if (journal.storageLocality === 'node-local' && this.cluster.expectsRemotePeers()) {
      throw new StorageLocalityError(
        `cluster.sharding: rememberEntities=true auto-wired its registry from this node's journal, `
        + `but '${journal.constructor.name}' declares node-local storage and the cluster expects remote `
        + 'peers — on coordinator failover the next leader replays ITS OWN journal and forgets every '
        + 'remembered entity (#1356). Wire a shared journal, pass an explicit rememberEntitiesStore '
        + '(e.g. CassandraRememberEntitiesStore), or pass rememberEntitiesStore: null to keep the '
        + 'registry in memory only.',
      );
    }
    // Wired while standalone it cannot be un-wired later, so the arrival of
    // the first remote peer surfaces this note at error level instead.
    persistenceExtension.noteStoreUse('remember-entities', journal, 'error');
    return new JournalRememberEntitiesStore(journal);
  }

  /**
   * The coordinator's state store: an explicit `coordinatorStateStore`, or —
   * with `persistCoordinatorState` on — one over the persistence extension's
   * journal (#1188).
   *
   * Guarded like the remember-entities registry above, for the same reason:
   * the next leader reads what the previous one wrote, so the journal has to be
   * one database for the whole cluster, and a node-local one on a node that
   * expects remote peers would hand every new leader an empty or stale map.
   */
  private resolveCoordinatorStateStore(options: StartShardingOptionsType<unknown>): CoordinatorStateStore | undefined {
    if (options.coordinatorStateStore !== undefined) return options.coordinatorStateStore;
    if (options.persistCoordinatorState !== true) return undefined;
    const persistenceExtension = this.system.extension(PersistenceExtensionId);
    const journal = persistenceExtension.journal;
    if (journal.storageLocality === 'node-local' && this.cluster.expectsRemotePeers()) {
      throw new StorageLocalityError(
        `cluster.sharding: persistCoordinatorState=true wired the coordinator state of '${options.typeName}' to `
        + `this node's journal, but '${journal.constructor.name}' declares node-local storage and the cluster `
        + 'expects remote peers — the next leader would read ITS OWN journal and find a stale or empty map '
        + '(#1188, #1356). Wire a shared journal, or pass an explicit coordinatorStateStore.',
      );
    }
    persistenceExtension.noteStoreUse('coordinator-state', journal, 'error');
    return new JournalCoordinatorStateStore(journal);
  }

  /**
   * Recover a typeName from a coordinator path — the inverse of
   * `coordinatorPath`, used by the local resolver to answer for a coordinator
   * this node hosts.  Anchored on the group segment so a region path
   * (`.../sharding/region-cart`) cannot match.
   */
  private typeNameFromCoordinatorPath(path: string): string | null {
    const match = path.match(/\/sharding\/coordinator-([^/]+)$/);
    return match ? match[1]! : null;
  }

  private findRegionByType(typeName: string): ActorRef<unknown> | null {
    const path = this.regionPathsByType.get(typeName);
    return path === undefined ? null : this.regionsByPath.get(path) ?? null;
  }

  private dispatchEnvelope(env: EnvelopeMessage): void {
    const ref = this.regionsByPath.get(env.to);
    if (!ref) {
      this.system.log.warn(`[sharding] no region/coordinator registered for ${env.to}`);
      return;
    }
    ref.tell(env.body as never);
  }
}

/**
 * One trip round the event loop.  A host timer rather than the system
 * scheduler on purpose: what {@link ClusterSharding} waits for with it is a
 * dispatcher turn, and a virtual scheduler nobody advances would never fire.
 */
function nextMacrotask(): Promise<void> {
  return new Promise<void>((resolve) => { setTimeout(resolve, 0); });
}

export { isShardingMessage };
