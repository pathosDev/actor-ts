import type { Member } from '../Member.js';
import type { NodeAddress } from '../NodeAddress.js';
import { addrKey, type ClusterPartitionView } from './DowningProvider.js';

/** A member this node downed, and when. */
type DownedRecord = {
  readonly member: Member;
  readonly downedAt: number;
};

/**
 * The members this node downed, kept so a later decision about the same
 * partition is judged against the denominator the first one was (#1807).
 *
 * The stability window (#839) asks a strategy only once the view has held
 * still for `stable-after`, so a partition detected one peer at a time is
 * normally decided once.  When the two detections are further apart than the
 * window, the first settles on its own: four members, three reachable, the
 * one unreachable peer is downed and tombstoned.  The second detection then
 * sees three members and two reachable — a majority again — and both halves
 * of a 2/2 split survive.
 *
 * What tells the second detection apart from an unrelated failure is when the
 * peer went silent.  A peer that has not been heard from since *before* this
 * node downed someone was already on the other side of the same partition,
 * only not yet detected; the members downed since then belong to that
 * partition's denominator and are put back into the view as unreachable.  A
 * peer heard from after the downing failed independently, and is judged
 * against the cluster as it is now.
 *
 * Putting the members back into the view, rather than teaching each strategy
 * a new field, keeps every bundled and every third-party strategy on the same
 * rule: a decision that names one of them changes nothing, because
 * `applyDowningDecision` skips a member already down.
 */
export class DownedInThisPartition {
  private readonly downed = new Map<string, DownedRecord>();

  /** This node downed `member` at `now`. */
  record(member: Member, now: number): void {
    this.downed.set(addrKey(member), { member, downedAt: now });
  }

  /** Forget records older than `maxAgeMs` — no partition is still being detected that long after. */
  prune(now: number, maxAgeMs: number): void {
    for (const [key, record] of this.downed) {
      if (now - record.downedAt > maxAgeMs) this.downed.delete(key);
    }
  }

  /**
   * `view`, with every member this node downed after one of the currently
   * unreachable peers was last heard from put back as unreachable.
   *
   * `lastSeen` answers when a peer was last heard from, or `undefined` for one
   * never heard from at all, which counts as silent since before any downing.
   */
  widen(view: ClusterPartitionView, lastSeen: (peer: NodeAddress) => number | undefined): ClusterPartitionView {
    if (this.downed.size === 0 || view.unreachable.size === 0) return view;
    let earliestSilence = Number.POSITIVE_INFINITY;
    for (const member of view.allMembers) {
      if (!view.unreachable.has(addrKey(member))) continue;
      earliestSilence = Math.min(earliestSilence, lastSeen(member.address) ?? Number.NEGATIVE_INFINITY);
    }
    const sameEpisode = new Map<string, Member>();
    for (const [key, record] of this.downed) {
      if (record.downedAt >= earliestSilence) sameEpisode.set(key, record.member);
    }
    if (sameEpisode.size === 0) return view;

    const allMembers: Member[] = [];
    const unreachable = new Set(view.unreachable);
    for (const member of view.allMembers) {
      const key = addrKey(member);
      const downed = sameEpisode.get(key);
      if (downed === undefined) {
        allMembers.push(member);
        continue;
      }
      sameEpisode.delete(key);
      // A member that rejoined at the same address since is a new incarnation
      // with its own standing; only the tombstone is put back.
      if (member.status !== 'down' && member.status !== 'removed') {
        allMembers.push(member);
        continue;
      }
      allMembers.push(downed.withStatus('unreachable'));
      unreachable.add(key);
    }
    // A tombstone the cluster has already pruned is still part of the partition.
    for (const [key, downed] of sameEpisode) {
      allMembers.push(downed.withStatus('unreachable'));
      unreachable.add(key);
    }
    return { ...view, allMembers, unreachable };
  }
}
