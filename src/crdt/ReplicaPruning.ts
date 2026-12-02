import { MAX_PRUNING_MARKERS, MAX_PRUNING_REPLICA_ID_LENGTH, MAX_PRUNING_SEEN } from './Constants.js';
import type { Crdt, ReplicaId } from './Crdt.js';
import {
  CrdtDecodeError,
  assertPlainObject,
  assertPlausibleTimestamp,
  assertString,
} from './CrdtWireValidation.js';

/**
 * The replicated pruning markers of one `DistributedData` key (#955).
 *
 * A state-based merge cannot tell "this replica is gone" from "I have not
 * heard from it yet", so dropping a departed replica's slot on one node is
 * undone by the next merge from a node that still holds it.  The markers are
 * what make the drop stick.  They travel next to the key's value — in gossip,
 * in a quorum write and in a quorum read reply — and are merged like a CRDT of
 * their own, one state per removed replica id:
 *
 *   1. **Initialized.**  The cluster leader, finding a replica id in the key's
 *      value whose process is no longer a member, starts the marker with
 *      itself as owner and as the only replica that has *seen* it.  Every
 *      replica that merges a value carrying the marker adds itself to `seen` —
 *      *after* the merge, so `seen` naming a replica means the value going back
 *      to the owner already includes that replica's copy of the removed slot.
 *   2. **Performed.**  Once `seen` covers every member, the owner folds the
 *      removed replica's contribution into its own (`Crdt.prune`) and replaces
 *      the marker.  Only the owner folds, and only once.
 *
 * From then on every merge drops the removed replica's state from both sides
 * first (`Crdt.pruningCleanup`) — so a stale peer re-gossiping the slot cannot
 * bring it back — until the marker expires `pruning-marker-time-to-live` after
 * the fold.
 */
export type PruningState = InitializedPruningState | PerformedPruningState;

/** Phase one: the owner waits for every member to have merged its copy. */
export type InitializedPruningState = {
  readonly kind: 'initialized';
  /** The replica that will fold the removed one — the leader that started it. */
  readonly owner: ReplicaId;
  /**
   * Bumped by a leader that restarts a marker whose owner has itself left the
   * cluster, so the restart wins every merge against the abandoned one.
   */
  readonly epoch: number;
  readonly seen: ReadonlySet<ReplicaId>;
};

/** Phase two: folded, and kept so stale copies of the slot are dropped. */
export type PerformedPruningState = {
  readonly kind: 'performed';
  /** Wall-clock time of the fold — the marker expires a time-to-live after it. */
  readonly at: number;
};

/** Per removed replica id, how far its pruning has got. */
export type PruningMarkers = ReadonlyMap<ReplicaId, PruningState>;

export const NO_PRUNING_MARKERS: PruningMarkers = new Map();

/* --------------------------------- merge -------------------------------- */

/**
 * Join two states for one removed replica — commutative, associative and
 * idempotent, like the value it travels with.
 *
 * `performed` beats `initialized`, and the later fold time wins between two
 * performed ones.  Between two initialized ones the higher epoch wins; within
 * an epoch one owner's `seen` sets union, and two owners — two leaders that
 * each started the marker in one epoch while the leadership moved — are
 * decided by the smaller owner id, so every replica keeps the same one.
 */
export function mergePruningState(left: PruningState, right: PruningState): PruningState {
  if (left.kind === 'performed') {
    return right.kind === 'performed' && right.at > left.at ? right : left;
  }
  if (right.kind === 'performed') return right;
  if (left.epoch !== right.epoch) return left.epoch > right.epoch ? left : right;
  if (left.owner !== right.owner) return left.owner < right.owner ? left : right;
  if (isSubset(right.seen, left.seen)) return left;
  if (isSubset(left.seen, right.seen)) return right;
  return { kind: 'initialized', owner: left.owner, epoch: left.epoch, seen: new Set([...left.seen, ...right.seen]) };
}

export function mergePruningMarkers(left: PruningMarkers, right: PruningMarkers): PruningMarkers {
  if (right.size === 0) return left;
  if (left.size === 0) return right;
  const out = new Map(left);
  for (const [replica, state] of right) {
    const held = out.get(replica);
    out.set(replica, held === undefined ? state : mergePruningState(held, state));
  }
  return out;
}

/**
 * Add `self` to every initialized marker that does not name it yet — called
 * after `self` has merged the value the markers came with.
 */
export function withSeen(markers: PruningMarkers, self: ReplicaId): PruningMarkers {
  let out: Map<ReplicaId, PruningState> | null = null;
  for (const [replica, state] of markers) {
    if (state.kind !== 'initialized' || state.seen.has(self)) continue;
    out ??= new Map(markers);
    out.set(replica, { ...state, seen: new Set([...state.seen, self]) });
  }
  return out ?? markers;
}

/**
 * `value` with the state of every replica a performed marker names dropped —
 * what keeps a stale copy of a folded slot from coming back.  A value whose
 * type has no pruning is returned as it is.
 */
export function withoutPerformed<C extends Crdt<C>>(value: C, markers: PruningMarkers): C {
  if (markers.size === 0 || value.pruningCleanup === undefined) return value;
  let out = value;
  for (const [replica, state] of markers) {
    if (state.kind === 'performed') out = out.pruningCleanup!(replica);
  }
  return out;
}

/** The markers with every one naming a replica in `live` left out. */
export function withoutLiveReplicas(markers: PruningMarkers, live: ReadonlySet<ReplicaId>): PruningMarkers {
  let out: Map<ReplicaId, PruningState> | null = null;
  for (const replica of markers.keys()) {
    if (!live.has(replica)) continue;
    out ??= new Map(markers);
    out.delete(replica);
  }
  return out ?? markers;
}

function isSubset(small: ReadonlySet<ReplicaId>, large: ReadonlySet<ReplicaId>): boolean {
  if (small.size > large.size) return false;
  for (const replica of small) if (!large.has(replica)) return false;
  return true;
}

/* ---------------------------------- wire -------------------------------- */

export type InitializedPruningStateJson = {
  readonly kind: 'initialized';
  readonly owner: ReplicaId;
  readonly epoch: number;
  readonly seen: ReadonlyArray<ReplicaId>;
};

export type PerformedPruningStateJson = {
  readonly kind: 'performed';
  readonly at: number;
};

export type PruningStateJson = InitializedPruningStateJson | PerformedPruningStateJson;

/** Per removed replica id.  Absent from a frame when a key carries no marker. */
export type PruningMarkersJson = Record<ReplicaId, PruningStateJson>;

export function pruningMarkersToJSON(markers: PruningMarkers): PruningMarkersJson {
  // `Object.fromEntries`, not assignment — the reason `GCounter.toJSON` gives
  // for its slots holds for a replica id here too (#767).
  return Object.fromEntries(Array.from(markers, ([replica, state]) => [replica, pruningStateToJSON(state)] as const));
}

function pruningStateToJSON(state: PruningState): PruningStateJson {
  if (state.kind === 'performed') return { kind: 'performed', at: state.at };
  return { kind: 'initialized', owner: state.owner, epoch: state.epoch, seen: Array.from(state.seen) };
}

/**
 * Decode a peer's markers for one key, or throw a {@link CrdtDecodeError}.
 *
 * A peer's markers decide what this replica *drops*, so they are held to the
 * rules a value is: a bounded count, bounded ids, a fold time no further ahead
 * than the timestamp-skew allowance — a far-future one would keep the marker,
 * and the slot it suppresses, alive indefinitely — and an epoch that is a
 * safe integer.  Which replicas a marker may name at all is not a shape
 * question; `DistributedData` refuses markers naming a live member.
 */
export function decodePruningMarkers(json: unknown, now: number): PruningMarkers {
  if (json === undefined) return NO_PRUNING_MARKERS;
  assertPlainObject(json, 'pruning');
  const entries = Object.entries(json);
  if (entries.length > MAX_PRUNING_MARKERS) {
    throw new CrdtDecodeError(`pruning has ${entries.length} markers, over the ${MAX_PRUNING_MARKERS} limit`);
  }
  const out = new Map<ReplicaId, PruningState>();
  for (const [replica, state] of entries) {
    assertReplicaId(replica, 'pruning replica id');
    out.set(replica, decodePruningState(state, `pruning['${replica.slice(0, 64)}']`, now));
  }
  return out;
}

function decodePruningState(json: unknown, what: string, now: number): PruningState {
  assertPlainObject(json, what);
  const kind = json['kind'];
  if (kind === 'performed') {
    assertPlausibleTimestamp(json['at'], `${what}.at`, now);
    return { kind: 'performed', at: json['at'] };
  }
  if (kind !== 'initialized') throw new CrdtDecodeError(`${what}.kind must be "initialized" or "performed"`);
  const owner = json['owner'];
  assertReplicaId(owner, `${what}.owner`);
  const epoch = json['epoch'];
  if (typeof epoch !== 'number' || !Number.isSafeInteger(epoch) || epoch < 0) {
    throw new CrdtDecodeError(`${what}.epoch must be a non-negative safe integer`);
  }
  const seen = json['seen'];
  if (!Array.isArray(seen)) throw new CrdtDecodeError(`${what}.seen must be an array`);
  if (seen.length > MAX_PRUNING_SEEN) {
    throw new CrdtDecodeError(`${what}.seen has ${seen.length} entries, over the ${MAX_PRUNING_SEEN} limit`);
  }
  for (const replica of seen) assertReplicaId(replica, `${what}.seen`);
  return { kind: 'initialized', owner, epoch, seen: new Set(seen as string[]) };
}

function assertReplicaId(value: unknown, what: string): asserts value is ReplicaId {
  assertString(value, what);
  if (value.length === 0 || value.length > MAX_PRUNING_REPLICA_ID_LENGTH) {
    throw new CrdtDecodeError(`${what} must be 1..${MAX_PRUNING_REPLICA_ID_LENGTH} characters`);
  }
  if (value === '__proto__') throw new CrdtDecodeError(`${what} must not be "__proto__"`);
}
