import type { Crdt, CrdtIdentityFunction, ReplicaId } from './Crdt.js';
import { GCounter, type GCounterJson } from './GCounter.js';
import {
  assertPlainObject,
  safeEntries,
} from './CrdtWireValidation.js';

/**
 * Map of grow-only counters — `Map<K, GCounter>` with a CRDT merge
 * that takes the per-key max across replicas.  The natural fit for
 * "per-tag event count", "per-route hit counter", "per-user
 * impression count" — anything where you want a separate counter per
 * key but don't want to manage one CRDT per dimension by hand.
 *
 *   const m = GCounterMap.empty<string>()
 *     .increment('a', 'page-views', 5)
 *     .increment('a', 'clicks', 1);
 *   m.value('page-views')   // → 5
 *   m.total()                // → 6
 *
 * **Element identity.**  Same JSON-stringify default + `identity`
 * override pattern as `GSet` / `ORSet` — necessary when keys are
 * BigInt, Map, or other types that don't round-trip through
 * `JSON.stringify`.  See `GSet` for the failure modes.
 */

export type GCounterMapOptions<K> = {
  /** Custom identity for non-JSON-serialisable keys.  See class doc. */
  readonly identity?: (k: K) => string;
};

const defaultIdentity = (k: unknown): string => JSON.stringify(k);

export class GCounterMap<K> implements Crdt<GCounterMap<K>> {
  /**
   * `entries` is keyed by `identity(K)`; we store the original `K`
   * alongside the counter so `keys()` returns the user's instances
   * even when a custom identity is in use.
   */
  private constructor(
    private readonly entries: ReadonlyMap<string, { readonly key: K; readonly counter: GCounter }>,
    private readonly identity: (k: K) => string,
  ) {}

  static empty<K>(options: GCounterMapOptions<K> = {}): GCounterMap<K> {
    return new GCounterMap<K>(
      new Map(),
      options.identity ?? (defaultIdentity as (k: K) => string),
    );
  }

  /** Bump the counter under `key` by `delta` (default 1) on `replica`. */
  increment(replica: ReplicaId, key: K, delta: number = 1): GCounterMap<K> {
    if (delta < 0) throw new Error(`GCounterMap.increment requires delta >= 0, got ${delta}`);
    if (!Number.isFinite(delta)) throw new Error('GCounterMap.increment requires ours finite delta');
    const id = this.identity(key);
    const next = new Map(this.entries);
    const existing = next.get(id);
    const counter = (existing?.counter ?? GCounter.empty()).increment(replica, delta);
    next.set(id, { key: existing?.key ?? key, counter });
    return new GCounterMap<K>(next, this.identity);
  }

  /** Read the counter under `key`, or `0` if it doesn't exist. */
  value(key: K): number {
    return this.entries.get(this.identity(key))?.counter.value() ?? 0;
  }

  /** Sum across every key. */
  total(): number {
    let total = 0;
    for (const { counter } of this.entries.values()) total += counter.value();
    return total;
  }

  /** Snapshot of all keys currently tracked. */
  keys(): ReadonlyArray<K> {
    return Array.from(this.entries.values(), (e) => e.key);
  }

  /** Snapshot of `[key, value]` pairs. */
  pairs(): ReadonlyArray<readonly [K, number]> {
    return Array.from(this.entries.values(), (e) => [e.key, e.counter.value()] as const);
  }

  has(key: K): boolean { return this.entries.has(this.identity(key)); }

  /** @see {@link Crdt.customIdentity} */
  customIdentity(): CrdtIdentityFunction | undefined {
    return this.identity === defaultIdentity ? undefined : this.identity;
  }

  get size(): number { return this.entries.size; }

  merge(other: GCounterMap<K>): GCounterMap<K> {
    const next = new Map(this.entries);
    for (const [id, entry] of other.entries) {
      const ours = next.get(id);
      if (!ours) { next.set(id, entry); continue; }
      next.set(id, {
        key: ours.key,
        counter: ours.counter.merge(entry.counter),
      });
    }
    return new GCounterMap<K>(next, this.identity);
  }

  /** @see {@link Crdt.replicaIds} — every slot of every key's counter. */
  replicaIds(): ReadonlySet<ReplicaId> {
    const out = new Set<ReplicaId>();
    for (const { counter } of this.entries.values()) for (const replica of counter.replicaIds()) out.add(replica);
    return out;
  }

  /** Per key, so every {@link value} and the {@link total} are unchanged.  @see {@link Crdt.prune} */
  prune(removed: ReplicaId, into: ReplicaId): GCounterMap<K> {
    return this.mapCounters((counter) => counter.prune(removed, into));
  }

  /** @see {@link Crdt.pruningCleanup} */
  pruningCleanup(removed: ReplicaId): GCounterMap<K> {
    return this.mapCounters((counter) => counter.pruningCleanup(removed));
  }

  private mapCounters(transform: (counter: GCounter) => GCounter): GCounterMap<K> {
    const next = new Map<string, { readonly key: K; readonly counter: GCounter }>();
    for (const [id, entry] of this.entries) next.set(id, { key: entry.key, counter: transform(entry.counter) });
    return new GCounterMap<K>(next, this.identity);
  }

  toJSON(): GCounterMapJson {
    // `Object.fromEntries`, not assignment: entry ids are identity-function output,
    // so a custom identity can yield `__proto__`, which an assignment feeds to
    // the inherited setter instead of storing — the entry then leaves the
    // replica's state invisibly on the way out (#767).
    return {
      kind: 'GCounterMap',
      counters: Object.fromEntries(
        Array.from(this.entries, ([id, entry]) => [id, entry.counter.toJSON()] as const),
      ),
      keyValues: Object.fromEntries(
        Array.from(this.entries, ([id, entry]) => [id, JSON.stringify(entry.key)] as const),
      ),
    };
  }

  /**
   * Rebuild a map from its wire shape, filing each entry under the caller's
   * identity rather than the sender's.  See `ORSet.fromJSON` for why the
   * re-key is what #766 needed and forwarding the option alone was not; here
   * two ids that collapse onto one key merge their counters, which is the
   * same join `merge` would have produced had both arrived separately.
   */
  static fromJSON<K>(
    json: GCounterMapJson, options: GCounterMapOptions<K> = {},
  ): GCounterMap<K> {
    if (json.kind !== 'GCounterMap') {
      throw new Error(`GCounterMap.fromJSON: unexpected kind ${json.kind}`);
    }
    const custom = options.identity;
    const identity = custom ?? (defaultIdentity as (k: K) => string);
    assertPlainObject(json.counters, 'GCounterMap.counters');
    const entries = new Map<string, { key: K; counter: GCounter }>();
    for (const [wireId, counterJson] of safeEntries(json.counters, 'GCounterMap.counters')) {
      const raw = json.keyValues?.[wireId];
      const key = raw !== undefined ? (JSON.parse(raw) as K) : (JSON.parse(wireId) as K);
      // Shape-check before handing it on: `GCounter.fromJSON` reads `.kind`
      // off it, which throws a bare TypeError on `null` rather than the
      // decode error the caller can act on.
      assertPlainObject(counterJson, `GCounterMap.counters['${wireId}']`);
      const counter = GCounter.fromJSON(counterJson as unknown as GCounterJson);
      const id = custom === undefined ? wireId : custom(key);
      const existing = entries.get(id);
      entries.set(id, existing === undefined
        ? { key, counter }
        : { key: existing.key, counter: existing.counter.merge(counter) });
    }
    return new GCounterMap<K>(entries, identity);
  }

  equals(other: GCounterMap<K>): boolean {
    if (this.entries.size !== other.entries.size) return false;
    for (const [id, entry] of this.entries) {
      const otherEntry = other.entries.get(id);
      if (!otherEntry) return false;
      if (!entry.counter.equals(otherEntry.counter)) return false;
    }
    return true;
  }
}

export type GCounterMapJson = {
  readonly kind: 'GCounterMap';
  /** Per-key counter state, keyed by identity-function output. */
  readonly counters: Record<string, GCounterJson>;
  /** Per-key JSON-stringified original key.  Optional for backwards
   *  compat — when missing, `JSON.parse(identity-string)` is used. */
  readonly keyValues?: Record<string, string>;
};
