import { addrKey, type ClusterPartitionView, type DowningDecision, type DowningProvider } from './DowningProvider.js';
import type { Member } from '../Member.js';
import { LeaseMajorityOptionsValidator } from './LeaseMajorityOptions.js';
import type { LeaseMajorityOptions, LeaseMajorityOptionsType } from './LeaseMajorityOptions.js';

/**
 * Split-brain resolver that uses an external `Lease` to break ties
 * when the cluster splits into equal-sized partitions — the case
 * where membership-only strategies (KeepOldest, KeepReferee,
 * KeepMajority) cannot make a deterministic call.
 *
 * Algorithm per partition observation (one side of the split):
 *
 *   1. Run the standard `KeepMajority` math.
 *      - Reachable side has strict majority → down the unreachable side.
 *      - Reachable side is the strict minority → down ourselves
 *        (and every reachable peer on this side).
 *   2. Equal-size partition (or insufficient info) → this side's
 *      arbiter (its lowest-addressed reachable `up` member) starts
 *      `lease.acquire()`.  Return no decision while the acquire is
 *      pending so the cluster waits.  Every other member of the side
 *      returns no decision and never touches the lease (#1824).
 *   3. When acquire resolves:
 *      - `true` → we are the surviving side.  Down the unreachable side.
 *      - `false` → some other side won.  Down our own side.
 *
 * **One arbiter per side (#1824)**
 *
 * Each node owns its own lease instance — config builds it owned by the node's
 * address and incarnation — so a side whose members all acquired had at most
 * one winner, and every side-mate of the winner lost and downed its own side,
 * the winner included: an even split left one node standing, not one side.
 * The side-mates now learn the arbiter's verdict from the membership instead —
 * see {@link isArbiterOfThisSide}.  The #1660 tie below covers the arbiter's
 * own survival; a side-mate's rests on reaching the arbiter, and when the
 * arbiter takes itself out the side-mate arbitrates afresh.
 *
 * The `decide()` interface stays sync (the rest of the resolver
 * pipeline is sync).  Async work happens off-band — this strategy
 * is **stateful**: the first equal-size observation kicks off the
 * acquire; subsequent ticks read the cached result.
 *
 * Selected from configuration (`active-strategy = lease-majority`), it is
 * built at its first decision, with a lease from `actor-ts.coordination
 * .lease` owned by the address that decision carries — `readDowningFromConfig`
 * does the wrapping, because `Cluster.join` builds the provider before that
 * address exists (#1454).  Constructed in code it takes the lease it is given,
 * as it always has.
 *
 * **Lease unavailable** (network problem reaching the K8s API):
 * `acquire()` rejects → strategy stays in pending state and returns
 * an empty decision.  Better to wait than to risk both sides
 * surviving.
 *
 * **Abandoned acquire (#142 split-brain hardening)**
 *
 * An acquire is *abandoned* when it is still on the wire but its
 * result is no longer wanted — either it hasn't resolved by
 * `acquireTimeoutMs`, or the partition view moved on under it (a
 * heal or a different unreachable set, i.e. `reset()`).  The second
 * is the likelier of the two: the acquire budget is 5 s by default,
 * and a membership change inside that window needs no stall at all.
 * Both go through the same defence-in-depth logic:
 *
 *   - **Epoch invalidation** — every kickoff captures a monotonic
 *     `acquireEpoch`.  Abandoning bumps the epoch, so a
 *     late-arriving result from the abandoned attempt is dropped
 *     (it can't write a stale `decision`).
 *   - **Release-on-abandon** — an acquire the client walked away
 *     from but that succeeded on the server leaves the lease record
 *     claimed with nobody observing the win, and the backend then
 *     renews it forever.  So the abandoned attempt is *tracked*, and
 *     when it finally reports back a win, `lease.release()` undoes
 *     it.  The release deliberately does not fire at abandon time
 *     (#600): the backend has not taken the lease yet at that point,
 *     and `Lease.release()` is contractually a no-op when not held,
 *     so a release fired there could never undo anything.
 *   - **No overlapping attempts** — while an abandoned acquire is
 *     unresolved, `decide()` stays in the waiting state instead of
 *     kicking off a fresh one.  A fresh attempt racing the undo is
 *     the one way this cleanup could cause harm: the same owner
 *     re-acquires cleanly, writes `decision=surviveSet`, and the
 *     late release then deletes the record the strategy is actively
 *     claiming — a split-brain introduced by the fix.
 *   - **Fail-safe on release failure** — if the abandoning release
 *     itself rejects, the lease state is now ambiguous (we may or
 *     may not hold it; we can't tell).  The strategy enters
 *     fail-safe: every subsequent `decide()` for the same partition
 *     view returns an empty decision, refusing to claim majority
 *     until the partition heals (which resets the fail-safe flag).
 *
 * **Re-validated win (#937)**
 *
 * A won arbitration is only true for as long as the lease behind it is.
 * The cached `surviveSet` can be asked for again long after it was
 * computed — `Cluster` consults the strategy every failure-detector tick
 * once its stability window opens, and its view moves on things this
 * strategy's fingerprint ignores — and a holder that stalled past the
 * TTL in between has had the lease taken by the other side, which is now
 * downing *this* one.  Replaying the cached "down them" is how both
 * halves came to act as the survivor.  So a cached win is returned only
 * while `lease.checkAlive()` says the lease is still held; otherwise it
 * is dropped and arbitrated afresh.  The fresh acquire loses if the
 * other side holds the lease now, and wins it back if nobody took it.  A
 * lost arbitration is not re-asked — it does not rest on the lease.
 *
 * An acquire that takes longer than the lease's TTL can therefore never
 * produce a usable win: the strategy keeps arbitrating and returns no
 * decision, which is the same conservative posture as a pending acquire.
 *
 * **Applied win (#1660)**
 *
 * Re-validation covers a win that is asked for again; it cannot cover one
 * that was applied, because `Cluster` stops asking then.  So once `decide`
 * has handed a win out, the strategy watches the lease's `onLost`, and a
 * loss downs this node through the binding `Cluster` passes to
 * {@link bindSelfDown} — see {@link onLeaseLost}.
 *
 * **Fencing tokens (optional)**
 *
 * If the underlying `Lease` implements `acquireWithToken()` (K8s
 * Lease's `resourceVersion`, Redis SETNX with counter, etc.), the
 * strategy uses it instead of plain `acquire()`.  The token isn't
 * inspected at decide-time — the local epoch is the source of
 * truth for "is this result still valid?" — but having the token
 * means tighter integration with the underlying lease's native
 * fencing primitive (e.g. release-with-token semantics, when
 * future work adds them).
 */
export class LeaseMajority implements DowningProvider {
  /** Cached decision once acquire has resolved.  Cleared on a fresh
   *  partition view so a new split triggers a new acquire. */
  private decision: DowningDecision | null = null;

  /**
   * True when {@link decision} is a won arbitration — the one cached answer
   * that holds only for as long as the lease does (#937).  Set wherever
   * `decision` is, so a cached answer never carries a stale flag.
   */
  private decisionRestsOnLease = false;

  /** True while an `acquire()` is in flight. */
  private acquiring = false;

  /** Fingerprint of the partition view we last evaluated.  Used to
   *  detect a *new* split (different unreachable set) so we restart
   *  the acquire flow. */
  private lastFingerprint: string | null = null;

  /** Wall-clock deadline of the in-flight acquire — used to recover
   *  if `acquire()` hangs longer than the user's budget. */
  private acquireDeadline = 0;

  /**
   * Monotonic counter incremented on every acquire kickoff AND on
   * every timeout / reset.  `runAcquire` captures the epoch at start
   * and drops its result if the epoch has moved on by the time it
   * resolves — that's the core of #142's stale-acquire protection.
   */
  private acquireEpoch = 0;

  /**
   * Set when an abandoning `release()` itself failed.  The lease's
   * holder identity is now ambiguous and we MUST NOT claim majority
   * until the partition heals (which clears the flag).  See #142.
   */
  private failSafe = false;

  /**
   * Epoch of an acquire we stopped watching — because it blew its
   * deadline, or because a `reset()` (partition heal / changed partition
   * view) retired its epoch — until it reports back.  Non-null means an
   * attempt is still in flight with nobody accepting its result — a win
   * has to be released before any fresh attempt may start, so `decide()`
   * waits.  Survives `reset()` on purpose: a partition healing does not
   * make the outstanding ownership go away.  See #600.
   *
   * It clears however the attempt reports — won, lost or rejected — so
   * the wait lasts exactly as long as the backend takes to settle.  A
   * backend whose `acquire()` never settles at all would leave the
   * strategy waiting, which is the same conservative posture it already
   * takes while an acquire is pending; `KubernetesLease` caps its own
   * requests (`k8sApi`'s 10 s socket timeout) so it always settles.
   */
  private abandonedAcquireEpoch: number | null = null;

  /** Set once by {@link shutdown}; every decision after it is the empty one. */
  private stopped = false;

  /**
   * True from the moment {@link decide} hands out a won arbitration until the
   * lease behind it is lost or the strategy is shut down (#1660).
   *
   * Handing it out is what makes it matter: `Cluster` applies whatever
   * `decide` returns, tombstoning the other side, and then stops asking about
   * that partition — the next view has nobody unreachable, so {@link reset}
   * runs and nothing here consults the lease again.  This flag is what keeps
   * the survival that decision granted tied to the lease after that.  It
   * survives `reset()` on purpose, for exactly that reason.
   */
  private survivalRestsOnLease = false;

  /** How `Cluster` takes this node out between decisions — see {@link bindSelfDown}. */
  private downSelf: ((reason: string) => void) | null = null;

  /** Unsubscribes {@link onLeaseLost} from the lease; called by {@link shutdown}. */
  private readonly stopWatchingLease: () => void;

  private readonly options: LeaseMajorityOptionsType;

  constructor(options: LeaseMajorityOptions) {
    this.options = options as LeaseMajorityOptionsType;
    new LeaseMajorityOptionsValidator().validate(this.options);
    this.stopWatchingLease = this.options.lease.onLost((reason) => this.onLeaseLost(reason));
  }

  bindSelfDown(downSelf: (reason: string) => void): void {
    this.downSelf = downSelf;
  }

  decide(view: ClusterPartitionView): DowningDecision {
    if (this.stopped) return new Set();
    const candidates = view.allMembers.filter(
      (m) =>
        (m.status === 'up' || m.status === 'leaving' || m.status === 'unreachable')
        && (!this.options.role || m.hasRole(this.options.role)),
    );
    if (candidates.length === 0) return new Set();

    const reachable = candidates.filter((m) => !view.unreachable.has(addrKey(m)));
    const unreachable = candidates.filter((m) => view.unreachable.has(addrKey(m)));
    const count = candidates.length;
    const needed = Math.floor(count / 2) + 1;
    const fingerprint = this.fingerprintOf(reachable, unreachable);

    // No partition (everyone reachable) → reset state, no decision.
    if (unreachable.length === 0) {
      this.reset();
      return new Set();
    }

    // Partition view changed since last evaluation → drop cached
    // decision so a fresh split triggers a fresh acquire.
    if (fingerprint !== this.lastFingerprint) {
      this.reset();
      this.lastFingerprint = fingerprint;
    }

    // Strict majority — no Lease needed.
    if (reachable.length >= needed) {
      this.decision = new Set(unreachable.map(addrKey));
      this.decisionRestsOnLease = false;
      return this.decision;
    }
    // Strict minority — also no Lease needed.
    if (unreachable.length >= needed) {
      this.decision = new Set(reachable.map(addrKey));
      this.decisionRestsOnLease = false;
      return this.decision;
    }

    // Equal-size partition (or stuck-quorum corner case) — Lease
    // arbitration kicks in.

    // Fail-safe: a prior abandon-release failed and the lease state
    // is ambiguous.  Refuse to claim majority until the partition
    // heals (which clears the flag via reset()).  Refuses to even
    // kick off a fresh acquire — we don't know whether we already
    // hold the lease, so a fresh acquire might "succeed" trivially
    // (same-owner renew) and give us a false win.  #142.
    if (this.failSafe) {
      return new Set();
    }

    if (this.decision !== null) {
      // Cached from a prior tick on this same view.  A won arbitration is
      // returned only while the lease behind it is still held (#937);
      // otherwise it is dropped here and the kickoff below arbitrates afresh.
      if (!this.decisionRestsOnLease) return this.decision;
      if (this.options.lease.checkAlive()) {
        // Handed out from here on, so applied: survival now rests on the lease.
        this.survivalRestsOnLease = true;
        return this.decision;
      }
      this.decision = null;
      this.decisionRestsOnLease = false;
    }

    if (this.acquiring) {
      // Recover if the acquire stalled past its budget.  The Lease
      // implementation is supposed to honour its own retry/timeout
      // options, but defence-in-depth: if it hasn't resolved by the
      // deadline, stop watching it — see #142.
      if (Date.now() > this.acquireDeadline) {
        this.acquiring = false;
        // Remember which attempt we walked away from, then bump the
        // epoch so the late runAcquire bails out before it can touch
        // `this.decision`.  The undo happens where the backend really
        // holds the lease — runAcquire's stale-resolve branch (#600).
        this.abandonedAcquireEpoch = this.acquireEpoch;
        this.acquireEpoch += 1;
      }
      return new Set();
    }

    // An abandoned attempt has not reported back yet.  Wait rather than
    // start a fresh one: until we know whether it took the lease, a new
    // attempt would race the undo, and the same owner re-acquiring is
    // exactly the case where the undo turns destructive (#600).
    if (this.abandonedAcquireEpoch !== null) {
      return new Set();
    }

    // Only this side's arbiter consults the lease; the rest of the side waits
    // for its verdict to reach them through the membership (#1824).
    if (!this.isArbiterOfThisSide(reachable, view)) {
      return new Set();
    }

    const surviveSet = new Set(unreachable.map(addrKey));
    const downSelfSet = new Set(reachable.map(addrKey));

    this.acquiring = true;
    this.acquireDeadline = Date.now() + (this.options.acquireTimeoutMs ?? 5_000);
    this.acquireEpoch += 1;
    const myEpoch = this.acquireEpoch;
    void this.runAcquire(myEpoch, surviveSet, downSelfSet);
    return new Set();
  }

  /**
   * Stop arbitrating and give back the lease this strategy holds (#1454).
   *
   * What a node that leaves owes the members it leaves behind.  A won
   * arbitration keeps the lease, and the backend renews the record until
   * something releases it — {@link decide} never does, because a cached win is
   * only as good as the lease under it (#937).  Without this, a node that left
   * kept the record for as long as its process ran, and a later even split
   * among the members still there found it held by a node that was gone: both
   * halves lost the arbitration and downed themselves.
   *
   * An acquire still on the wire is abandoned the way a changed view abandons
   * one ({@link reset}), so a win it reports after this is undone where it
   * lands (#600).  The release itself is `Lease.release()`, a no-op for a lease
   * that is not held, so a strategy that never arbitrated pays one call.  A
   * release that fails rejects this call; the strategy stays stopped either
   * way, and decides nothing again.
   */
  async shutdown(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.survivalRestsOnLease = false;
    this.stopWatchingLease();
    this.reset();
    await this.options.lease.release();
  }

  /* ------------------------------ internals ------------------------------ */

  /**
   * The lease reported itself lost (#1660).  If a win resting on it was handed
   * out, this node survived the split only because it held the lease, and it
   * cannot tell a lapse nobody noticed from the other side having taken the
   * record and downed this one — which is the case that forks the cluster.
   * So it fails closed: this node downs itself through the binding `Cluster`
   * gave it, once, and the cluster stops rather than splits.
   *
   * The watch lasts until {@link shutdown}, not for a fixed window after the
   * win: the other side can arbitrate as long as any of its members runs and
   * still sees this one unreachable, and this side has no way to learn when
   * that has stopped.  No `down-removal-margin` exists to bound it, and the
   * downed members' tombstone lifetime — a day by default — is no tighter.
   */
  private onLeaseLost(reason: string): void {
    if (this.stopped || !this.survivalRestsOnLease) return;
    this.survivalRestsOnLease = false;
    this.downSelf?.(`the lease behind an applied lease-majority win was lost: ${reason}`);
  }

  /**
   * Run a single acquire attempt, scoped to a captured epoch.  The
   * write to `this.decision` only happens if the epoch is still
   * current at resolve time — that's how we drop stale results
   * from a previously-timed-out attempt.
   */
  private async runAcquire(myEpoch: number, surviveSet: DowningDecision, downSelfSet: DowningDecision): Promise<void> {
    let won: boolean;
    try {
      // Prefer the fencing-token API when the backend implements it.
      // The token isn't inspected here (local epoch is sufficient for
      // stale detection at decide-time), but using the API where
      // available means the underlying lease's native fencing
      // primitive participates in the round-trip — useful for backend-
      // specific consistency checks and a stepping-stone for future
      // release-with-token semantics.
      if (typeof this.options.lease.acquireWithToken === 'function') {
        const result = await this.options.lease.acquireWithToken();
        won = result !== null;
      } else {
        won = await this.options.lease.acquire();
      }
    } catch {
      // Lease backend unreachable — stay pending.  The next decide()
      // call sees `acquiring=false` (we clear it below) and restarts.
      // But only if our epoch is still current; otherwise the timeout
      // path has already moved on and we should not touch shared state.
      if (myEpoch === this.abandonedAcquireEpoch) {
        // The abandoned attempt reported back, as a failure: it never
        // took the lease, so there is nothing to undo.  Lift the block
        // on fresh attempts.
        this.abandonedAcquireEpoch = null;
      }
      if (myEpoch === this.acquireEpoch) {
        this.acquiring = false;
      }
      return;
    }
    // Stale resolve: the defence-in-depth timeout (or a reset()) has
    // already invalidated this attempt.  Drop the result silently —
    // a fresh acquire is either already in flight or will be kicked
    // off on the next decide().  Critical for #142: without this
    // guard a slow `acquire() → true` could write `decision=surviveSet`
    // after the operator considered the attempt abandoned, producing
    // a split-brain where both sides "win".
    if (myEpoch !== this.acquireEpoch) {
      if (myEpoch === this.abandonedAcquireEpoch) {
        await this.runAbandonRelease(won);
      }
      return;
    }
    this.acquiring = false;
    this.decision = won ? surviveSet : downSelfSet;
    this.decisionRestsOnLease = won;
  }

  /**
   * Undo an abandoned acquire, once it has finally reported back.
   *
   * This is where the release belongs (#600).  Firing it from the
   * timeout branch — as the original #142 fix did — could never work:
   * the backend sets its `held` flag only when the network round-trip
   * resolves, and `Lease.release()` is contractually a no-op before
   * then, so the release returned having done nothing while the
   * acquire went on to land, take the lease and start renewing it.
   *
   * If the release itself rejects, the lease state is ambiguous — we
   * may or may not hold it, and we cannot tell — so the strategy
   * enters fail-safe.  That is set unconditionally rather than under
   * an epoch check: a heal that already cleared the flag will clear it
   * again on its next tick, and if a fresh split has appeared instead,
   * refusing to claim majority is the correct posture for a lease we
   * cannot account for.
   */
  private async runAbandonRelease(won: boolean): Promise<void> {
    try {
      // Nothing to undo when the abandoned attempt lost: the backend
      // never took the lease.
      if (won) await this.options.lease.release();
    } catch {
      this.failSafe = true;
    } finally {
      // Cleared last, so `decide()` keeps waiting for the whole
      // duration of the undo rather than racing it with a fresh
      // acquire.
      this.abandonedAcquireEpoch = null;
    }
  }

  /**
   * Whether this node arbitrates an even split for its side (#1824).
   *
   * Every node owns its own lease instance, so if each acquired for itself, at
   * most one node in the cluster would win, and each of its side-mates would
   * lose and down its side — itself and the winner.  So one node per side asks:
   * the lowest-addressed reachable `up` member, the order `KeepOldest` uses,
   * which every node on the side computes alike from the same view.
   *
   * The others never touch the lease and decide nothing, and that is enough:
   * an arbiter that wins tombstones the other side, which reaches them by
   * gossip as a view with nobody unreachable; one that loses leaves, and the
   * `leaving` member is no longer `up`, so the next member in line becomes the
   * arbiter and its acquire loses to the lease the other side holds.  A side
   * where nobody is `up` falls back to its lowest member, so it is never left
   * without an arbiter.
   *
   * Only `up` counts, not a member's address alone, because this strategy's
   * fingerprint is addresses only: the arbiter going to `leaving` does not
   * reset the view, and without the status the next in line would wait on a
   * node that has gone.
   */
  private isArbiterOfThisSide(reachable: readonly Member[], view: ClusterPartitionView): boolean {
    const up = reachable.filter((m) => m.status === 'up');
    const eligible = up.length > 0 ? up : reachable;
    const arbiter = eligible.reduce<Member | null>(
      (lowest, m) => (lowest === null || m.address.compareTo(lowest.address) < 0 ? m : lowest),
      null,
    );
    return arbiter !== null && arbiter.address.equals(view.self);
  }

  private reset(): void {
    this.decision = null;
    this.decisionRestsOnLease = false;
    this.lastFingerprint = null;
    this.failSafe = false;
    // An acquire that is still in flight loses its watcher here exactly as
    // it does on timeout — the epoch bump below makes its result
    // unusable — so it has to be tracked the same way (#600).  Without
    // this the attempt is orphaned: a late win falls through the
    // stale-resolve branch with nothing to match, never gets released, and
    // the backend renews the record forever on a node whose own strategy
    // dropped the result.  On a changed partition view it is worse still,
    // because `decide()` runs on past this point and would start a second
    // acquire alongside the first.
    //
    // `acquiring` implies no attempt is already tracked: `decide()` starts
    // one only while `abandonedAcquireEpoch` is null.
    if (this.acquiring) {
      this.abandonedAcquireEpoch = this.acquireEpoch;
    }
    this.acquiring = false;
    // Otherwise `abandonedAcquireEpoch` is deliberately NOT cleared: an
    // attempt we stopped watching may still take the lease on the wire,
    // and a healed partition does nothing about that.  It clears when that
    // attempt reports back and has been undone.
    // Bump the epoch so any in-flight runAcquire from before the
    // reset drops its result instead of writing to the cleared
    // decision.
    this.acquireEpoch += 1;
  }

  private fingerprintOf(
    reachable: ReadonlyArray<{ address: { toString(): string } }>,
    unreachable: ReadonlyArray<{ address: { toString(): string } }>,
  ): string {
    const reachableKey = reachable
      .map((m) => m.address.toString())
      .sort()
      .join(',');
    const unreachableKey = unreachable
      .map((m) => m.address.toString())
      .sort()
      .join(',');
    return `R[${reachableKey}]|U[${unreachableKey}]`;
  }
}
