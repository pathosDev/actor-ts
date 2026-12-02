import { match, P } from 'ts-pattern';
import { Actor } from '../Actor.js';
import { ActorRef } from '../ActorRef.js';
import type { ActorCell } from '../internal/ActorCell.js';
import { LocalActorRef } from '../internal/LocalActorRef.js';
import { SystemActorNames, SystemGroups } from '../internal/SystemPaths.js';
import { Terminated } from '../SystemMessages.js';
import type { ActorSystem } from '../ActorSystem.js';
import type { Logger } from '../Logger.js';
import type { Cancellable } from '../Scheduler.js';
import { extensionId, type Extension, type ExtensionId } from '../Extension.js';
import { DEFAULT_ASK_TIMEOUT_MS, DEFAULT_GOSSIP_INTERVAL_MS } from '../util/Constants.js';
import { mergeOptions } from '../util/OptionsMerge.js';
import { metricsOf } from '../metrics/MetricsExtension.js';
import { randomId } from '../util/RandomString.js';
import {
  DEFAULT_LOG_DATA_SIZE_EXCEEDING_BYTES,
  DEFAULT_MAX_GOSSIP_BYTES,
  DEFAULT_MAX_PENDING_QUORUM_REQUESTS,
  DEFAULT_MAX_QUORUM_TIMEOUT_MS,
  DEFAULT_MAX_PRUNING_DISSEMINATION_MS,
  DEFAULT_PRUNING_INTERVAL_MS,
  DEFAULT_PRUNING_MARKER_TIME_TO_LIVE_MS,
  DistributedDataOptionsValidator,
  readDistributedDataOptionsFromConfig,
} from './DistributedDataOptions.js';
import type { DistributedDataOptions, DistributedDataOptionsType } from './DistributedDataOptions.js';
import type { Cluster } from '../cluster/Cluster.js';
import { MemberRemoved, MemberUp } from '../cluster/ClusterEvents.js';
import { NodeAddress } from '../cluster/NodeAddress.js';
import type { WireMessage } from '../cluster/Protocol.js';
import { RemoteActorRef } from '../cluster/RemoteActorRef.js';
import type { Crdt, CrdtIdentityFunction, ReplicaId } from './Crdt.js';
import { incarnationOfReplicaId, replicaIdOf } from './ReplicaIdentity.js';
import {
  NO_PRUNING_MARKERS,
  decodePruningMarkers,
  mergePruningMarkers,
  pruningMarkersToJSON,
  withSeen,
  withoutLiveReplicas,
  withoutPerformed,
  type PruningMarkers,
  type PruningMarkersJson,
  type PruningState,
} from './ReplicaPruning.js';
import { DurableDistributedDataStore } from './DurableDistributedDataStore.js';
import { GOSSIP_SKIP_WARN_INTERVAL_MS, MAX_CRDT_NESTING_DEPTH } from './Constants.js';
import { encodeJsonTree } from '../serialization/JsonTree.js';
import { CrdtDecodeError } from './CrdtWireValidation.js';
import { GCounter, type GCounterJson } from './GCounter.js';
import { GCounterMap, type GCounterMapJson } from './GCounterMap.js';
import { PNCounter, type PNCounterJson } from './PNCounter.js';
import { GSet, type GSetJson } from './GSet.js';
import { ORSet, type ORSetJson } from './ORSet.js';
import { ORMap, type ORMapJson } from './ORMap.js';
import { LWWRegister, type LWWRegisterJson } from './LWWRegister.js';
import { LWWMap, type LWWMapJson } from './LWWMap.js';
import { MVRegister, type MVRegisterJson } from './MVRegister.js';

/* =========================== JSON discriminator ======================== */

/** Discriminated union of every CRDT's wire representation. */
export type CrdtJson =
  | GCounterJson
  | PNCounterJson
  | GSetJson
  | ORSetJson
  | LWWRegisterJson<unknown>
  | GCounterMapJson
  | LWWMapJson<unknown>
  | MVRegisterJson<unknown>
  | ORMapJson;

/**
 * Reconstruct a CRDT from its `toJSON()` payload.  Dispatches on the
 * `kind` discriminator each impl writes — adding a new CRDT type is
 * one more case here.  Returned as `Crdt<unknown>` because the
 * concrete type is only known at the call site that asked for the
 * key in the first place.
 *
 * Exported so containers like `ORMap` (whose values are themselves
 * CRDTs of arbitrary kind) can wire it as their inner-value decoder.
 *
 * ## Reference example: discriminated-union dispatch
 *
 * This function is the **codebase's reference shape** for
 * dispatching on a closed string-literal-discriminator union.  Two
 * properties matter:
 *
 *   1. **No `default` arm** — the switch lists every kind explicitly.
 *      The `default` branch's `const _exhaustive: never = json`
 *      assertion gives compile-time exhaustiveness: TypeScript
 *      narrows `json` to `never` after all real arms; adding a new
 *      variant to `CrdtJson` without a matching `case` makes
 *      `json` *not* assignable to `never` and the file fails to
 *      compile.
 *
 *   2. **`throw` inside the default** — defensive belt-and-braces
 *      for the type-erasure boundary (legacy wire data, force-casts).
 *      Unreachable from well-typed callers.
 *
 * Equivalent shape: `match(json).with({ kind: 'X' }, ...).exhaustive()`
 * from `ts-pattern`.  Used elsewhere in the codebase when the
 * discriminator is more complex than a string literal (e.g. nominal
 * type via `instanceof`).  Both forms achieve compile-time
 * exhaustiveness; pick the more readable one per site.
 *
 * **Do not** add a permissive `default` case that returns a stub —
 * it defeats the exhaustiveness check and turns missing variants
 * into silent runtime bugs.
 *
 * The switch itself lives in {@link decodeCrdtAtDepth}, which carries the
 * nesting depth `ORMap` recursion has to bound; this is the entry point that
 * starts it at zero.
 *
 * ## The `identity` parameter
 *
 * A CRDT's identity function is a closure and cannot travel on the wire, so a
 * decoder has to be told which one to file elements under.  Passing none
 * leaves every set- and map-shaped value on the built-in `JSON.stringify`
 * dedup, which is what made the documented `identity` option inert for
 * anything DistributedData materialised from a frame or from its durable
 * record (#766).  The four kinds that have no element identity — the two
 * counters and the two registers — ignore it.
 *
 * Only the *outer* value is covered: an `ORMap`'s inner CRDTs decode through
 * this same dispatcher with no identity, because nothing in the frame or in
 * the caller's empty template says what theirs should be.
 */
export function decodeCrdt(json: CrdtJson, identity?: CrdtIdentityFunction): Crdt<any> {
  return decodeCrdtAtDepth(json, 0, identity);
}

function decodeCrdtAtDepth(json: CrdtJson, depth: number, identity: CrdtIdentityFunction | undefined): Crdt<any> {
  if (depth > MAX_CRDT_NESTING_DEPTH) {
    throw new CrdtDecodeError(`CRDT nesting deeper than ${MAX_CRDT_NESTING_DEPTH} levels`);
  }
  if (typeof json !== 'object' || json === null) {
    throw new CrdtDecodeError('CRDT payload must be an object');
  }
  switch (json.kind) {
    case 'GCounter':
      return GCounter.fromJSON(json);
    case 'PNCounter':
      return PNCounter.fromJSON(json);
    case 'GSet':
      return GSet.fromJSON<unknown>(json, { identity });
    case 'ORSet':
      return ORSet.fromJSON<unknown>(json, { identity });
    case 'LWWRegister':
      return LWWRegister.fromJSON<unknown>(json);
    case 'GCounterMap':
      return GCounterMap.fromJSON<unknown>(json, { identity });
    case 'LWWMap':
      return LWWMap.fromJSON<unknown, unknown>(json, { identity });
    case 'MVRegister':
      return MVRegister.fromJSON<unknown>(json);
    case 'ORMap':
      return ORMap.fromJSON<unknown, Crdt<any>>(
        json,
        // Inner CRDTs decode through the same dispatcher — a value can
        // be any of the registered CRDT kinds.  Identity stops at this level;
        // see the entry point's doc.
        (inner) => decodeCrdtAtDepth(inner as CrdtJson, depth + 1, undefined) as Crdt<any>,
        { identity },
      );
    default: {
      const _exhaustive: never = json;
      void _exhaustive;
      throw new Error(`decodeCrdt: unknown CRDT kind`);
    }
  }
}

/**
 * `identity`, answering with the built-in `JSON.stringify` key for an element
 * it refuses rather than throwing.
 *
 * Exactly one caller — {@link DistributedDataActor.repairKeying}, and
 * deliberately not any wire decode.  Its doc carries the reasoning; the short
 * version is that the value being repaired is one this replica already holds,
 * so a refused element has to keep a key rather than cost the key its identity,
 * whereas a frame that arrives *after* the identity is known is refused by
 * `decodeOrDrop` and loses nothing.
 *
 * `JSON.stringify` is spelled out here rather than imported because every CRDT
 * module declares its own module-local `defaultIdentity` on purpose — see
 * `Crdt.customIdentity`, which identity-compares against it.
 */
function withDefaultKeyForRefusedElements(identity: CrdtIdentityFunction): CrdtIdentityFunction {
  return (value) => {
    try {
      return identity(value);
    } catch {
      return JSON.stringify(value);
    }
  };
}

/* ============================ kind conflicts =========================== */

/**
 * The two CRDT kinds that keep a pair of values from merging.  `nested` says
 * the disagreement sits inside an `ORMap` entry both values hold, and the kinds
 * are then that entry's.
 */
type CrdtKindConflict = {
  readonly held: string;
  readonly received: string;
  readonly nested: boolean;
};

/**
 * Whether `received` can be merged into `held`, and if not, which kinds stand
 * in the way.
 *
 * `merge` takes an argument of its own kind and does not check that it got
 * one.  Given another kind, most merges throw, an empty `LWWRegister` returns
 * the other value whatever it is, and a few pairs return a value whose own
 * `toJSON` throws — so the question has to be asked before merging; catching
 * afterwards would still let the silent cases through.
 *
 * `ORMap` is the one kind that holds other CRDTs, and its merge pairs up the
 * entries both sides hold by id, removed ones included.  The check descends
 * into exactly those pairs, read from the two maps' entry tables.  No public
 * accessor shows a removed entry; the encoded form does, but encoding both
 * maps on every merge measured at about twice the cost of the merge itself
 * for 1 000 and 10 000 entries, where walking the tables adds a few percent.
 * A map whose table is not where {@link ormapEntryTable} looks, and two
 * values of one kind built from different class objects, take the encoded
 * form instead — slower, never wrong.  Two values of one class of any other
 * kind cannot disagree, which keeps the path every ordinary merge takes to a
 * single comparison.
 */
function crdtKindConflict(held: Crdt<any>, received: Crdt<any>, nested = false): CrdtKindConflict | null {
  if (held.constructor === received.constructor) {
    if (!(held instanceof ORMap)) return null;
    const conflict = entryTableKindConflict(held, received as ORMap<unknown, Crdt<any>>);
    if (conflict !== undefined) return conflict;
  }
  return encodedKindConflict(held.toJSON(), received.toJSON(), nested);
}

/**
 * The kind conflict among the entries two ORMaps both hold, or `null` — and
 * `undefined` when either entry table is not where it is expected, so the
 * caller asks the encoded form instead.
 *
 * It walks the smaller table and looks each id up in the larger one, which
 * finds the same pairs as walking either.
 */
function entryTableKindConflict(
  held: ORMap<unknown, Crdt<any>>,
  received: ORMap<unknown, Crdt<any>>,
): CrdtKindConflict | null | undefined {
  const heldTable = ormapEntryTable(held);
  const receivedTable = ormapEntryTable(received);
  if (heldTable === null || receivedTable === null) return undefined;
  const heldIsSmaller = heldTable.size <= receivedTable.size;
  const [smaller, larger] = heldIsSmaller ? [heldTable, receivedTable] : [receivedTable, heldTable];
  for (const [id, entry] of smaller) {
    const counterpart = larger.get(id);
    if (counterpart === undefined) continue;
    const conflict = heldIsSmaller
      ? crdtKindConflict(entry.value, counterpart.value, true)
      : crdtKindConflict(counterpart.value, entry.value, true);
    if (conflict !== null) return conflict;
  }
  return null;
}

/**
 * An ORMap's entry table — every entry it holds by id, removed ones included
 * — or `null` when it is not where this looks.
 *
 * `ORMap` keeps the table private and offers no accessor that includes
 * removed entries, so this reads it by name, and falls back rather than
 * fails when it is gone.  `DistributedDataMergeTypeMismatch.test.ts` checks
 * the table is still there, so the walk cannot quietly turn into an encode of
 * both maps on every merge.
 */
function ormapEntryTable(map: ORMap<unknown, Crdt<any>>): ReadonlyMap<string, { readonly value: Crdt<any> }> | null {
  const table = (map as unknown as { readonly entries?: unknown }).entries;
  return table instanceof Map ? (table as ReadonlyMap<string, { readonly value: Crdt<any> }>) : null;
}

function encodedKindConflict(held: unknown, received: unknown, nested: boolean): CrdtKindConflict | null {
  const heldKind = encodedKind(held);
  const receivedKind = encodedKind(received);
  if (heldKind !== receivedKind) return { held: heldKind, received: receivedKind, nested };
  if (heldKind !== 'ORMap') return null;
  const heldValues = (held as ORMapJson).values;
  const receivedValues = (received as ORMapJson).values;
  for (const id of Object.keys(heldValues)) {
    if (!Object.hasOwn(receivedValues, id)) continue;
    const conflict = encodedKindConflict(heldValues[id], receivedValues[id], true);
    if (conflict !== null) return conflict;
  }
  return null;
}

/** The `kind` an encoded CRDT names, or `unknown` for a value that names none. */
function encodedKind(encoded: unknown): string {
  if (typeof encoded === 'object' && encoded !== null) {
    const kind = (encoded as { readonly kind?: unknown }).kind;
    if (typeof kind === 'string') return kind;
  }
  return 'unknown';
}

/**
 * Empty-CRDT factory.  Callers pass this to `update(key, factory, mutator)`
 * so the extension can materialize a brand-new CRDT for a key that
 * doesn't exist yet — without DistributedData itself needing to know
 * about every CRDT type.
 *
 *   GCounter.empty       satisfies CrdtFactory<GCounter>
 *   () => ORSet.empty()  satisfies CrdtFactory<ORSet<X>>
 */
export type CrdtFactory<C extends Crdt<C>> = () => C;

/* ============================== gossip wire ============================ */

/**
 * One gossip round = a snapshot of every key this replica currently
 * knows.  Receivers merge each entry into their own state.
 *
 * Deliberately simple: no digest, no delta — just push the full set
 * to one random peer per tick.  Cheap to implement and good enough
 * for the small-to-medium stores DistributedData is meant for.
 */
type DDataGossipMessage = {
  readonly kind: 'ddata-gossip';
  readonly from: ReturnType<NodeAddress['toJSON']>;
  /** Keyed by user-key; payload is the CRDT's own JSON discriminator. */
  readonly entries: Record<string, CrdtJson>;
  /**
   * The pruning markers of the keys in {@link entries} that carry any, keyed
   * the same way — absent when none does (#955).  A key's markers travel in
   * the same frame as its value on purpose: a replica that adds itself to a
   * marker's `seen` has merged the value it came with, and the owner learns
   * that only from a frame carrying both.
   */
  readonly pruning?: Record<string, PruningMarkersJson>;
};

/* ====================== quorum write / read wire ======================= */

/**
 * Quorum-write request — sent by the originator of a
 * `updateAsync(..., { consistency: 'majority' | 'all' | { from } })`
 * call to every other up-member.  Each receiver merges `value` into
 * its local replica (same merge as gossip) and replies with a
 * `DDataWriteAcknowledgmentMessage` carrying the same `pendingId` so the originator
 * can match it to the pending write.
 */
type DDataWriteRequestMessage = {
  readonly kind: 'ddata-write-request';
  readonly from: ReturnType<NodeAddress['toJSON']>;
  readonly pendingId: string;
  readonly key: string;
  readonly value: CrdtJson;
  /** The key's pruning markers, when it carries any — see {@link DDataGossipMessage.pruning}. */
  readonly pruning?: PruningMarkersJson;
};

type DDataWriteAcknowledgmentMessage = {
  readonly kind: 'ddata-write-ack';
  readonly from: ReturnType<NodeAddress['toJSON']>;
  readonly pendingId: string;
  readonly key: string;
};

/**
 * Quorum-read request — sent by the originator of a
 * `getAsync(..., { consistency: ... })` call to every other
 * up-member.  Each receiver replies with its current local value
 * (or `null` if it has no entry) so the originator can merge the
 * responses and return the result.
 */
type DDataReadRequestMessage = {
  readonly kind: 'ddata-read-request';
  readonly from: ReturnType<NodeAddress['toJSON']>;
  readonly pendingId: string;
  readonly key: string;
};

type DDataReadResponseMessage = {
  readonly kind: 'ddata-read-response';
  readonly from: ReturnType<NodeAddress['toJSON']>;
  readonly pendingId: string;
  readonly key: string;
  readonly value: CrdtJson | null;
  /** The key's pruning markers, when it carries any — see {@link DDataGossipMessage.pruning}. */
  readonly pruning?: PruningMarkersJson;
};

/* ============================== consistency =========================== */

/**
 * Quorum target for `updateAsync` / `getAsync`.
 *
 *   - `'local'` — return immediately after applying locally.  Equivalent
 *     to the sync `update` / `get` API, kept for API symmetry.
 *   - `'majority'` — wait for `floor(N/2)+1` replicas (incl. self).
 *   - `'all'` — wait for every up-member.
 *   - `{ from: K }` — wait for `K` replicas (clamped to `[1, N]`).
 *
 * `N` is `cluster.upMembers().length` at the moment the call starts.
 * Self always counts as the first ack (the local apply is synchronous),
 * so a single-node cluster resolves immediately regardless of the
 * chosen consistency level.
 */
export type WriteConsistency = 'local' | 'majority' | 'all' | { readonly from: number };

export type ReadConsistency = WriteConsistency;

/* ============================== extension ============================== */

/**
 * Cluster-wide replicated key-value store of CRDTs.  Each node hosts
 * one local replica.  `update(key, ...)` mutates the local replica
 * (idempotent, conflict-free), and gossip fans the state out so
 * every replica eventually agrees on `merge(...)` of all updates.
 *
 * **Lifecycle:** call `extension(DistributedDataId).start(cluster)`
 * once per process to spawn the internal gossip actor.  Subsequent
 * calls return the same handle.
 *
 *   const dd = system.extension(DistributedDataId).start(cluster);
 *   dd.update('cart-42', () => ORSet.empty<string>(),
 *     (cart) => cart.add(dd.selfReplicaId(), 'apple'));
 *   const cart = dd.get<ORSet<string>>('cart-42');
 *
 * **Limits / non-goals (v1):**
 *   - Full-state push on every gossip tick, sliced to fit one frame.
 *     There is no delta tracking and no per-peer receipt history, so
 *     gossip volume follows total state rather than update rate; a
 *     store larger than `maxGossipBytes` is pushed a slice at a time
 *     and converges over several ticks instead of one (#691).  Delta
 *     replication is #444.
 *   - A single key whose own encoding exceeds that budget cannot be
 *     sliced any further — it is skipped and warned about, and it does
 *     not converge.  See `DistributedDataOptionsType.maxGossipBytes`.
 *   - Durability is opt-in: without `durableStore` the replica lives
 *     in memory and a full cluster restart starts every node empty.
 *   - No tombstone delete; `delete(key)` is best-effort and can be
 *     undone by an in-flight gossip from a peer who still has the
 *     key.  Plan a workload-specific tombstone pattern (typically
 *     embed deletion in the CRDT — e.g. `ORSet.remove`).
 */
export class DistributedData implements Extension {
  private _handle: DistributedDataHandle | null = null;
  private _cluster: Cluster | null = null;

  constructor(private readonly system: ActorSystem) {}

  start(cluster: Cluster, options: DistributedDataOptions = {}): DistributedDataHandle {
    if (this._handle && this._cluster === cluster) return this._handle;
    if (this._handle) {
      throw new Error('DistributedData is already bound to a different cluster');
    }
    this._cluster = cluster;
    // The documented precedence: explicit options beat
    // `actor-ts.distributed-data.*`, which beats the actor's built-ins.
    // Validation runs once here, on the merged settings, so a bad value is
    // caught whether it came from the builder, a plain object or HOCON.
    const resolvedOptions = mergeOptions<DistributedDataOptionsType>(
      {},
      readDistributedDataOptionsFromConfig(this.system.config),
      options as Partial<DistributedDataOptionsType>,
    );
    new DistributedDataOptionsValidator().validate(resolvedOptions);

    // The extension exposes a synchronous API; the internal actor owns
    // the state and the gossip loop.  We hand the actor a setter for a
    // shared "view" the public handle reads, so callers don't have to
    // ask().
    const view: SharedView = {
      state: new Map(),
      pruning: new Map(),
      listeners: new Map(),
      subscriberSlots: new Map(),
      subscribers: new Map(),
      durable: resolvedOptions.durableStore
        ? {
            store: new DurableDistributedDataStore(resolvedOptions.durableStore, cluster.selfAddress.toString()),
            saveInFlight: false,
            dirty: false,
          }
        : null,
    };
    const ref = this.system._spawnSystemActor(
      () => new DistributedDataActor({ cluster, options: resolvedOptions, view }),
      SystemGroups.clusterCrdt,
      SystemActorNames.distributedData,
    );
    // Register wire handlers SYNCHRONOUSLY here — `spawn` returns
    // before the actor's async `preStart` has run, but quorum
    // writes/reads need every peer to already be routing inbound
    // requests by the time the originator sends them.  Forwarding via
    // `ref.tell(...)` instead of `self.tell(...)` is safe: messages
    // queued before preStart completes wait in the mailbox.
    const unsubscribes: Array<() => void> = [];
    for (const kind of [
      'ddata-gossip',
      'ddata-write-request',
      'ddata-write-ack',
      'ddata-read-request',
      'ddata-read-response',
    ] as const) {
      unsubscribes.push(
        cluster._onWire(kind, (message, from) => {
          ref.tell({ kind: 'ddata-wire', peer: from, frame: message as unknown as DDataWireFrame });
        }),
      );
    }
    // The handle warns through the replicator's own source, so a listener
    // that throws on its replay and one that throws on a merge are reported
    // as the same component.
    const log = this.system.log.withSource(ref.path.toString());
    this._handle = new DistributedDataHandle(ref, view, cluster, log, unsubscribes);
    return this._handle;
  }

  /** Tear down the wire-handler subscriptions (test/shutdown only). */
  stop(): void {
    if (this._handle) {
      this._handle._stopWireHandlers();
    }
  }

  get(): DistributedDataHandle {
    if (!this._handle) {
      throw new Error('DistributedData.start(cluster) must be called first');
    }
    return this._handle;
  }

  isStarted(): boolean {
    return this._handle !== null;
  }
}

export const DistributedDataId: ExtensionId<DistributedData> = extensionId<DistributedData>(
  'actor-ts/crdt/distributed-data',
  (system) => new DistributedData(system),
);

/* ============================== handle ============================== */

/**
 * What an actor subscribed to a key with
 * {@link DistributedDataHandle.subscribe} is told when that key changes on
 * the local replica.
 *
 * A class, so a subscriber can match it by `P.instanceOf` as well as by its
 * `kind`, and named for the subsystem rather than plainly `changed`: it lands
 * in a protocol the subscriber also writes its own messages into, where a bare
 * `changed` is the first name one of those would take.
 *
 * `value` is the replica's own CRDT for `key` — the object `get(key)` returns,
 * immutable like every CRDT here.  While the notification waits in the
 * subscriber's mailbox, a later change to the key replaces its `value` rather
 * than queueing a second notification behind it, and the replacing stops the
 * moment the subscriber is handed it.  So the value a handler reads is the
 * latest one as of that hand-over, and a subscriber that falls behind is told
 * less often rather than told every value late.
 */
export class DistributedDataChanged<C extends Crdt<C>> {
  readonly kind = 'distributed-data-changed' as const;

  constructor(
    /** The key that changed. */
    readonly key: string,
    /** What the local replica holds for `key` — see the class doc for when it was read. */
    readonly value: C,
  ) {}
}

/** A callback subscriber, as the replicator calls it. */
type SubscriberCallback = (value: Crdt<any>) => void;

/**
 * One callback subscription, and the identity that tells it apart from a later
 * one of the same function.
 *
 * A subscription belongs to its function and key, so subscribing a function
 * again finds this registration rather than adding a second — but a function
 * that unsubscribed and subscribed again holds a *new* one.  The difference is
 * what the identity is for (#1468).  A fan-out already in flight captured the
 * registrations it owes a call, and the function alone cannot say whether the
 * one it finds now is the captured one or its successor: holding the bare
 * function, the fan-out handed a function that re-subscribed from inside a
 * notification the value it had just been replayed.  And an unsubscribe is
 * bound to the registration it was returned for, so one kept from a
 * subscription that already ended cannot end the next.
 */
type SubscriberCallbackRegistration = { readonly listener: SubscriberCallback };

/** An actor subscriber, as the replicator tells it. */
type SubscriberActor = ActorRef<DistributedDataChanged<any>>;

/**
 * The latest-value slot that paces what one actor is told about one key
 * (#1468).
 *
 * At most one notification per subscriber and key is ever posted and not yet
 * handed over.  A change finds the slot either empty — and posts a fresh
 * `DistributedDataChanged` — or holding the one still waiting in the
 * subscriber's mailbox, whose value it overwrites in place.  The slot empties
 * when the subscriber's cell hands that notification to the behavior: the
 * release `postSignalEnvelope` fires, which is the one moment after which the
 * next change has to become a fresh message rather than land in one the
 * subscriber is already holding.  So the rate the subscriber is told at is the
 * rate it takes them, and no timer is involved.
 *
 * One per subscriber path and key, so subscribing again finds it rather than
 * adding a second — and it outlives the subscription that holds it while a
 * notification is still queued.  That is what keeps the bound across an
 * unsubscribe: a subscription taken out before the actor is handed that
 * notification takes it over, and its replay overwrites the value in place.
 * A slot that went with its subscription let every unsubscribe and subscribe
 * while the actor was behind leave one more notification no bound could shed.
 */
type SubscriberSlot = {
  readonly subscriber: SubscriberActor;
  /**
   * The subscriber's cell when it is an actor on this node, which is what the
   * slot posts through.  `null` for any other in-process ref — a `TestProbe`
   * extends `ActorRef` directly and has no mailbox to pace anything — and such
   * a subscriber is told every change directly instead.
   */
  readonly cell: ActorCell<DistributedDataChanged<any>> | null;
  /** The notification posted and not yet handed over, or `null`. */
  queued: DistributedDataChanged<any> | null;
  /**
   * The subscription that holds the slot, or `null` once it ended with a
   * notification still queued.  No change reaches the slot then; it stays,
   * and the replicator's watch with it, only until that notification is
   * handed over or a new subscription takes it over.
   */
  registration: SubscriberActorRegistration | null;
};

/**
 * One actor subscription, and the identity that tells it apart from a later
 * one of the same actor and key — what {@link SubscriberCallbackRegistration}
 * is for a function.  The slot cannot be that identity, because a later
 * subscription may take over the slot an ended one left: the function the
 * ended one returned has to go on ending nothing.
 */
type SubscriberActorRegistration = { readonly slot: SubscriberSlot };

/**
 * Every key one actor holds a slot for — what a single `Terminated` cleans up,
 * and what says when the watch can go: once its last subscription has ended
 * and it has been handed every notification those left queued.
 */
type SubscriberEntry = {
  readonly subscriber: SubscriberActor;
  readonly keys: Set<string>;
  /** Whether the replicator watches it: an actor on this node, as opposed to a directly-told ref. */
  readonly watched: boolean;
};

/**
 * Which subscription one `subscribe(key, ref)` call ended up holding.
 *
 * Filled in on the replicator's turn, when the call is handled, and read there
 * again by the unsubscribe the call returned — the handle never looks inside.
 * It is how an actor subscription answers what a callback registration
 * answers: a repeated `subscribe` is bound to the registration the first one
 * made, so either returned function ends it, and one kept from a subscription
 * that has since ended names a registration no slot holds any more, so it ends
 * nothing — not even the subscription that took that slot over.
 */
type SubscriptionTicket = { registration: SubscriberActorRegistration | null };

/** Shared between actor + handle so reads stay synchronous. */
type SharedView = {
  state: Map<string, Crdt<any>>;
  /**
   * Per key, the pruning markers that travel with its value (#955) — absent
   * for a key that carries none.  Here rather than on the actor for the reason
   * `state` is: a replicator restart must not forget that a slot was folded,
   * or the next stale gossip would bring it back.
   */
  pruning: Map<string, PruningMarkers>;
  /** Per key, each subscribed function and the registration it currently holds. */
  listeners: Map<string, Map<SubscriberCallback, SubscriberCallbackRegistration>>;
  /**
   * Per key, per subscriber path, the actor subscriptions.  Held here with the
   * listeners rather than on the actor: a failure restarts the replicator, the
   * restart builds a new instance, and only the view outlives it — the
   * watches the cell holds survive too, so the two stay in step.
   */
  subscriberSlots: Map<string, Map<string, SubscriberSlot>>;
  /** Per subscriber path, every key it holds a slot for. */
  subscribers: Map<string, SubscriberEntry>;
  /**
   * The replica's durable writer, or `null` without a `durableStore`.  Held
   * here for the reason the actor subscriptions are: a restart builds a new
   * replicator, and only the view outlives it.
   *
   * On the actor, the restart built a second writer of the one record.  The
   * new one loaded the record — and its revision — while the old one's save
   * was still out; that save then landed past the revision the new writer
   * held, so every save the new writer made failed the optimistic-concurrency
   * check, the record froze, and the next start lost every write made since
   * the restart.  One writer tracks one revision, and a save still out across
   * a restart is the one a change made meanwhile waits behind.
   */
  durable: DurableWriter | null;
};

/**
 * One replica's durable record and the coalescing of its saves — see
 * {@link SharedView.durable} for why it outlives the replicator.
 */
type DurableWriter = {
  readonly store: DurableDistributedDataStore;
  /**
   * Set while a save is in flight.  A change meanwhile sets {@link dirty}
   * instead of starting a second save, and the one in flight starts the
   * catch-up when it settles.
   */
  saveInFlight: boolean;
  dirty: boolean;
};

/**
 * Overwrite the value of a notification still waiting in a subscriber's
 * mailbox — see {@link SubscriberSlot}.  The one place a
 * `DistributedDataChanged` is written after construction; `readonly` is the
 * subscriber's view of it, and the replicator stops writing before the
 * subscriber is handed it.
 */
function replaceQueuedValue(notification: DistributedDataChanged<any>, value: Crdt<any>): void {
  (notification as { value: Crdt<any> }).value = value;
}

/**
 * Hand one subscriber a value, containing whatever it throws.
 *
 * Both deliveries come through here — the replay `subscribe` makes on the
 * caller's stack and the fan-out `applyMerged` makes on the replicator's turn
 * — so a broken listener is reported the same way whichever of the two it
 * broke in.  The replay used to swallow its throw without a word while the
 * fan-out warned, which made a listener's first call the one failure nobody
 * heard about (#1468).
 *
 * Contained rather than rethrown in both places: the fan-out owes the
 * remaining listeners their call and must not fail the replicator, and a
 * `subscribe` that threw would leave its caller without the unsubscribe
 * function for a listener that is registered all the same.
 */
function deliverToSubscriber(log: Logger, key: string, listener: SubscriberCallback, value: Crdt<any>): void {
  try {
    listener(value);
  } catch (e) {
    log.warn(`DistributedData: subscriber for "${key}" threw`, e);
  }
}

type UpdateMessage = {
  readonly kind: 'ddata-update';
  readonly key: string;
  readonly factory: CrdtFactory<Crdt<any>>;
  readonly mutator: (c: Crdt<any>) => Crdt<any>;
  /**
   * Optional quorum options.  When present, the update runs as a
   * quorum write — the actor broadcasts the merged value to peers,
   * collects acks, and only then resolves the user's promise.  When
   * absent, behaves like the legacy sync path (apply locally + let
   * gossip carry the value eventually).
   */
  readonly quorum?: {
    readonly pendingId: string;
    readonly consistency: WriteConsistency;
    /** The caller's deadline; absent means the replicator's `quorumTimeout`. */
    readonly timeoutMs?: number;
    readonly resolve: () => void;
    readonly reject: (err: Error) => void;
  };
};
type DeleteMessage = { readonly kind: 'ddata-delete'; readonly key: string };
/** Out-of-mailbox: a quorum-read user call.  See {@link DistributedDataHandle.getAsync}. */
type ReadMessage = {
  readonly kind: 'ddata-read';
  readonly key: string;
  readonly pendingId: string;
  readonly consistency: ReadConsistency;
  /** The caller's deadline; absent means the replicator's `quorumTimeout`. */
  readonly timeoutMs?: number;
  readonly resolve: (value: Crdt<any> | undefined) => void;
  readonly reject: (err: Error) => void;
};
/** Every frame DistributedData registers a wire handler for. */
type DDataWireFrame =
  | DDataGossipMessage
  | DDataWriteRequestMessage
  | DDataWriteAcknowledgmentMessage
  | DDataReadRequestMessage
  | DDataReadResponseMessage;

/**
 * A wire frame together with the peer whose connection it arrived on.
 *
 * The wrapper exists because the authenticated identity has to survive the
 * trip through the actor's mailbox.  `Cluster._onWire` hands the handler
 * that peer, but the handler forwards with `ref.tell(...)` — so registering
 * a one-parameter arrow, as this extension did, drops the only trustworthy
 * thing about the frame and leaves the actor with the sender's self-declared
 * `from` (#719, #723).
 */
type WireFrameMessage = {
  readonly kind: 'ddata-wire';
  /** Connection-authenticated sender.  Not `frame.from`, which the sender writes. */
  readonly peer: NodeAddress;
  readonly frame: DDataWireFrame;
};

/**
 * `subscribe(key, ref)`, carried to the replicator rather than applied on the
 * caller's stack: the subscription is the replicator's to watch, and a watch
 * is taken from the watcher's own turn.  It also puts the replay in mailbox
 * order — after every update told before the call, ahead of every one after.
 */
type DistributedDataSubscribeMessage = {
  readonly kind: 'distributed-data-subscribe';
  readonly key: string;
  readonly subscriber: SubscriberActor;
  readonly ticket: SubscriptionTicket;
};

/** What a function `subscribe(key, ref)` returned sends when it is called. */
type DistributedDataUnsubscribeMessage = {
  readonly kind: 'distributed-data-unsubscribe';
  readonly key: string;
  readonly ticket: SubscriptionTicket;
};

/**
 * The notification an ended subscription left queued has been handed over,
 * so the slot kept for it can go.  Told by the release, which runs on the
 * subscriber's turn: the slot, the subscriber's entry and the watch are the
 * replicator's, and are let go of on its own.
 */
type DistributedDataHandedOverMessage = {
  readonly kind: 'distributed-data-handed-over';
  readonly key: string;
  readonly slot: SubscriberSlot;
};

/**
 * Everything the replicator handles in `onReceive`.  A watched subscriber's
 * `Terminated` goes to `onTerminated` instead (#662).
 */
type ActorMessage =
  | UpdateMessage
  | DeleteMessage
  | ReadMessage
  | WireFrameMessage
  | DistributedDataSubscribeMessage
  | DistributedDataUnsubscribeMessage
  | DistributedDataHandedOverMessage;

/**
 * Public handle returned from `extension.start(cluster)`.  Holds a
 * ref to the internal actor + a synchronously-readable view of the
 * replicated state.
 */
export class DistributedDataHandle {
  constructor(
    private readonly ref: ActorRef<ActorMessage>,
    private readonly view: SharedView,
    private readonly cluster: Cluster,
    /** What {@link subscribe}'s replay warns through when a listener throws. */
    private readonly log: Logger,
    private wireUnsubscribes: ReadonlyArray<() => void> = [],
  ) {}

  /** @internal — called by the extension's `stop()`. */
  _stopWireHandlers(): void {
    for (const unsubscribe of this.wireUnsubscribes) unsubscribe();
    this.wireUnsubscribes = [];
  }

  /** Synchronously read the local replica's view of `key`. */
  get<C extends Crdt<C>>(key: string): C | undefined {
    return this.view.state.get(key) as C | undefined;
  }

  /**
   * Mutate `key` via `mutator`.  If the key doesn't exist yet, `factory()`
   * is called to seed a fresh CRDT.  The mutation runs on the actor
   * thread so concurrent local callers serialize cleanly.
   */
  update<C extends Crdt<C>>(key: string, factory: CrdtFactory<C>, mutator: (current: C) => C): void {
    this.ref.tell({
      kind: 'ddata-update',
      key,
      factory: factory as unknown as CrdtFactory<Crdt<any>>,
      mutator: mutator as unknown as (c: Crdt<any>) => Crdt<any>,
    });
  }

  /**
   * Quorum-write variant of {@link update}.  Returns a promise that
   * resolves only after the requested number of replicas have
   * acknowledged the merge.  Self always counts as the first ack, so
   * single-node clusters and `consistency: 'local'` resolve as soon as
   * the local apply is done.
   *
   * Rejects with a timeout error if not enough acks arrive within
   * `timeoutMs`.  A call that names none waits the replicator's
   * `quorumTimeout` — `actor-ts.distributed-data.quorum-timeout`, 5 s unless
   * configured — which the replicator resolves, so a value set at `start`
   * or in HOCON reaches every call.  A timeout does NOT roll the local write
   * back — the value is already applied locally and will continue to
   * gossip; the rejection only signals "I'm not sure enough replicas saw it".
   *
   * Two settings bound the wait: the deadline, whichever of the two it is,
   * is clamped to `maxQuorumTimeout`, and the call rejects immediately —
   * again without undoing the local write — when `maxPendingQuorumRequests`
   * unsettled quorum requests are already in flight.
   *
   *   await dd.updateAsync<GCounter>('hits', GCounter.empty,
   *     (c) => c.increment(dd.selfReplicaId(), 1),
   *     { consistency: 'majority' });
   */
  updateAsync<C extends Crdt<C>>(
    key: string,
    factory: CrdtFactory<C>,
    mutator: (current: C) => C,
    options: { readonly consistency: WriteConsistency; readonly timeoutMs?: number } = {
      consistency: 'local',
    },
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const pendingId = nextPendingId();
      this.ref.tell({
        kind: 'ddata-update',
        key,
        factory: factory as unknown as CrdtFactory<Crdt<any>>,
        mutator: mutator as unknown as (c: Crdt<any>) => Crdt<any>,
        quorum: {
          pendingId,
          consistency: options.consistency,
          timeoutMs: options.timeoutMs,
          resolve,
          reject,
        },
      });
    });
  }

  /**
   * Quorum-read variant of {@link get}.  Sends a read request to peers
   * matching the consistency target, merges all incoming responses
   * (plus the local replica), and resolves with the merged value.
   * `undefined` if no replica knows the key.
   *
   * Self always counts as the first response — `'local'` returns
   * immediately with whatever's in the local view.  The default deadline
   * (`quorumTimeout`), `maxQuorumTimeout` clamping and the
   * `maxPendingQuorumRequests` rejection are all the same as
   * {@link updateAsync}; unlike a write, a read that *does* get tracked
   * resolves best-effort on timeout with whatever merged so far — unless
   * `maxQuorumTimeout` cut its deadline short, which rejects instead, so a
   * clamped read never passes for a completed one (#1079).
   *
   *   const cart = await dd.getAsync<ORSet<string>>('cart-42',
   *     { consistency: 'majority' });
   */
  getAsync<C extends Crdt<C>>(
    key: string,
    options: { readonly consistency: ReadConsistency; readonly timeoutMs?: number } = {
      consistency: 'local',
    },
  ): Promise<C | undefined> {
    return new Promise<C | undefined>((resolve, reject) => {
      const pendingId = nextPendingId();
      this.ref.tell({
        kind: 'ddata-read',
        key,
        pendingId,
        consistency: options.consistency,
        timeoutMs: options.timeoutMs,
        resolve: resolve as (v: Crdt<any> | undefined) => void,
        reject,
      });
    });
  }

  /**
   * Best-effort delete.  Forgets `key` on this replica only — peers
   * may re-introduce it via gossip.  See class header for the
   * tombstone story.
   */
  delete(key: string): void {
    this.ref.tell({ kind: 'ddata-delete', key });
  }

  /**
   * Subscribe a function to changes of `key`; returns the function that
   * unsubscribes.  For anything that does work or touches actor state,
   * subscribe an actor instead — the `ActorRef` signature below.
   *
   * Both kinds of subscriber are told about the same changes: every merge that
   * changes the local value of `key`, whatever produced it — a local `update`,
   * a gossip round, a quorum write or read, a durable reload, an
   * element-identity repair.  A merge that leaves the value as it was
   * (compared through the CRDT's own `toJSON`) tells nobody, and neither does
   * a `delete` (#690).
   *
   * `listener` runs synchronously on the replicator's own turn, inside the
   * merge, once per changed key per merge — the form for a cheap synchronous
   * read.  Its time is the replicator's time: while it runs, no merge, gossip
   * round or quorum reply is processed, for any key.  Twenty calls of a 10 ms
   * listener held a local read queued behind them back by 203 ms.
   *
   * What the replicator waits for is what the listener does before it
   * returns.  So a debounce helps: a listener that only re-arms a trailing
   * timer still runs once per change, but the work runs once, after the
   * burst, and the same read waited under 5 ms — though that work runs on a
   * timer, outside any actor, and must not touch actor state.  Telling an
   * actor each change does not help: the actor is told once per change, and
   * its turns run between the replicator's on the one thread, so the read
   * still waited as long.  For work that should run once per burst rather
   * than once per change, subscribe the actor itself — the overload below.
   *
   * A key that already holds a value is replayed to the new listener at once,
   * on the caller's stack, before `subscribe` returns.  A merge reaches the
   * subscriptions that existed when it landed and still do when their turn
   * comes, so one taken out from inside a notification for the same key
   * receives that value through its replay alone — even by a function that
   * gave up an earlier subscription in the same notification.  A listener that
   * throws, on the replay or on a merge, is warned about
   * (`DistributedData: subscriber for "<key>" threw`, with the error) and
   * stays subscribed; the throw reaches neither the caller nor the replicator.
   *
   * A subscription belongs to its subscriber — the function, or the actor's
   * path — and its key, and both kinds answer the same way.  Subscribing again
   * adds no second subscription: a function is still called once per merge.
   * The current value is replayed again, which is what asking twice asks for.
   * Any function `subscribe` returned for that subscription ends it, and one
   * returned for a subscription that has already ended does nothing, so it
   * cannot end a later one.
   */
  subscribe<C extends Crdt<C>>(key: string, listener: (value: C) => void): () => void;
  /**
   * Subscribe an actor to changes of `key`; returns the function that
   * unsubscribes.  The actor is told a {@link DistributedDataChanged} and
   * handles it on its own turn, outside the merge — the form for anything
   * that does work or touches actor state.  What counts as a change is the
   * function form's: every merge that changes the local value.
   *
   * Its turns still share the one thread with the replicator's, so its work
   * is not free.  What bounds it is the coalescing below: under a burst the
   * actor works once per notification it is handed rather than once per
   * change.  The twenty changes that held a read 203 ms behind a 10 ms
   * listener held it 21 ms behind an actor doing the same work, which was
   * handed two of the twenty values.
   *
   * What the actor is told is coalesced into a latest-value slot per subscriber
   * and key.  At most one notification waits in its mailbox; a change while it
   * waits replaces the value it carries instead of queueing a second, and the
   * next one is posted only after the actor has been handed the last.  So the
   * actor handles the latest value as of its own dispatch, and how often it is
   * told is bounded by how fast it takes them — its own mailbox is the pacing,
   * and there is no timer and nothing to configure.  The notification takes
   * the door no bound may shed (`ActorCell.postSignalEnvelope`): evicted, it
   * would leave the slot waiting for a hand-over that never comes, and the
   * actor would never be told about the key again.
   *
   * A key that already holds a value is replayed through the same slot —
   * asynchronously, in mailbox order: the replicator handles the subscription
   * after everything told to it before, so nothing arrives before `subscribe`
   * returns, unlike the function form's replay.  Subscribing again adds no
   * second subscription, replays the current value again, and either returned
   * function ends the one subscription, exactly as for a function.  Ending it
   * leaves a notification already queued where it is, carrying the value it
   * had — unless the actor subscribes to the key again before it is handed
   * that notification: the new subscription takes it over, and its replay
   * overwrites the value in place rather than queueing a second, so the bound
   * of one per key holds however often the actor unsubscribes and subscribes.
   *
   * The actor has to live on this node.  A `RemoteActorRef` is refused here
   * with a `TypeError`: a notification carries this replica's live CRDT, and
   * every node holds a replica of its own, so subscribe on the subscriber's
   * node.  The replicator watches every actor it notifies, so one that stops
   * takes its subscriptions with it, and a replicator restart keeps them; the
   * watch ends with the last subscription the actor gives up, once it has been
   * handed any notification that subscription left queued.  Any other
   * in-process ref — a `TestProbe` extends `ActorRef` directly and has no
   * mailbox to pace — is told every change directly and is not watched.
   *
   *   class Dashboard extends Actor<DistributedDataChanged<GCounter>> {
   *     override preStart(): void {
   *       this.system.extension(DistributedDataId).get()
   *         .subscribe<GCounter>('hits', this.self);
   *     }
   *     override onReceive(changed: DistributedDataChanged<GCounter>): void {
   *       this.log.info(`hits is now ${changed.value.value()}`);
   *     }
   *   }
   */
  subscribe<C extends Crdt<C>>(key: string, subscriber: ActorRef<DistributedDataChanged<C>>): () => void;
  subscribe<C extends Crdt<C>>(key: string, subscriber: ((value: C) => void) | ActorRef<DistributedDataChanged<C>>): () => void {
    // On `typeof` rather than on the declared type, because JavaScript can
    // pass either: a ref used to be filed as a listener, and the replicator
    // then contained the `TypeError` of calling it on every merge, so the
    // actor was never told anything.
    if (typeof subscriber === 'function') {
      return this.subscribeFunction(key, subscriber as unknown as SubscriberCallback);
    }
    return this.subscribeActor(key, subscriber);
  }

  /** The function form of {@link subscribe}. */
  private subscribeFunction(key: string, callback: SubscriberCallback): () => void {
    let registrations = this.view.listeners.get(key);
    if (!registrations) {
      registrations = new Map();
      this.view.listeners.set(key, registrations);
    }
    let registration = registrations.get(callback);
    if (registration === undefined) {
      registration = { listener: callback };
      registrations.set(callback, registration);
    }
    // Replay current value so a late subscriber catches up immediately.
    const current = this.view.state.get(key);
    if (current) deliverToSubscriber(this.log, key, callback, current);
    const held = registration;
    return () => {
      const live = this.view.listeners.get(key);
      if (live === undefined || live.get(callback) !== held) return;
      live.delete(callback);
      if (live.size === 0) this.view.listeners.delete(key);
    };
  }

  /**
   * The actor form of {@link subscribe}: refuse what cannot be notified here,
   * and hand the rest to the replicator, whose turn the subscription is made
   * on — see {@link DistributedDataSubscribeMessage}.
   */
  private subscribeActor(key: string, subscriber: SubscriberActor): () => void {
    if (subscriber instanceof RemoteActorRef) {
      throw new TypeError(
        `DistributedData: ${subscriber.path.toString()} lives on another node and cannot subscribe to `
          + `"${key}" here — subscribe on the subscriber's own node.  A notification carries this `
          + `replica's live CRDT, and every node holds a replica of its own.`,
      );
    }
    if (!(subscriber instanceof ActorRef)) {
      throw new TypeError(
        `DistributedData: a subscriber to "${key}" is a function or an ActorRef, `
          + `not ${subscriber === null ? 'null' : typeof subscriber}`,
      );
    }
    const ticket: SubscriptionTicket = { registration: null };
    this.ref.tell({ kind: 'distributed-data-subscribe', key, subscriber, ticket });
    return () => {
      this.ref.tell({ kind: 'distributed-data-unsubscribe', key, ticket });
    };
  }

  /** Snapshot of every key currently known on the local replica. */
  keys(): string[] {
    return Array.from(this.view.state.keys());
  }

  /**
   * The replica id this process writes under: `system@host:port#<incarnation>`
   * — see {@link replicaIdOf}.  Pass it to every CRDT operation that takes a
   * replica.
   *
   * It is per *process*, not per address: a node restarted at the same
   * address gets a new one, so what it writes before its first gossip adds to
   * what the previous run wrote instead of being merged away by it (#955).
   * The previous run's id is pruned once that run has left the cluster.  An
   * id of any other shape — `cluster.selfAddress.toString()` written by hand,
   * or an application's own string — still works, but loses writes across a
   * restart the way every id did before, and is never pruned.
   */
  selfReplicaId(): ReplicaId {
    return replicaIdOf(this.cluster.selfAddress);
  }
}

/* ============================== internal actor ======================== */

/**
 * Pending quorum-write — produced by `updateAsync` and tracked until
 * either enough peer acks arrive or the timeout fires.  `acks` is a
 * set of `address.toString()` so duplicates from a flaky peer count
 * once; self always counts as the first ack.
 */
type PendingWrite = {
  readonly kind: 'write';
  readonly key: string;
  readonly required: number;
  /**
   * Peers this request actually went to.  A reply used to be matched on its
   * correlation id alone, so any member could answer a quorum it was never
   * part of (#768).
   */
  readonly targets: ReadonlySet<string>;
  readonly acks: Set<string>;
  readonly timer: Cancellable;
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
};

/**
 * Pending quorum-read — produced by `getAsync`.  Collects local +
 * peer values and merges them when either the quorum count is met or
 * the timeout fires.  `merged` accumulates as responses arrive so the
 * timeout path can still resolve with a partial answer (best-effort)
 * — we treat reads as "best-available" rather than strict.
 */
type PendingRead = {
  /** Peers this request actually went to — see {@link PendingWrite.targets}. */
  readonly targets: ReadonlySet<string>;
  readonly kind: 'read';
  readonly key: string;
  readonly required: number;
  readonly responses: Set<string>;
  readonly timer: Cancellable;
  merged: Crdt<any> | undefined;
  /** The pruning markers merged so far, so `merged` is cleaned like any other merge. */
  markers: PruningMarkers;
  readonly resolve: (value: Crdt<any> | undefined) => void;
  readonly reject: (err: Error) => void;
};

/** Which of the two quorum flavours a metric series belongs to. */
type QuorumOperation = 'write' | 'read';

/** Why a local key could not travel in the frame being packed. */
type GossipSkipReason = 'oversize' | 'unserialisable';

/**
 * One entry's wire form together with what it costs the frame — paired so the
 * packer never serialises the same CRDT twice, once to measure and once to
 * send.
 */
type MeasuredGossipEntry = {
  readonly json: CrdtJson;
  /** The key's pruning markers, when it carries any — they travel in the same frame. */
  readonly markers: PruningMarkersJson | undefined;
  /** What the entry and its markers add to the frame, together. */
  readonly bytes: number;
};

/** One gossip frame's worth of keys, and the markers of those that carry any. */
type PackedGossip = {
  readonly entries: Record<string, CrdtJson>;
  readonly pruning: Record<string, PruningMarkersJson> | undefined;
};

/**
 * What one tick had to leave behind, accumulated for the rate-limited warning.
 *
 * Mutable and tick-local: the warning wants totals and the single worst
 * offender, not a line per key, so the packing loop folds into this and the
 * reporter reads it once.
 */
type GossipSkipTally = {
  oversize: number;
  unserialisable: number;
  largest: { readonly key: string; readonly bytes: number } | null;
};

/**
 * What one tick found *above* the reporting threshold but still small enough
 * to travel — the same shape as {@link GossipSkipTally}, kept separate because
 * the two say opposite things.
 *
 * A skip is a key that did not converge; an entry here converged perfectly and
 * merely cost a large share of the tick doing so.  Folding them into one tally
 * would put both under one rate limiter, and the first warning an operator
 * silences by raising `max-gossip-bytes` would take the second — the one that
 * explains why everything else is sweeping slowly — with it.
 */
type LargeGossipEntryTally = {
  count: number;
  largest: { readonly key: string; readonly bytes: number } | null;
};

/**
 * Shared encoder for the gossip byte accounting.  One instance rather than one
 * per measurement: the packer measures every key on every tick, and a fresh
 * `TextEncoder` per entry would allocate more than the strings it is sizing.
 */
const utf8 = new TextEncoder();

class DistributedDataActor extends Actor<ActorMessage> {
  private readonly view: SharedView;
  private readonly gossipIntervalMs: number;
  /**
   * The deadline of a quorum call that names no `timeoutMs`.  Resolved here
   * rather than in the handle, which reads no configuration: this is the one
   * place every layer — explicit options, `actor-ts.distributed-data`, the
   * built-in default — has already been merged, and the one place the
   * ceiling below is applied, so a configured default is clamped like a
   * caller's own.
   */
  private readonly quorumTimeoutMs: number;
  /** `0` disables the cap.  See the options field for the mailbox argument. */
  private readonly maxPendingQuorumRequests: number;
  /** `0` disables the ceiling. */
  private readonly maxQuorumTimeoutMs: number;
  private gossipTimer: Cancellable | null = null;
  private unsubscribeCluster: (() => void) | null = null;
  /** Outstanding quorum-write requests, keyed by pendingId. */
  private readonly pendingWrites = new Map<string, PendingWrite>();
  /** Outstanding quorum-read requests, keyed by pendingId. */
  private readonly pendingReads = new Map<string, PendingRead>();
  /**
   * Peer-supplied values this replica refused to decode.  Kept as a plain
   * field *in addition to* `distributed_data_dropped_values_total` because it
   * is what the warn line carries: a running total in the log lets an
   * operator tell one garbled frame from a peer producing them steadily,
   * without a metrics backend being wired up at all.
   */
  private droppedFrames = 0;
  /**
   * Values this replica did not merge because they were of another CRDT kind
   * than the value they would have joined.  A running total for the warn
   * line, for the reason {@link droppedFrames} is one.
   */
  private droppedKindConflicts = 0;
  /**
   * Per key, when its last kind-conflict warning went out.
   *
   * Per key because the condition is: two replicas that disagree on a key's
   * kind disagree on every gossip round for as long as both hold it, so one
   * such key would otherwise write a line per round forever, and a single
   * quiet period for all keys would hide every key but the first.  An entry
   * exists only for a key this replica holds or asked a quorum read for, and
   * {@link onDelete} drops it with the value.
   */
  private readonly lastKindConflictWarnAtMs = new Map<string, number>();
  /**
   * Per-key element identity, learned from the `factory` that `update`
   * already carries — `null` once a key is known to be on the default.
   *
   * This is what makes the documented `identity` option work for a value
   * DistributedData materialised rather than the application constructing it
   * (#766).  Deriving it beats a `register(key, factory)` on the handle for a
   * reason that is not about taste: `DistributedDataHandle` is re-exported by
   * no entry point (#1307), so a method added there would land on a type
   * consumers cannot name — while `update`'s factory is already in every
   * caller's hands and already says exactly this.
   *
   * Growth is one small entry per *live* key, the same shape the view has:
   * {@link onDelete} drops the entry with the value, and the next `update`
   * for a resurrected key relearns it and re-keys whatever gossip brought
   * back in the meantime.
   */
  private readonly identities = new Map<string, CrdtIdentityFunction | null>();
  /** `0` removes the budget.  Still clamped to the transport's frame cap. */
  private readonly maxGossipBytes: number;
  /**
   * Where the next gossip tick resumes in the key list — an index, not a key.
   *
   * A store too large for one frame is swept in slices, and the cursor is what
   * makes the sweep cover the whole key set: it advances by exactly as many
   * positions as the tick consumed and wraps at the end.  Keys are visited in
   * `Map` insertion order, so a concurrent insert or delete shifts the window
   * by one slot and a key can be missed on one sweep; it is picked up on the
   * next, because the cursor always advances and always wraps.  That is enough
   * for a state-based CRDT, where a missed round costs latency and a repeated
   * one costs nothing (merge is idempotent).
   */
  private gossipCursor = 0;
  /**
   * Keys skipped because their own encoding exceeds the gossip budget, and
   * when that was last said out loud.
   *
   * Both fields exist for the log line rather than for the logic: the
   * condition recurs on every tick for as long as the key does, so the
   * warning is rate-limited to {@link GOSSIP_SKIP_WARN_INTERVAL_MS} and
   * carries the running total, which is what tells one fat key from a
   * workload steadily producing them.  The per-occurrence series lives in
   * `distributed_data_gossip_skipped_keys_total`.
   */
  private gossipSkips = 0;
  private lastGossipSkipWarnAtMs = 0;
  /** `0` never warns.  Purely a report — the key is packed either way. */
  private readonly logDataSizeExceeding: number;
  /** Running total and quiet period for the large-entry warning, as above. */
  private largeGossipEntries = 0;
  private lastLargeEntryWarnAtMs = 0;
  /**
   * Key patterns the durable record is narrowed to — empty means every key.
   *
   * Held even when {@link SharedView.durable} is `null`, so `preStart` can say that a
   * whitelist was configured for a persistence layer that is not running.
   */
  private readonly durableKeys: readonly string[];
  /** See {@link DistributedDataOptionsType.pruningInterval}. */
  private readonly pruningIntervalMs: number;
  private readonly maxPruningDisseminationMs: number;
  private readonly pruningMarkerTimeToLiveMs: number;
  private pruningTimer: Cancellable | null = null;
  /**
   * Departed replica ids the leader has found in a value, and since when —
   * the clock {@link maxPruningDisseminationMs} is measured on.  Local to the
   * leader and lost on a restart or a leadership change, which only restarts
   * the wait: nothing about correctness rests on it.
   */
  private readonly departedSince = new Map<ReplicaId, number>();

  constructor(
    public readonly options: {
      cluster: Cluster;
      options: DistributedDataOptionsType;
      view: SharedView;
    },
  ) {
    super();
    this.view = options.view;
    this.gossipIntervalMs = options.options.gossipInterval ?? DEFAULT_GOSSIP_INTERVAL_MS;
    this.quorumTimeoutMs = options.options.quorumTimeout ?? DEFAULT_ASK_TIMEOUT_MS;
    this.maxPendingQuorumRequests = options.options.maxPendingQuorumRequests ?? DEFAULT_MAX_PENDING_QUORUM_REQUESTS;
    this.maxQuorumTimeoutMs = options.options.maxQuorumTimeout ?? DEFAULT_MAX_QUORUM_TIMEOUT_MS;
    this.maxGossipBytes = options.options.maxGossipBytes ?? DEFAULT_MAX_GOSSIP_BYTES;
    this.logDataSizeExceeding = options.options.logDataSizeExceeding ?? DEFAULT_LOG_DATA_SIZE_EXCEEDING_BYTES;
    this.durableKeys = options.options.durableKeys ?? [];
    this.pruningIntervalMs = options.options.pruningInterval ?? DEFAULT_PRUNING_INTERVAL_MS;
    this.maxPruningDisseminationMs = options.options.maxPruningDissemination ?? DEFAULT_MAX_PRUNING_DISSEMINATION_MS;
    this.pruningMarkerTimeToLiveMs = options.options.pruningMarkerTimeToLive ?? DEFAULT_PRUNING_MARKER_TIME_TO_LIVE_MS;
  }

  /** This process's replica id — see {@link DistributedDataHandle.selfReplicaId}. */
  private get selfReplicaId(): ReplicaId {
    return replicaIdOf(this.cluster.selfAddress);
  }

  /**
   * The cluster `DistributedData.start` was bound to, which is what this
   * actor must gossip over — not whatever `system.cluster` happens to
   * resolve to.  The two are the same in every normal setup; overriding
   * keeps them the same in the ones where they aren't (a test wiring two
   * clusters through one system).  Reading the parameter property rather
   * than a copy of it means there is still exactly one owner.
   */
  protected override get cluster(): Cluster {
    return this.options.cluster;
  }

  override async preStart(): Promise<void> {
    // Wire handlers are registered in the extension's `start()` so they're
    // ready BEFORE the user can issue the first quorum write — registering
    // them here would race with `updateAsync` called immediately after
    // `extension.start()` returns.
    this.unsubscribeCluster = this.cluster.subscribe((evt) =>
      match(evt)
        .with(P.instanceOf(MemberUp), () => this.onMemberUp())
        .with(P.instanceOf(MemberRemoved), () => this.onMemberRemoved())
        .otherwise(() => this.onOtherClusterEvent()),
    );
    this.gossipTimer = this.system.scheduler.scheduleAtFixedRateFunction(this.gossipIntervalMs, this.gossipIntervalMs, () =>
      this.gossipTick(),
    );
    this.pruningTimer = this.system.scheduler.scheduleAtFixedRateFunction(this.pruningIntervalMs, this.pruningIntervalMs, () =>
      this.pruningTick(),
    );

    // A whitelist naming keys nothing will ever write is the one way this
    // option is silently wrong, and it is wrong in the direction that costs
    // data: an operator who wrote it believes those keys survive a restart.
    // `durableStore` has no HOCON spelling, so the two halves are configured
    // in different places and can only disagree here.
    const durable = this.view.durable;
    if (durable === null && this.durableKeys.length > 0) {
      this.log.warn(
        `DistributedData: actor-ts.distributed-data.durable-keys names `
          + `${this.durableKeys.length} key pattern(s) but no durableStore is configured, so `
          + `nothing is persisted at all. Pass one with DistributedDataOptions.withDurableStore(…).`,
      );
    }

    if (durable !== null) {
      // Load + populate the in-memory view BEFORE accepting any
      // user-issued updates.  Subscribers registered after preStart
      // will see the recovered values via the handle's replay
      // mechanism (subscribe() fires once with the current value).
      try {
        // The resolver is the right thing to hand the store and is inert here,
        // and both halves are worth stating.  `preStart` runs as its own
        // mailbox task and the mailbox is sequential, so no `ddata-update` has
        // been handled yet and `identities` is necessarily empty for every key
        // this loop asks about — the store's own doc says the same from its
        // side ("a door, not the repair").  What actually puts a reloaded key
        // right is `learnIdentity` on its first `update`; passing the registry
        // costs a closure and keeps the call site correct rather than merely
        // adequate, which is why it stays.  It is not, however, load-bearing
        // for the reload: removing it changes nothing observable.
        const loaded = await durable.store.load((key) => this.identityFor(key));
        for (const [key, crdt] of loaded) {
          // Merged into the view rather than set over it.  On a first start
          // the view is empty and the two are the same; on a restart the view
          // kept everything the previous instance merged, and the record trails
          // it by any save still in flight — setting it rolled the replica back
          // to an older value and told every subscriber so (found while #1468).
          // A record entry of another kind than the view's value is dropped
          // like any other value that cannot be merged, and the rest of the
          // record still loads.  The record carries no pruning markers, but the
          // view may — a restart keeps them — and a slot folded since the
          // record was written is dropped from it like from any stale copy.
          this.mergeReceived(key, crdt, NO_PRUNING_MARKERS, 'the durable record');
        }
      } catch (err) {
        this.log.warn(`DistributedData: durable load failed`, err);
      }
    }
  }

  private onMemberUp(): void {
    /* trigger an early gossip */
    this.gossipTick();
  }

  /**
   * Nothing to do on the event itself, and that is not the no-op it used to
   * be (#955): the removed member's replica id is pruned by
   * {@link pruningTick}, which finds departed ids in the values rather than in
   * the event stream.  That is what also covers the previous run of a node
   * whose durable record brings its slot back after a full cluster restart —
   * a run no `MemberRemoved` is ever published for — and it keeps the state
   * changes on the replicator's own timer rather than in a cluster callback.
   */
  private onMemberRemoved(): void {
    /* pruned by the pruning pass */
  }

  private onOtherClusterEvent(): void {
    /* ignored */
  }

  override postStop(): void {
    this.unsubscribeCluster?.();
    this.gossipTimer?.cancel();
    this.pruningTimer?.cancel();
    // Reject any still-pending quorum requests so callers don't hang.
    for (const pendingWrite of this.pendingWrites.values()) {
      pendingWrite.timer.cancel();
      pendingWrite.reject(new Error(`DistributedData stopped before quorum write on "${pendingWrite.key}" completed`));
    }
    this.pendingWrites.clear();
    for (const pendingRead of this.pendingReads.values()) {
      pendingRead.timer.cancel();
      pendingRead.reject(new Error(`DistributedData stopped before quorum read on "${pendingRead.key}" completed`));
    }
    this.pendingReads.clear();
    this.syncPendingQuorumGauge();
    // The actor subscriptions stay where they are, in the view.  A restart
    // runs this too — `preRestart` calls `postStop` — and the subscriptions
    // have to outlive it the way the cell's watches on their subscribers do.
  }

  /* ----------------------------- quorum caps ---------------------------- */

  /**
   * True when another pending quorum request would exceed the cap.
   *
   * Writes and reads share one budget rather than getting one each: what the
   * cap bounds is unsettled promises and armed timers, and the two flavours
   * cost the same.  Two half-sized budgets would only make the reachable
   * total harder to state.
   */
  private isPendingQuorumCapReached(): boolean {
    if (this.maxPendingQuorumRequests === 0) return false;
    return this.pendingQuorumCount() >= this.maxPendingQuorumRequests;
  }

  private pendingQuorumCount(): number {
    return this.pendingWrites.size + this.pendingReads.size;
  }

  /**
   * Clamp a quorum deadline — a caller's `timeoutMs`, or the configured
   * default standing in for it — to the configured ceiling.  Clamping rather
   * than rejecting, for the same reason `clampQuorum` clamps `{ from: K }`:
   * the request is well-formed and runnable, only its deadline is out of
   * range, and a shorter deadline costs the caller a rejection they already
   * handle instead of one they don't.
   */
  private cappedQuorumTimeout(requestedMs: number): number {
    if (this.maxQuorumTimeoutMs === 0) return requestedMs;
    return Math.min(requestedMs, this.maxQuorumTimeoutMs);
  }

  /**
   * The error a request over the cap is rejected with.  It names the knob:
   * the entire point of the cap is that the failure is legible, since the
   * alternative it replaces — a `ddata-update` envelope dropped by the
   * mailbox's `drop-head` policy, taking `resolve`/`reject` with it — leaves
   * the caller awaiting a promise that can never settle (#140).
   */
  private quorumOverflowError(operation: QuorumOperation, key: string): Error {
    return new Error(
      `DistributedData refused a quorum ${operation} on "${key}": `
        + `${this.pendingQuorumCount()} quorum requests are already pending `
        + `(max-pending-quorum-requests = ${this.maxPendingQuorumRequests})`,
    );
  }

  /* ------------------------------- metrics ------------------------------ */

  /**
   * Publish the current pending-quorum depth.  Read fresh from the extension
   * on every call rather than cached, because `MetricsExtension.enable()` may
   * land after this actor started and a cached registry would pin the noop —
   * the same reason `Cluster` resolves it per call site.
   *
   * Label sets across this file are deliberately tiny: `operation` has two
   * values and the gauge has none, so DistributedData contributes a fixed
   * handful of series and cannot push a family into the registry's
   * cardinality cap (#131).
   */
  private syncPendingQuorumGauge(): void {
    metricsOf(this.system)
      .gauge(
        'distributed_data_quorum_pending',
        {},
        { help: 'Quorum reads and writes currently awaiting peer replies on this replica.' },
      )
      .set(this.pendingQuorumCount());
  }

  private countQuorumTimeout(operation: QuorumOperation): void {
    metricsOf(this.system)
      .counter(
        'distributed_data_quorum_timeouts_total',
        { operation },
        { help: 'Quorum requests that hit their deadline before enough replicas replied.' },
      )
      .inc();
  }

  private countQuorumRejected(operation: QuorumOperation): void {
    metricsOf(this.system)
      .counter(
        'distributed_data_quorum_rejected_total',
        { operation },
        { help: 'Quorum requests refused because the pending-request cap was reached.' },
      )
      .inc();
  }

  private countDroppedFrame(): void {
    metricsOf(this.system)
      .counter(
        'distributed_data_dropped_values_total',
        {},
        {
          help:
            'CRDT values this replica dropped: peer-supplied ones it could not decode, '
            + 'and any of another CRDT kind than the value it holds for the key.',
        },
      )
      .inc();
  }

  override onReceive(message: ActorMessage): void {
    match(message)
      .with({ kind: 'ddata-update' }, (m) => this.onUpdate(m))
      .with({ kind: 'ddata-delete' }, (m) => this.onDelete(m))
      .with({ kind: 'ddata-read' }, (m) => this.onRead(m))
      .with({ kind: 'ddata-wire' }, (m) => this.onWireFrame(m))
      .with({ kind: 'distributed-data-subscribe' }, (m) => this.onDistributedDataSubscribe(m))
      .with({ kind: 'distributed-data-unsubscribe' }, (m) => this.onDistributedDataUnsubscribe(m))
      .with({ kind: 'distributed-data-handed-over' }, (m) => this.onDistributedDataHandedOver(m))
      .exhaustive();
  }

  /* --------------------------- actor subscribers -------------------------- */

  /**
   * Take a subscription out on this turn: find or make the slot, watch an
   * actor the first time it subscribes to anything, and replay the current
   * value through the slot.  A repeated subscription finds the slot and does
   * nothing but the replay.  So does one that finds the slot an ended
   * subscription left for a notification still queued: it takes the slot
   * over, and the replay overwrites that notification's value instead of
   * posting a second — see {@link SubscriberSlot}.
   */
  private onDistributedDataSubscribe(message: DistributedDataSubscribeMessage): void {
    const { key, subscriber, ticket } = message;
    const path = subscriber.path.toString();
    let slots = this.view.subscriberSlots.get(key);
    if (slots === undefined) {
      slots = new Map();
      this.view.subscriberSlots.set(key, slots);
    }
    let slot = slots.get(path);
    if (slot === undefined) {
      slot = {
        subscriber,
        cell: subscriber instanceof LocalActorRef ? subscriber.getCell() : null,
        queued: null,
        registration: null,
      };
      slots.set(path, slot);
      this.rememberSubscriber(path, slot, key);
    }
    slot.registration ??= { slot };
    ticket.registration = slot.registration;
    const current = this.view.state.get(key);
    if (current !== undefined) this.offerToSubscriber(key, slot, current);
  }

  /**
   * End the subscription this ticket was bound to, if it still holds its slot.
   *
   * A notification already queued is left alone: the subscriber is handed it
   * as it is.  The slot stays for it, out of every later change's reach, so
   * that a subscription taken out before the hand-over takes it over rather
   * than queueing a second — and so does the watch, so that a subscriber that
   * stops first is still cleaned up by its `Terminated`.  The release ends
   * both once the notification is handed over.
   */
  private onDistributedDataUnsubscribe(message: DistributedDataUnsubscribeMessage): void {
    const registration = message.ticket.registration;
    if (registration === null) return;
    const slot = registration.slot;
    if (slot.registration !== registration) return;
    const path = slot.subscriber.path.toString();
    const slots = this.view.subscriberSlots.get(message.key);
    if (slots === undefined || slots.get(path) !== slot) return;
    slot.registration = null;
    if (slot.queued !== null) return;
    this.dropSlot(message.key, path, slots);
  }

  /**
   * The notification an ended subscription left was handed over: drop the
   * slot kept for it, unless a subscription took it over meanwhile.
   */
  private onDistributedDataHandedOver(message: DistributedDataHandedOverMessage): void {
    const { key, slot } = message;
    if (slot.registration !== null || slot.queued !== null) return;
    const path = slot.subscriber.path.toString();
    const slots = this.view.subscriberSlots.get(key);
    if (slots === undefined || slots.get(path) !== slot) return;
    this.dropSlot(key, path, slots);
  }

  /** Let go of one subscriber's slot for `key`, and of the watch with its last. */
  private dropSlot(key: string, path: string, slots: Map<string, SubscriberSlot>): void {
    slots.delete(path);
    if (slots.size === 0) this.view.subscriberSlots.delete(key);
    this.forgetSubscription(path, key);
  }

  /**
   * A watched subscriber stopped, and every slot it held goes with it.  An
   * unsubscribe is the subscriber's to send and a stopped actor sends none, so
   * without this its slots would stay, each posting one notification into dead
   * letters and then waiting for ever on a hand-over that cannot come.  That
   * includes a slot kept for a notification an ended subscription left: the
   * dead cell lets go of its release unfired, and an actor spawned later on
   * the same path would otherwise take that slot over.
   *
   * No `unwatch`: the cell dropped the watch when it delivered this.
   */
  override onTerminated(message: Terminated): void {
    const path = message.actor.path.toString();
    const entry = this.view.subscribers.get(path);
    if (entry === undefined) return;
    this.view.subscribers.delete(path);
    for (const key of entry.keys) {
      const slots = this.view.subscriberSlots.get(key);
      if (slots === undefined) continue;
      slots.delete(path);
      if (slots.size === 0) this.view.subscriberSlots.delete(key);
    }
  }

  /**
   * Book `key` against the subscriber, and watch it on its first subscription
   * — one watch per actor however many keys it subscribes to, so the single
   * `Terminated` that follows cleans up all of them.  A ref with no cell here
   * is told directly and never watched.
   */
  private rememberSubscriber(path: string, slot: SubscriberSlot, key: string): void {
    let entry = this.view.subscribers.get(path);
    if (entry === undefined) {
      entry = { subscriber: slot.subscriber, keys: new Set(), watched: slot.cell !== null };
      this.view.subscribers.set(path, entry);
      if (entry.watched) this.context.watch(slot.subscriber);
    }
    entry.keys.add(key);
  }

  /** Strike `key` off the subscriber, and end the watch with its last slot. */
  private forgetSubscription(path: string, key: string): void {
    const entry = this.view.subscribers.get(path);
    if (entry === undefined) return;
    entry.keys.delete(key);
    if (entry.keys.size > 0) return;
    this.view.subscribers.delete(path);
    if (entry.watched) this.context.unwatch(entry.subscriber);
  }

  /**
   * Tell one actor subscriber that `key` now holds `value`, through its slot.
   *
   * An empty slot posts a fresh notification; a slot whose notification is
   * still queued gets that notification's value replaced, and nothing is
   * posted.  The post goes through the subscriber's signal door with a release
   * that empties the slot as the subscriber is handed the notification, so the
   * next change after that posts again — and a fresh object every time, since
   * a release is keyed by the message it was posted with.  The door is not a
   * convenience here: the notification has to survive the subscriber's bound,
   * because one evicted is never handed over, and its slot would wait for ever.
   *
   * A post the subscriber's mailbox refuses is warned about and leaves the
   * slot empty, so the next change tries again; the replicator does not fail
   * for a subscriber's queue.
   *
   * A release that finds the slot's subscription ended tells the replicator,
   * which drops the slot kept for it — see {@link onDistributedDataUnsubscribe}.
   * Only then: a live slot's release clears the mark and nothing else, because
   * it runs on the subscriber's turn and the slot maps are the replicator's.
   */
  private offerToSubscriber(key: string, slot: SubscriberSlot, value: Crdt<any>): void {
    if (slot.cell === null) {
      this.tellDirectly(key, slot.subscriber, value);
      return;
    }
    if (slot.queued !== null) {
      replaceQueuedValue(slot.queued, value);
      return;
    }
    const notification = new DistributedDataChanged(key, value);
    const replicator = this.self;
    // Marked before the post, not after it: a dispatcher may run the
    // subscriber's turn inside the post, and the release that fires there has
    // to find the mark it clears.
    slot.queued = notification;
    try {
      slot.cell.postSignalEnvelope({ message: notification, sender: null }, () => {
        if (slot.queued !== notification) return;
        slot.queued = null;
        if (slot.registration === null) replicator.tell({ kind: 'distributed-data-handed-over', key, slot });
      });
    } catch (e) {
      if (slot.queued === notification) slot.queued = null;
      this.log.warn(`DistributedData: ${slot.subscriber.path.toString()} refused a notification for "${key}"`, e);
    }
  }

  /**
   * A subscriber with no cell on this node, told every change as it happens —
   * there is no mailbox to pace a slot by, and no hand-over to release one.
   */
  private tellDirectly(key: string, subscriber: SubscriberActor, value: Crdt<any>): void {
    try {
      subscriber.tell(new DistributedDataChanged(key, value), null);
    } catch (e) {
      this.log.warn(`DistributedData: ${subscriber.path.toString()} refused a notification for "${key}"`, e);
    }
  }

  /**
   * Inbound frame from a peer.  Every handler below takes the connection's
   * peer as a separate argument and must use it in preference to the
   * frame's own `from` — that field is the one an attacker fully controls.
   */
  private onWireFrame(envelope: WireFrameMessage): void {
    const { peer, frame } = envelope;
    match(frame)
      .with({ kind: 'ddata-gossip' }, (m) => this.onGossip(m, peer))
      .with({ kind: 'ddata-write-request' }, (m) => this.onWriteRequest(m, peer))
      .with({ kind: 'ddata-write-ack' }, (m) => this.onWriteAcknowledgment(m, peer))
      .with({ kind: 'ddata-read-request' }, (m) => this.onReadRequest(m, peer))
      .with({ kind: 'ddata-read-response' }, (m) => this.onReadResponse(m, peer))
      .exhaustive();
  }

  private onUpdate(message: UpdateMessage): void {
    // Before the read, not after: learning the identity can replace the
    // stored value with a re-keyed copy of itself.
    this.learnIdentity(message.key, message.factory);
    const next = this.applyModifier(message);
    if (next === null) return;
    if (!message.quorum) return;

    // Quorum write: self-vote counts as the first ack.  If only self
    // is needed (single-node, or 'local'), resolve immediately;
    // otherwise broadcast a write-request to peers and arm a timer.
    const peers = this.cluster.upMembers().filter((m) => !m.address.equals(this.cluster.selfAddress));
    const totalN = 1 + peers.length;
    const required = clampQuorum(message.quorum.consistency, totalN);
    const acks = new Set<string>([this.cluster.selfAddress.toString()]);
    if (acks.size >= required) {
      message.quorum.resolve();
      return;
    }
    if (this.isPendingQuorumCapReached()) {
      message.quorum.reject(this.quorumOverflowError('write', message.key));
      this.countQuorumRejected('write');
      return;
    }
    const timeoutMs = this.cappedQuorumTimeout(message.quorum.timeoutMs ?? this.quorumTimeoutMs);
    const timer = this.system.scheduler.scheduleOnceFunction(timeoutMs, () => {
      const pending = this.pendingWrites.get(message.quorum!.pendingId);
      if (!pending) return;
      this.pendingWrites.delete(message.quorum!.pendingId);
      this.syncPendingQuorumGauge();
      this.countQuorumTimeout('write');
      pending.reject(
        new Error(
          `DistributedData quorum write on "${message.key}" timed out after ${timeoutMs}ms `
            + `(${pending.acks.size}/${pending.required} acks)`,
        ),
      );
    });
    this.pendingWrites.set(message.quorum.pendingId, {
      kind: 'write',
      key: message.key,
      required,
      acks,
      timer,
      targets: new Set(peers.map((m) => m.address.toString())),
      resolve: message.quorum.resolve,
      reject: message.quorum.reject,
    });
    this.syncPendingQuorumGauge();
    const wire: DDataWriteRequestMessage = {
      kind: 'ddata-write-request',
      from: this.cluster.selfAddress.toJSON(),
      pendingId: message.quorum.pendingId,
      key: message.key,
      value: next.toJSON() as CrdtJson,
      ...this.markersOnTheWire(message.key),
    };
    for (const peer of peers) {
      this.cluster.transport.send(peer.address, wire as unknown as WireMessage);
    }
  }

  /**
   * Run the caller's factory and modifier and apply what they return — or,
   * when either throws, report the failure to the caller and return `null`,
   * with the key keeping the value it holds.
   *
   * Both are the caller's code, and a modifier can fail on the value it is
   * handed as well as on its own.  A throw used to escape into the
   * replicator: the update went down with the failed message, so an
   * `updateAsync` never settled, and the replicator restarted — and the
   * restart budget turns ten of those a minute into a stopped replicator.
   * The failure is the caller's, so it goes to the caller: a quorum update's
   * promise rejects with it, and an update nobody awaits is logged once, at
   * error, naming the key.
   *
   * Applying is part of the guarded step because a modifier that returns
   * something other than a CRDT fails there, in the encoding `applyMerged`
   * does before it stores anything — the same failure, reported the same way.
   */
  private applyModifier(message: UpdateMessage): Crdt<any> | null {
    try {
      const current = this.view.state.get(message.key) ?? message.factory();
      // Cleaned like a received value: a modifier writing under an id whose
      // slot has been folded away would otherwise put it back, and the next
      // merge anywhere would drop it again — a write that reads as applied
      // here and is gone everywhere else.
      const next = withoutPerformed(message.mutator(current), this.markersFor(message.key));
      this.applyMerged(message.key, current, next);
      return next;
    } catch (e) {
      this.reportFailedUpdate(message, e);
      return null;
    }
  }

  private reportFailedUpdate(message: UpdateMessage, failure: unknown): void {
    if (message.quorum !== undefined) {
      message.quorum.reject(failure as Error);
      return;
    }
    this.log.error(
      `DistributedData: the update of "${message.key}" failed in its factory or modifier `
        + `and was not applied; the key keeps the value it had`,
      failure,
    );
  }

  private onRead(message: ReadMessage): void {
    const peers = this.cluster.upMembers().filter((m) => !m.address.equals(this.cluster.selfAddress));
    const totalN = 1 + peers.length;
    const required = clampQuorum(message.consistency, totalN);
    const localValue = this.view.state.get(message.key);
    const responses = new Set<string>([this.cluster.selfAddress.toString()]);
    if (responses.size >= required) {
      message.resolve(localValue);
      return;
    }
    if (this.isPendingQuorumCapReached()) {
      // Rejected rather than best-effort-resolved: a read the replica never
      // issued has not been degraded by slow peers, it has not happened at
      // all, and answering it with the local value would report a quorum
      // read that no peer contributed to.
      message.reject(this.quorumOverflowError('read', message.key));
      this.countQuorumRejected('read');
      return;
    }
    const requestedMs = message.timeoutMs ?? this.quorumTimeoutMs;
    const timeoutMs = this.cappedQuorumTimeout(requestedMs);
    const clamped = timeoutMs < requestedMs;
    const timer = this.system.scheduler.scheduleOnceFunction(timeoutMs, () => {
      const pending = this.pendingReads.get(message.pendingId);
      if (!pending) return;
      this.pendingReads.delete(message.pendingId);
      this.syncPendingQuorumGauge();
      this.countQuorumTimeout('read');
      if (clamped) {
        // The caller allowed longer than `maxQuorumTimeout` and was cut short
        // by it.  Best-effort here would hand back the local value under a
        // deadline the caller never chose, and nothing would tell it from a
        // completed quorum read (#1079).  A read that ran its own deadline
        // out keeps the best-effort answer below.
        pending.reject(
          new Error(
            `DistributedData quorum read on "${message.key}" was cut short by maxQuorumTimeout `
              + `after ${timeoutMs}ms of the ${requestedMs}ms requested `
              + `(${pending.responses.size}/${pending.required} responses)`,
          ),
        );
        return;
      }
      // Best-effort: resolve with whatever we've merged so far rather
      // than rejecting outright.  Reads are forgiving — a partial
      // answer is more useful than no answer for most workloads.  If
      // *nothing* came back (not even local), keep undefined.
      pending.resolve(pending.merged);
    });
    this.pendingReads.set(message.pendingId, {
      kind: 'read',
      key: message.key,
      required,
      responses,
      timer,
      targets: new Set(peers.map((m) => m.address.toString())),
      merged: localValue,
      markers: this.markersFor(message.key),
      resolve: message.resolve,
      reject: message.reject,
    });
    this.syncPendingQuorumGauge();
    const wire: DDataReadRequestMessage = {
      kind: 'ddata-read-request',
      from: this.cluster.selfAddress.toJSON(),
      pendingId: message.pendingId,
      key: message.key,
    };
    for (const peer of peers) {
      this.cluster.transport.send(peer.address, wire as unknown as WireMessage);
    }
  }

  private onWriteRequest(message: DDataWriteRequestMessage, peer: NodeAddress): void {
    // Merge the incoming value into our local replica (same merge
    // semantics as gossip) and ack back.
    const incoming = this.decodeOrDrop(message.value, message.key, peer);
    if (incoming === null) return;
    const markers = this.decodeMarkersOrDrop(message.pruning, message.key, peer, this.liveReplicaIds());
    if (markers === null) return;
    // Not merged, so not acknowledged — the answer an undecodable value gets
    // too: the writer's quorum must not count a replica the write never
    // reached.
    if (!this.mergeReceived(message.key, incoming, markers, peer.toString())) return;
    // The ack goes back down the connection the request arrived on.  It used
    // to go to whatever address the payload named, so a peer could make this
    // node dial a host of its choosing and queue a full CRDT snapshot in a
    // `Connection.pending` buffer that is never drained (#723).
    const ack: DDataWriteAcknowledgmentMessage = {
      kind: 'ddata-write-ack',
      from: this.cluster.selfAddress.toJSON(),
      pendingId: message.pendingId,
      key: message.key,
    };
    this.cluster.transport.send(peer, ack as unknown as WireMessage);
  }

  private onWriteAcknowledgment(message: DDataWriteAcknowledgmentMessage, peer: NodeAddress): void {
    const pending = this.pendingWrites.get(message.pendingId);
    if (!pending) return; // late ack after timeout / already resolved
    // Counted per authenticated peer.  Keyed on the payload's `from`, one
    // member could forge a whole quorum by acking under other members'
    // names and have its own CRDT state accepted as agreed (#719).
    const senderAddr = peer.toString();
    // The correlation id alone is not enough: it says which request this
    // claims to answer, not that the answer is about the same key or that
    // this peer was ever asked (#768).
    if (message.key !== pending.key) return;
    if (!pending.targets.has(senderAddr)) return;
    if (pending.acks.has(senderAddr)) return; // dedupe
    pending.acks.add(senderAddr);
    if (pending.acks.size >= pending.required) {
      pending.timer.cancel();
      this.pendingWrites.delete(message.pendingId);
      this.syncPendingQuorumGauge();
      pending.resolve();
    }
  }

  private onReadRequest(message: DDataReadRequestMessage, peer: NodeAddress): void {
    const local = this.view.state.get(message.key);
    const response: DDataReadResponseMessage = {
      kind: 'ddata-read-response',
      from: this.cluster.selfAddress.toJSON(),
      pendingId: message.pendingId,
      key: message.key,
      value: local ? (local.toJSON() as CrdtJson) : null,
      ...this.markersOnTheWire(message.key),
    };
    this.cluster.transport.send(peer, response as unknown as WireMessage);
  }

  private onReadResponse(message: DDataReadResponseMessage, peer: NodeAddress): void {
    const pending = this.pendingReads.get(message.pendingId);
    if (!pending) return;
    const senderAddr = peer.toString();
    if (message.key !== pending.key) return;
    if (!pending.targets.has(senderAddr)) return;
    if (pending.responses.has(senderAddr)) return; // dedupe
    pending.responses.add(senderAddr);
    if (message.value !== null) {
      const incoming = this.decodeOrDrop(message.value, message.key, peer);
      const markers =
        incoming === null ? null : this.decodeMarkersOrDrop(message.pruning, message.key, peer, this.liveReplicaIds());
      // A garbled response counts as an answer — the peer replied, it just
      // replied with something unusable.  Dropping the value rather than the
      // whole response keeps the quorum from stalling on one bad replica.
      // A value of another kind than the read has so far is unusable in the
      // same way, and is dropped the same way.
      if (incoming !== null && markers !== null) {
        // Both sides cleaned against every marker either one carried, as
        // `mergeReceived` does — the read must not answer with a slot that
        // has been folded away elsewhere.
        pending.markers = mergePruningMarkers(pending.markers, markers);
        const received = withoutPerformed(incoming, pending.markers);
        pending.merged =
          pending.merged === undefined
            ? received
            : (this.mergeOrKeep(pending.key, withoutPerformed(pending.merged, pending.markers), received, peer.toString())
              ?? pending.merged);
      }
    }
    if (pending.responses.size >= pending.required) {
      pending.timer.cancel();
      this.pendingReads.delete(message.pendingId);
      this.syncPendingQuorumGauge();
      // Also apply the merged value locally so the next sync `get`
      // sees the freshest view — a quorum read effectively pulls the
      // latest state to this replica without waiting for gossip.
      if (pending.merged && !this.mergeReceived(pending.key, pending.merged, pending.markers, 'a quorum read')) {
        // The key gained a value of another kind while the read was out,
        // and that value stays.  The read answers with it, so what it
        // resolves to and what `get` returns next agree on the kind.
        pending.resolve(this.view.state.get(pending.key));
        return;
      }
      pending.resolve(pending.merged);
    }
  }

  private onDelete(message: DeleteMessage): void {
    // The learned identity goes with the value, so the registry never
    // outgrows the view.  Nothing is lost by it: a peer that re-introduces
    // the key gossips it under whatever identity it holds, and the next
    // `update` relearns and re-keys — the same repair a durable reload gets.
    // The kind-conflict quiet period goes with it for the same reason.
    this.identities.delete(message.key);
    this.lastKindConflictWarnAtMs.delete(message.key);
    // The markers go too: they describe the value, and a peer that brings the
    // key back brings the markers it holds with it.
    this.view.pruning.delete(message.key);
    if (this.view.state.delete(message.key)) {
      // Notify subscribers with a best-effort signal — we synthesise
      // a fresh CRDT via the most-recently-seen factory.  Since we
      // don't track factories per key, listeners just get nothing
      // for now; they'll see the next merge bring the key back if
      // a peer gossips it.
      this.scheduleDurableSave();
    }
  }

  private onGossip(message: DDataGossipMessage, peer: NodeAddress): void {
    if (peer.equals(this.cluster.selfAddress)) return; // shouldn't happen but harmless
    const live = this.liveReplicaIds();
    for (const [key, json] of Object.entries(message.entries)) {
      // Per key, not per frame: one unusable entry must not cost the sender's
      // other entries, which are independent CRDTs that happen to travel
      // together.
      const incoming = this.decodeOrDrop(json, key, peer);
      if (incoming === null) continue;
      const markers = this.decodeMarkersOrDrop(ownPropertyOf(message.pruning, key), key, peer, live);
      if (markers === null) continue;
      this.mergeReceived(key, incoming, markers, peer.toString());
    }
  }

  /**
   * Merge a value from elsewhere — a peer, the durable record, a quorum read —
   * into `key` together with the pruning markers it came with, or keep the
   * held value when the two are of different kinds (`false` then, and nothing
   * changes, the markers included).
   *
   * The order is the protocol (#955).  The markers merge first, so both sides
   * are cleaned against every fold either one knows of: the received value
   * may be a stale copy still holding a folded slot, and the held value may be
   * one the received markers are the first news of.  Then the values join, and
   * only then does this replica add itself to every pending marker's `seen` —
   * that is the promise `seen` makes to the owner, that this replica's copy of
   * the slot is in the value that will travel back to it.
   */
  private mergeReceived(key: string, incoming: Crdt<any>, incomingMarkers: PruningMarkers, source: string): boolean {
    const current = this.view.state.get(key);
    const markers = mergePruningMarkers(this.markersFor(key), incomingMarkers);
    const received = withoutPerformed(incoming, markers);
    const merged = current === undefined ? received : this.mergeOrKeep(key, withoutPerformed(current, markers), received, source);
    if (merged === null) return false;
    this.setMarkers(key, withSeen(markers, this.selfReplicaId));
    this.applyMerged(key, current ?? null, merged);
    return true;
  }

  /** The pruning markers this replica holds for `key`. */
  private markersFor(key: string): PruningMarkers {
    return this.view.pruning.get(key) ?? NO_PRUNING_MARKERS;
  }

  private setMarkers(key: string, markers: PruningMarkers): void {
    if (markers.size === 0) this.view.pruning.delete(key);
    else this.view.pruning.set(key, markers);
  }

  /** `key`'s markers as a frame field — spread into a frame, empty when there are none. */
  private markersOnTheWire(key: string): { readonly pruning?: PruningMarkersJson } {
    const markers = this.markersFor(key);
    return markers.size === 0 ? {} : { pruning: pruningMarkersToJSON(markers) };
  }

  /**
   * The replica id of every member this node knows — the ids no marker may
   * name.  A marker for one of them is a peer's error or a peer's attack
   * either way: an incarnation is never reused, so a process that is a member
   * is still writing under its id, and folding it away would drop what it
   * writes next.  A peer whose view lags behind a removal gets its marker
   * refused here for a round or two and re-offered on every one after.
   */
  private liveReplicaIds(): ReadonlySet<ReplicaId> {
    return new Set(
      this.cluster
        .getMembers()
        .filter((member) => member.status !== 'removed')
        .map((member) => replicaIdOf(member.address)),
    );
  }

  /**
   * Decode a peer's pruning markers for `key`, or drop the entry they came
   * with — `null`, logged and counted exactly like an undecodable value,
   * because a value whose markers cannot be read cannot be cleaned against
   * them either.  Markers naming a live member are left out (see
   * {@link liveReplicaIds}).
   */
  private decodeMarkersOrDrop(
    json: unknown,
    key: string,
    peer: NodeAddress,
    live: ReadonlySet<ReplicaId>,
  ): PruningMarkers | null {
    try {
      return withoutLiveReplicas(decodePruningMarkers(json, this.system.clock.now()), live);
    } catch (e) {
      this.droppedFrames++;
      this.countDroppedFrame();
      this.log.warn(
        `DistributedData: dropping a value for "${key}" from ${peer.toString()} whose pruning markers `
          + `do not decode (${this.droppedFrames} dropped so far)`,
        e,
      );
      return null;
    }
  }

  /* ------------------------------- pruning ------------------------------ */

  /**
   * The pruning pass (#955), on {@link pruningIntervalMs}.  Three steps, in
   * this order so a one-member cluster folds a departed id in a single pass:
   * expire old markers everywhere; on the leader, start a marker for every
   * departed id that has waited out {@link maxPruningDisseminationMs}; and on
   * every replica, fold the ones it owns that every member has seen.
   */
  private pruningTick(): void {
    const now = this.system.clock.now();
    this.expirePruningMarkers(now);
    if (this.cluster.isLeader()) this.startPruning(now);
    else this.departedSince.clear();
    this.performPruning(now);
  }

  /** Drop every performed marker older than the time-to-live. */
  private expirePruningMarkers(now: number): void {
    for (const [key, markers] of [...this.view.pruning]) {
      let kept: Map<ReplicaId, PruningState> | null = null;
      for (const [replica, state] of markers) {
        if (state.kind !== 'performed' || now - state.at < this.pruningMarkerTimeToLiveMs) continue;
        kept ??= new Map(markers);
        kept.delete(replica);
      }
      if (kept !== null) this.setMarkers(key, kept);
    }
  }

  /**
   * On the leader: find replica ids in the values that no member claims, and
   * start a marker for each one that has stayed unclaimed long enough.
   *
   * **The leader, because every node names the same one** from gossip it
   * already has, with no protocol of its own — and because the protocol
   * survives the leadership moving: a marker records its owner, the owner
   * folds whether or not it still leads, and a leader that finds a marker
   * whose owner has itself left restarts it one epoch higher.
   *
   * **Only node-shaped ids** — `system@host:port#incarnation`, as
   * {@link replicaIdOf} writes them — because an incarnation is never reused:
   * once no member holds it, no process will ever write under it again.  An id
   * of any other shape can always be written again, and folding it away would
   * drop that later write.
   */
  private startPruning(now: number): void {
    const live = this.liveReplicaIds();
    const departed = new Set<ReplicaId>();
    for (const value of this.view.state.values()) {
      for (const replica of value.replicaIds?.() ?? []) {
        if (!live.has(replica) && incarnationOfReplicaId(replica) !== undefined) departed.add(replica);
      }
    }
    for (const replica of [...this.departedSince.keys()]) {
      if (!departed.has(replica)) this.departedSince.delete(replica);
    }
    const ready = new Set<ReplicaId>();
    for (const replica of departed) {
      const since = this.departedSince.get(replica);
      if (since === undefined) this.departedSince.set(replica, now);
      if (now - (since ?? now) >= this.maxPruningDisseminationMs) ready.add(replica);
    }
    if (ready.size === 0) return;
    const self = this.selfReplicaId;
    for (const [key, value] of this.view.state) {
      const holds = value.replicaIds?.();
      if (holds === undefined) continue;
      const markers = this.markersFor(key);
      let next: Map<ReplicaId, PruningState> | null = null;
      for (const replica of ready) {
        if (!holds.has(replica)) continue;
        const held = markers.get(replica);
        let epoch = 0;
        if (held !== undefined) {
          // A marker already under way stays its owner's — unless that owner
          // has itself left, which would leave it waiting for ever.
          if (held.kind === 'performed' || held.owner === self || live.has(held.owner)) continue;
          epoch = held.epoch + 1;
        }
        next ??= new Map(markers);
        next.set(replica, { kind: 'initialized', owner: self, epoch, seen: new Set([self]) });
      }
      if (next !== null) this.setMarkers(key, next);
    }
  }

  /**
   * Fold every departed replica this replica owns a marker for and that every
   * member has seen — every member that can still hold a copy of the slot,
   * which is every one not `down` or `removed`, so an unreachable member
   * holds the fold back until it is either back or gone.
   *
   * A fold the value refuses — a `GCounter` slot that would pass its ceiling
   * — leaves the marker where it is and is warned about; the key keeps both
   * slots, which every replica can still hold.
   */
  private performPruning(now: number): void {
    const self = this.selfReplicaId;
    let holders: ReadonlyArray<ReplicaId> | null = null;
    for (const [key, markers] of [...this.view.pruning]) {
      let value = this.view.state.get(key);
      const before = value;
      let next: Map<ReplicaId, PruningState> | null = null;
      for (const [replica, state] of markers) {
        if (state.kind !== 'initialized' || state.owner !== self) continue;
        holders ??= this.cluster
          .getMembers()
          .filter((member) => member.status !== 'down' && member.status !== 'removed')
          .map((member) => replicaIdOf(member.address));
        if (!holders.every((holder) => state.seen.has(holder))) continue;
        try {
          value = value?.prune?.(replica, self) ?? value;
        } catch (e) {
          this.log.warn(`DistributedData: could not fold departed replica ${replica} into "${key}"`, e);
          continue;
        }
        next ??= new Map(markers);
        next.set(replica, { kind: 'performed', at: now });
        this.log.debug(`DistributedData: folded departed replica ${replica} into ${self} for "${key}"`);
      }
      if (next === null) continue;
      this.setMarkers(key, next);
      if (value !== undefined && value !== before) this.applyMerged(key, before ?? null, value);
    }
  }

  /**
   * Decode a peer-supplied CRDT, or drop it.
   *
   * `decodeCrdt` validates and therefore *throws* on a malformed or hostile
   * payload.  Every call site here is a wire handler, and an exception out of
   * one is an actor failure: twelve of them exhausted this actor's restart
   * budget and terminated DistributedData for the life of the process, taking
   * every unsettled read and write promise with it (#699, #721).
   *
   * Dropping is the right answer for a state-based CRDT — a lost gossip entry
   * is re-sent on the next tick, so a transient garble costs a round and
   * nothing else.  It is logged rather than silent because the only thing that
   * produces one is a peer that is broken or hostile, and neither should be
   * invisible; the log names the peer and the key so it can be traced back.
   */
  private decodeOrDrop(json: CrdtJson, key: string, peer: NodeAddress): Crdt<any> | null {
    try {
      return decodeCrdt(json, this.identityFor(key));
    } catch (e) {
      this.droppedFrames++;
      this.countDroppedFrame();
      this.log.warn(
        `DistributedData: dropping an undecodable value for "${key}" from ${peer.toString()} `
          + `(${this.droppedFrames} dropped so far)`,
        e,
      );
      return null;
    }
  }

  /**
   * Merge `received` into `held`, or drop it when the two are of different
   * CRDT kinds — `null` then, and `held` stays what the key keeps.
   *
   * The counterpart of {@link decodeOrDrop} for a value that decodes fine but
   * cannot join the one it meets: two kinds have no merge, and `merge` handed
   * one anyway either throws inside the replicator, which restarts it, or
   * quietly replaces the held value with a value of the other kind.  Keeping
   * the held value is the one answer that changes nothing; the value dropped
   * is the other replica's to keep, and it is re-offered every round for as
   * long as the two disagree, which is what {@link reportKindConflict} is
   * rate-limited against.
   *
   * `source` names where `received` came from, for the warning.
   */
  private mergeOrKeep(key: string, held: Crdt<any>, received: Crdt<any>, source: string): Crdt<any> | null {
    const conflict = crdtKindConflict(held, received);
    if (conflict === null) return held.merge(received);
    this.reportKindConflict(key, conflict, source);
    return null;
  }

  /**
   * Count a value {@link mergeOrKeep} dropped, and say so at most once per
   * key per {@link GOSSIP_SKIP_WARN_INTERVAL_MS}.
   *
   * That quiet period is borrowed rather than given a constant of its own
   * because its reasoning is this condition's too: it is found again on every
   * gossip round for as long as the key exists, so logged per occurrence it
   * would be a line a round forever.  The running total travels in the line,
   * and every drop is counted in `distributed_data_dropped_values_total`.
   *
   * The time comes from the system's clock, so a test can say a quiet period
   * has passed.
   */
  private reportKindConflict(key: string, conflict: CrdtKindConflict, source: string): void {
    this.droppedKindConflicts++;
    this.countDroppedFrame();
    const now = this.system.clock.now();
    const lastWarnAtMs = this.lastKindConflictWarnAtMs.get(key);
    if (lastWarnAtMs !== undefined && now - lastWarnAtMs < GOSSIP_SKIP_WARN_INTERVAL_MS) return;
    this.lastKindConflictWarnAtMs.set(key, now);
    const where = conflict.nested ? ' in an ORMap entry both hold' : '';
    this.log.warn(
      `DistributedData: kept the value held for "${key}" and dropped the one from ${source}: `
        + `it is a ${conflict.received} where the held value is a ${conflict.held}${where}, `
        + `and values of different CRDT kinds cannot be merged `
        + `(${this.droppedKindConflicts} dropped so far)`,
    );
  }

  /**
   * The identity to decode `key` under, or `undefined` while none is known.
   *
   * `undefined` is the honest answer for a key the application has never
   * updated: nothing in a frame, and nothing in the durable record, says what
   * a value's identity should be.  {@link learnIdentity} is what repairs such
   * a value once the application does say.
   */
  private identityFor(key: string): CrdtIdentityFunction | undefined {
    return this.identities.get(key) ?? undefined;
  }

  /**
   * Take `key`'s identity from the caller's factory, and repair a value that
   * was materialised before it was known.
   *
   * Once per key, because the answer cannot change: `update` for a key we
   * already know returns on the first line, so the common path costs a map
   * lookup and the caller's factory is not invoked a second time.
   *
   * The repair is the half that fixes a **durable reload** and a
   * **gossip-first** key, and it is not optional in the way it looks.  Both
   * put a value in the view before any factory has been seen — `preStart`
   * decodes the durable record before the mailbox is drained, and a peer
   * gossips a key whenever it likes — so threading the identity into the
   * decoders alone would leave exactly the two cases the issue reports.  One
   * encode/decode round through the wire form is the whole repair, because
   * `fromJSON` now files every entry under the identity it is given; entries
   * that were separate under `JSON.stringify` and share a key under the
   * caller's identity merge, rather than surviving as duplicates forever.
   *
   * The repaired value goes back through {@link applyMerged} rather than
   * straight into the view, because a repair is a real change when it lands:
   * two entries the sender kept apart can collapse into one, and that has to
   * reach the subscribers and the durable record like any other merge would.
   * When nothing moved — the ordinary case — the encoded forms match and
   * `applyMerged` skips both.
   *
   * **Deriving the identity and repairing the value are separate failures and
   * are handled separately.**  A `factory` or a `customIdentity` that throws
   * means the identity genuinely is not known, so nothing is learned and the
   * caller finds out anyway — the very next line of `onUpdate` calls the same
   * factory when the key is absent.  A *repair* that throws means the opposite:
   * the identity came back fine and is now known, and only the value already in
   * the view resisted being re-filed under it.  Unlearning there put the whole
   * of #766 back, silently: the repair throws on a peer-supplied element the
   * callback refuses — the untrusted input this subsystem exists to survive —
   * and once the entry is deleted the next `update` re-derives, throws in the
   * same place and deletes again, so the configured rule is off for the life of
   * the key and deduplication is back on `JSON.stringify`.  Escalating instead
   * is not the alternative either; a throw out of here is an actor failure, and
   * twelve of those terminate DistributedData (#699, #721).
   */
  private learnIdentity(key: string, factory: CrdtFactory<Crdt<any>>): void {
    if (this.identities.has(key)) return;
    let identity: CrdtIdentityFunction | null;
    try {
      identity = factory().customIdentity?.() ?? null;
    } catch (e) {
      this.log.warn(`DistributedData: could not derive the element identity for "${key}" from its factory`, e);
      return;
    }
    this.identities.set(key, identity);
    if (identity === null) return;
    this.repairKeying(key, identity);
  }

  /**
   * Re-file `key`'s current value under `identity` — the one encode/decode
   * round that puts a gossip-first or durable-reloaded value right.
   *
   * The second attempt is what keeps an element the callback refuses from
   * costing the whole key its identity.  Which is not the only option, so:
   *
   *   - *Unlearning* is what this method replaced, and it is the defect above.
   *   - *Retrying on the next `update`* buys nothing and costs a decode every
   *     time.  The condition is not transient the way a garbled frame is — the
   *     refused element sits in the local view, and nothing removes it, since
   *     `remove` would have to name it with the same callback that refuses it.
   *   - *Dropping the element* would make a decode lose data a peer committed,
   *     which is not a decoder's decision to take.
   *
   * So the element stays, under the key it arrived with, and every element the
   * callback *can* name is re-keyed around it.  Those are the same string here:
   * a value materialised before its identity was known was decoded with no
   * identity, so its elements are already filed under `JSON.stringify`, which
   * is exactly what the fallback answers.  The refused element therefore does
   * not move, its tombstones stay with it, and the value stays self-consistent
   * — mixed-keyed, but every key is some element's real key.
   *
   * A later merge survives that mixed state because a merge unions by key
   * string and never re-runs an identity.  What the registry keeps is the
   * caller's own function, **not** the lenient wrapper: a frame that arrives
   * later carrying an element the callback refuses is still dropped by
   * {@link decodeOrDrop}.  That asymmetry is deliberate — an element already in
   * the view was accepted before the rule that governs it was known, so
   * refusing it now would be data loss, while refusing a fresh frame loses
   * nothing that was ever accepted.
   */
  private repairKeying(key: string, identity: CrdtIdentityFunction): void {
    const current = this.view.state.get(key);
    if (current === undefined) return;
    const json = current.toJSON() as CrdtJson;
    let repaired: Crdt<any>;
    try {
      repaired = decodeCrdt(json, identity);
    } catch (e) {
      this.log.warn(
        `DistributedData: "${key}" holds an element the configured identity refuses — it keeps `
          + `the key it arrived with, every other element is re-keyed around it, and the identity `
          + `stays in force for this key`,
        e,
      );
      try {
        repaired = decodeCrdt(json, withDefaultKeyForRefusedElements(identity));
      } catch (second) {
        this.log.warn(
          `DistributedData: "${key}" could not be re-keyed at all — its value is left exactly as `
            + `it was, and the identity still governs every later decode for this key`,
          second,
        );
        return;
      }
    }
    this.applyMerged(key, current, repaired);
  }

  private applyMerged(key: string, prev: Crdt<any> | null, next: Crdt<any>): void {
    // Skip the listener fan-out if the merge was a no-op.  Compare by
    // JSON shape — every CRDT's toJSON is a stable structural form.
    const prevJson = prev ? JSON.stringify(prev.toJSON()) : null;
    const nextJson = JSON.stringify(next.toJSON());
    this.view.state.set(key, next);
    if (prevJson === nextJson) return;
    // Persist the change.  If we're recovering from durable load
    // (preStart loop), this re-saves the same state we just loaded
    // — harmless and keeps the code path uniform.
    this.scheduleDurableSave();
    // The actor subscribers first, and without a copy: the slot maps change
    // only when this actor handles a subscribe, an unsubscribe, a hand-over or
    // a `Terminated`, and nothing an offer runs can hand it one of those
    // synchronously — a subscription made meanwhile is a message, queued.  A
    // slot kept for an ended subscription's notification is passed over: that
    // notification keeps the value it had.
    const slots = this.view.subscriberSlots.get(key);
    if (slots !== undefined) {
      for (const slot of slots.values()) {
        if (slot.registration !== null) this.offerToSubscriber(key, slot, next);
      }
    }
    const registrations = this.view.listeners.get(key);
    if (!registrations) return;
    // The subscriptions as they stood when this merge landed, each asked again
    // before its call.  Walking the live map instead hands `next` twice to a
    // listener subscribed from inside a notification for this key — once by
    // its own replay, once here, because a `Map` iterator visits entries
    // added while it runs.  The copy alone would lose the other half: a
    // listener unsubscribed earlier in this fan-out would still be called.
    // What is asked is whether the function still holds *this* registration,
    // not whether it is subscribed at all: a function that unsubscribed and
    // subscribed again inside this fan-out holds a new one, and was replayed
    // the value already.  And it is asked of the map captured above rather
    // than the key's current entry: when the last listener leaves, the map is
    // dropped, and a listener subscribing after that lands in a new one.
    for (const registration of [...registrations.values()]) {
      if (registrations.get(registration.listener) !== registration) continue;
      deliverToSubscriber(this.log, key, registration.listener, next);
    }
  }

  /**
   * Fire a durable save off the actor mailbox.  Coalesces overlapping
   * requests: if a save is already in flight, we mark the writer dirty
   * and the in-flight save's `.finally` handler kicks off a follow-up.
   * Net effect: a burst of mutations produces 1-2 disk writes, not N.
   *
   * Everything this touches is in the shared view, the writer included, so
   * the follow-up is right even when the `.finally` runs on an instance a
   * restart has since replaced: it saves the same view through the same
   * writer the new instance would have used.
   */
  private scheduleDurableSave(): void {
    const writer = this.view.durable;
    if (writer === null) return;
    if (writer.saveInFlight) {
      writer.dirty = true;
      return;
    }
    writer.saveInFlight = true;
    const snapshot = this.durableSnapshot();
    void writer.store
      .save(snapshot)
      .catch((err) => {
        this.log.warn(`DistributedData: durable save failed`, err);
      })
      .finally(() => {
        writer.saveInFlight = false;
        if (writer.dirty) {
          writer.dirty = false;
          this.scheduleDurableSave();
        }
      });
  }

  /**
   * The view as the durable record should hold it — everything, or only the
   * keys `durableKeys` names.
   *
   * A copy either way, because `save` is asynchronous and the live view keeps
   * being mutated underneath it; the filter merely decides what goes into the
   * copy.  An empty pattern list short-circuits to the whole view, which is
   * both the fast path and the compatible one: every release before this
   * option persisted everything, and reading `[]` as "persist nothing" would
   * turn adopting a newer version into silent total durable data loss.
   *
   * Filtering *at save time* rather than at load time is what makes narrowing
   * the list destructive — `DurableDistributedDataStore.save` replaces the
   * replica's whole record — and that is stated in the option's own JSDoc, in
   * `reference.conf` and on the durable-storage page, because it cannot be
   * inferred from the key's name.
   */
  private durableSnapshot(): Map<string, Crdt<any>> {
    if (this.durableKeys.length === 0) return new Map(this.view.state);
    const out = new Map<string, Crdt<any>>();
    for (const [key, crdt] of this.view.state) {
      if (matchesDurableKey(key, this.durableKeys)) out.set(key, crdt);
    }
    return out;
  }

  /**
   * Push local state to one random peer — as much of it as fits one frame.
   *
   * This used to serialise the whole key set unconditionally, and nothing on
   * the send path checked a size: `Transport.writeFrame` guards
   * serialisability only, and `encodeFrame` writes the length into the header
   * without comparing it to anything.  Past the receiver's `maxFrameBytes` the
   * frame is then rejected on its 4-byte length prefix, *before* a single
   * payload byte is buffered, and the transport answers that decoder throw by
   * dropping the association.  So an oversized store did not gossip slowly: it
   * did not gossip at all — no key ever reached `onGossip` — while killing one
   * peer link per tick, taking heartbeats, membership gossip and every
   * cross-node `tell` on that connection with it, then reconnecting and doing
   * it again a second later (#691).
   *
   * Slicing is sound here and only here.  `onGossip` merges **per key** and
   * treats an absent key as "no information" — there is no deletion pass and
   * no wholesale replacement — so a partial `entries` map costs a round rather
   * than agreement, and CRDT merge being idempotent means a key re-sent on the
   * next sweep costs nothing.  The sibling gossip paths in `Receptionist` and
   * `DistributedPubSubMediator` replace a peer's contribution wholesale, so
   * the same trick would read as deregistration there.
   */
  private gossipTick(): void {
    const peers = this.cluster.upMembers().filter((m) => !m.address.equals(this.cluster.selfAddress));
    if (peers.length === 0) return;
    if (this.view.state.size === 0) return;
    const packed = this.packGossipEntries();
    if (packed === null) return;
    const payload: DDataGossipMessage = {
      kind: 'ddata-gossip',
      from: this.cluster.selfAddress.toJSON(),
      entries: packed.entries,
      ...(packed.pruning === undefined ? {} : { pruning: packed.pruning }),
    };
    const target = peers[Math.floor(Math.random() * peers.length)]!;
    this.cluster.transport.send(target.address, payload as unknown as WireMessage);
  }

  /**
   * Fill one gossip frame from the cursor onwards, or `null` when not one key
   * could go in it.
   *
   * The accounting is per entry and deliberately errs high — see
   * {@link measureGossipEntry} — so the frame `encodeFrame` goes on to produce
   * is never larger than the budget this measured against.  Measuring the
   * assembled frame instead would be exact and useless: by then the only
   * available answer is "too big", with nothing to say about which key to
   * leave behind.
   */
  private packGossipEntries(): PackedGossip | null {
    const keys = Array.from(this.view.state.keys());
    if (keys.length === 0) return null;
    const budget = this.gossipBudgetBytes();
    const envelopeBytes = this.gossipEnvelopeBytes();
    const packed: Array<readonly [string, CrdtJson]> = [];
    const packedMarkers: Array<readonly [string, PruningMarkersJson]> = [];
    const skips: GossipSkipTally = { oversize: 0, unserialisable: 0, largest: null };
    const large: LargeGossipEntryTally = { count: 0, largest: null };
    const start = this.gossipCursor % keys.length;
    let used = envelopeBytes;
    let advance = 0;
    for (let visited = 0; visited < keys.length; visited++) {
      const key = keys[(start + visited) % keys.length]!;
      const measured = this.measureGossipEntry(key);
      if (measured === null) {
        skips.unserialisable++;
        this.countGossipSkip('unserialisable');
        advance++;
        continue;
      }
      // Reported before either size decision below, and on every key the
      // packer visits — including one it is about to skip.  The two lines
      // answer different questions ("this key is shaping your sweep" versus
      // "this key will never converge"), so an operator who fixes the second
      // by raising the budget must still be told the first.
      if (this.logDataSizeExceeding > 0 && measured.bytes > this.logDataSizeExceeding) {
        large.count++;
        if (!large.largest || measured.bytes > large.largest.bytes) {
          large.largest = { key, bytes: measured.bytes };
        }
      }
      // Order matters: a key too large for a frame of its own has to be
      // stepped over, not waited for.  Treated as "does not fit right now" it
      // would park the cursor on itself, and every key behind it would starve
      // for the life of the process — turning one divergent key into a store
      // that stops converging, which is the defect this method exists to fix.
      if (envelopeBytes + measured.bytes > budget) {
        skips.oversize++;
        if (!skips.largest || measured.bytes > skips.largest.bytes) {
          skips.largest = { key, bytes: measured.bytes };
        }
        this.countGossipSkip('oversize');
        advance++;
        continue;
      }
      if (used + measured.bytes > budget) break;
      used += measured.bytes;
      packed.push([key, measured.json] as const);
      if (measured.markers !== undefined) packedMarkers.push([key, measured.markers] as const);
      advance++;
    }
    // Advance by exactly what this tick consumed, wrapping — that is what
    // makes successive ticks sweep the whole key set instead of re-sending the
    // same head of it forever.
    this.gossipCursor = (start + advance) % keys.length;
    this.reportGossipSkips(skips, budget);
    this.reportLargeGossipEntries(large, budget);
    if (packed.length === 0) return null;
    // `Object.fromEntries`, not `out[key] = …`: a store key is an application
    // string, and for the one value `__proto__` an assignment invokes the
    // inherited setter instead of creating a property.  The key vanished from
    // every outbound frame while `get`/`keys` still reported it locally — a
    // replica diverging from the cluster with nothing logged anywhere (#767).
    return {
      entries: Object.fromEntries(packed) as Record<string, CrdtJson>,
      pruning: packedMarkers.length === 0 ? undefined : Object.fromEntries(packedMarkers),
    };
  }

  /**
   * What one entry adds to the frame's payload, or `null` when it cannot be
   * encoded at all.
   *
   * The measurement mirrors `encodeFrame` exactly — `encodeJsonTree` with
   * `undefinedValues: 'omit'`, then `JSON.stringify`, then UTF-8 — because a
   * budget checked against a different serialisation than the one that reaches
   * the socket is not a budget.  The tagged-tree walk matters: a `Date` or a
   * `Uint8Array` inside an `LWWRegister` value encodes to a wrapper object
   * several times its `JSON.stringify` length, so measuring the plain form
   * would come in low on exactly the payloads that overflow.
   *
   * `"key":value,` — the trailing comma is counted for every entry, so the sum
   * lands one byte *above* what the encoder emits (it writes one comma fewer
   * than there are entries).  Erring high is the property that has to hold:
   * the receiver's cap is compared with `>`, so a bound that could come in low
   * would let the frame through at the exact size that kills the link.
   *
   * `null` rather than a throw because the caller is a timer with nothing to
   * unwind into, and because a throw here would be strictly worse than what it
   * replaced: `writeFrame` catches the same failure today and drops the
   * *entire* frame, so one unserialisable user value inside an `LWWRegister`
   * silences every other key that travelled with it.
   */
  private measureGossipEntry(key: string): MeasuredGossipEntry | null {
    const crdt = this.view.state.get(key);
    if (!crdt) return null;
    try {
      const json = crdt.toJSON() as CrdtJson;
      const encoded = JSON.stringify(encodeJsonTree(json, { undefinedValues: 'omit' }));
      const keyBytes = utf8.encode(JSON.stringify(key)).byteLength;
      let bytes = keyBytes + 1 + utf8.encode(encoded).byteLength + 1;
      const markers = this.markersOnTheWire(key).pruning;
      // The same `"key":value,` again, inside `pruning` — counted with the
      // entry so a key and its markers fit a frame together or not at all.
      if (markers !== undefined) bytes += keyBytes + 1 + utf8.encode(JSON.stringify(markers)).byteLength + 1;
      return { json, markers, bytes };
    } catch {
      return null;
    }
  }

  /**
   * Effective budget for one gossip frame's payload.
   *
   * The smaller of the configured budget and the transport's own per-frame
   * cap, and the clamp is the load-bearing half.  Lowering
   * `actor-ts.remote.max-frame-bytes` is the documented advice for a network
   * crossing a semi-trusted boundary (`ClusterOptions.maxFrameBytes`), and a
   * DistributedData budget that ignored it would keep emitting frames the peer
   * now rejects on the length prefix — the original defect, reachable purely
   * by configuration.
   *
   * Read per tick rather than resolved once: the transport is a constructor
   * argument to `Cluster` and could be replaced by a caller between ticks, and
   * one property read is not worth a staleness hazard.
   *
   * `undefined` from the transport means it frames nothing — the in-memory,
   * `MessageChannel` and multi-node transports hand the message object over —
   * so there is no length prefix to overflow and only the configured budget
   * applies.
   */
  private gossipBudgetBytes(): number {
    const configured = this.maxGossipBytes === 0 ? Number.POSITIVE_INFINITY : this.maxGossipBytes;
    const frameCap = this.cluster.transport.maxFrameBytes ?? Number.POSITIVE_INFINITY;
    return Math.min(configured, frameCap);
  }

  /**
   * Payload bytes a gossip frame costs before any entry goes into it — the
   * `kind`, the sender address and the empty `entries` object.  Subtracted
   * from the budget so the per-entry sum is compared against the room that
   * actually exists, and measured rather than estimated because the sender
   * address is a variable-length host and port.
   */
  private gossipEnvelopeBytes(): number {
    // With an empty `pruning` whether or not this frame will carry one, so
    // the envelope errs high — the property the per-entry count needs.
    const empty: DDataGossipMessage = {
      kind: 'ddata-gossip',
      from: this.cluster.selfAddress.toJSON(),
      entries: {},
      pruning: {},
    };
    const encoded = JSON.stringify(encodeJsonTree(empty, { undefinedValues: 'omit' }));
    return utf8.encode(encoded).byteLength;
  }

  /**
   * Say once per {@link GOSSIP_SKIP_WARN_INTERVAL_MS} that keys are being
   * left out, and what it costs.
   *
   * Loud on purpose, and rate-limited for the same reason: a key past the
   * budget does not converge, which is a silent divergence unless something
   * says so — but the condition is rediscovered on every gossip tick and
   * persists for as long as the key does, so per-occurrence logging would be a
   * line a second forever and end with the category filtered out.  The running
   * total is carried in the line so a suppressed window still shows up in the
   * next one; the exact series is
   * `distributed_data_gossip_skipped_keys_total`.
   */
  private reportGossipSkips(skips: GossipSkipTally, budget: number): void {
    const total = skips.oversize + skips.unserialisable;
    if (total === 0) return;
    this.gossipSkips += total;
    const now = Date.now();
    if (now - this.lastGossipSkipWarnAtMs < GOSSIP_SKIP_WARN_INTERVAL_MS) return;
    this.lastGossipSkipWarnAtMs = now;
    const largest = skips.largest;
    this.log.warn(
      `DistributedData: left ${total} of ${this.view.state.size} key(s) out of gossip — `
        + `${skips.oversize} above the ${budget}-byte frame budget, `
        + `${skips.unserialisable} unserialisable (${this.gossipSkips} since start)`
        + (largest ? `; largest is "${largest.key}" at ${largest.bytes} bytes` : '')
        + `. Such a key cannot be gossiped at all, so this replica will not `
        + `converge on it: raise actor-ts.distributed-data.max-gossip-bytes `
        + `(and actor-ts.remote.max-frame-bytes with it) or split the value.`,
    );
  }

  /**
   * Name the keys that are large enough to shape the sweep, once per
   * {@link GOSSIP_SKIP_WARN_INTERVAL_MS}.
   *
   * **Its own timestamp, not the skip warning's**, and that is the whole
   * design decision here rather than an implementation detail.  A store that
   * has one unsendable key almost always has several merely-large ones, so a
   * shared quiet period would let whichever fired first hide the other for a
   * minute at a time — and the two ask for opposite responses. The oversize
   * line says *split this value or raise the budget*; this one says *this
   * value is fine but it is costing every other key a share of every tick it
   * appears in*. Raising `max-gossip-bytes` silences the first and makes the
   * second more true, which is exactly when it must still be audible.
   *
   * The budget travels into the line because the threshold alone does not
   * make the cost legible: what matters is the key's share of one frame, and
   * an operator who has moved either number needs both to read it.
   */
  private reportLargeGossipEntries(large: LargeGossipEntryTally, budget: number): void {
    if (large.count === 0) return;
    this.largeGossipEntries += large.count;
    const now = Date.now();
    if (now - this.lastLargeEntryWarnAtMs < GOSSIP_SKIP_WARN_INTERVAL_MS) return;
    this.lastLargeEntryWarnAtMs = now;
    // Non-null by construction: the only place `count` is incremented also
    // sets `largest`, unlike the skip tally where an unserialisable key raises
    // a count with no size to record.
    const largest = large.largest!;
    this.log.warn(
      `DistributedData: ${large.count} gossiped key(s) exceed the `
        + `${this.logDataSizeExceeding}-byte reporting threshold `
        + `(${this.largeGossipEntries} since start); largest is "${largest.key}" at `
        + `${largest.bytes} bytes against a ${budget}-byte frame budget. Such a key still `
        + `converges, but it takes that share of every tick it travels in, so the rest of the `
        + `store sweeps more slowly: split the value, or raise `
        + `actor-ts.distributed-data.log-data-size-exceeding if this size is expected.`,
    );
  }

  private countGossipSkip(reason: GossipSkipReason): void {
    metricsOf(this.system)
      .counter(
        'distributed_data_gossip_skipped_keys_total',
        { reason },
        { help: 'Local keys a gossip frame could not carry — over the frame budget, or unserialisable.' },
      )
      .inc();
  }
}

/* ============================== helpers ============================== */

/**
 * Correlates a quorum read or write with the acknowledgments that answer it.
 *
 * Was `p${Date.now()}-${++counter}`.  This value goes onto the wire, and the
 * peer replies with the same one so the originator can match it up — so a
 * predictable id is an invitation: guess one that is in flight and a forged
 * acknowledgment counts toward a quorum that no peer actually gave.  A
 * timestamp is observable and a counter starts at 1 in every process, which
 * makes guessing arithmetic rather than search.
 *
 * The counter was also module-global rather than per-system, so two systems in
 * one process drew from the same sequence.  Sixteen hex characters are ~64
 * bits, far past the number of quorum requests in flight at once — the only
 * uniqueness that has to hold.
 */
function nextPendingId(): string {
  return `p${randomId(16)}`;
}

/**
 * `record[key]` when it is an *own* property of an object, else `undefined`.
 *
 * A gossip frame's `pruning` is keyed by store key, and a store key may be
 * `__proto__` (#767): reading that with `record[key]` returns the object's
 * prototype rather than the property `JSON.parse` defined, so the key's
 * markers would be read as an object of a peer's choosing — or, absent, as
 * `Object.prototype`.  The descriptor reads the property and nothing else.
 */
function ownPropertyOf(record: unknown, key: string): unknown {
  if (typeof record !== 'object' || record === null) return undefined;
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}

/**
 * Does `key` match any entry of a `durableKeys` whitelist?
 *
 * Two forms and no third: an exact key name, or a prefix ending in one `*`.
 * Written out as `startsWith` / `===` rather than compiled into a matcher,
 * because the patterns come from `reference.conf` and therefore from an
 * `application.conf` an operator edits — and `new RegExp(text)` over that is a
 * catastrophic-backtracking surface reachable from a config file, on the code
 * path that decides what survives a restart.  `ActorSelection` reached the
 * same conclusion for actor paths and ships exact segments only.
 *
 * A richer glob is a deliberate non-goal rather than an omission: it would
 * need its own escaping rules for a key namespace that is application-defined
 * (`__proto__` is a legal key here), and the two forms below cover the shape
 * durable whitelists actually take — a handful of names, or one family behind
 * a prefix.  `DistributedDataOptionsValidator` rejects anything else at
 * consume time, so a pattern this function would silently fail to honour
 * never reaches it.
 */
function matchesDurableKey(key: string, patterns: readonly string[]): boolean {
  for (const pattern of patterns) {
    if (pattern.endsWith('*')) {
      if (key.startsWith(pattern.slice(0, -1))) return true;
      continue;
    }
    if (key === pattern) return true;
  }
  return false;
}

/**
 * Translate a {@link WriteConsistency} / {@link ReadConsistency} value
 * into the integer ack count required, given the current up-member
 * cluster size `N` (incl. self).
 *
 *   - `'local'`     → 1            (just self)
 *   - `'majority'`  → floor(N/2)+1
 *   - `'all'`       → N
 *   - `{ from: K }` → clamp(K, 1, N)
 */
function clampQuorum(consistency: WriteConsistency | ReadConsistency, totalN: number): number {
  if (consistency === 'local') return 1;
  if (consistency === 'majority') return Math.floor(totalN / 2) + 1;
  if (consistency === 'all') return totalN;
  // { from: K }
  const fromCount = Math.trunc(consistency.from);
  if (!Number.isFinite(fromCount) || fromCount < 1) return 1;
  if (fromCount > totalN) return totalN;
  return fromCount;
}
