import { expect, test } from 'bun:test';
import { DistributedDataId, DistributedDataOptions, GCounter, ORSet } from '../../src/crdt/index.js';
import type { DistributedDataHandle } from '../../src/crdt/DistributedData.js';
import { ManualScheduler } from '../../src/testkit/ManualScheduler.js';
import { MultiNodeSpec } from '../../src/testkit/MultiNodeSpec.js';
import { MultiNodeSpecOptions } from '../../src/testkit/MultiNodeSpecOptions.js';
import { converged } from './internal/ClusterBookkeeping.js';

/**
 * #955, second half: a replica restarting at the address it had before must
 * not lose the writes it makes before the first inbound gossip.
 *
 * The replica id used to be `system@host:port`, which survives a restart while
 * the in-memory state does not.  The new run then counted from zero under the
 * old run's id, and the first merge with a peer took the per-replica maximum —
 * the old run's 5 — so the new run's 2 vanished on every node, with no error.
 * The id now names the incarnation, so the new run is a new replica and the
 * two contributions add up.
 *
 * Reproduced on the virtual clock, deterministically: `b` counts 5, the value
 * converges, `b` is restarted at the same address and counts 2 before it has
 * gossiped, and every node has to settle at 7.  On the code before the fix
 * every node settled at 5.
 *
 * The other half of #955 follows: the old run's slot is a replica no member
 * claims any more, so it is folded into a live one — and the 7 has to survive
 * that too.  Short pruning settings keep it inside a few virtual seconds.
 */

const ROLES = ['a', 'b', 'c'];
const GOSSIP_INTERVAL_MS = 100;
const BUDGET_MS = 30_000;

function startSpec(handles: Map<string, DistributedDataHandle>): MultiNodeSpec {
  const options = MultiNodeSpecOptions.create()
    .withRoles(ROLES)
    .withFailureDetector({ heartbeatIntervalMs: 200, unreachableAfterMs: 1_000, downAfterMs: 2_000 })
    .withFailureDetectorAutoDown(false)
    .withGossipIntervalMs(GOSSIP_INTERVAL_MS)
    .withScheduler(new ManualScheduler())
    // `restart` re-runs the setup, so the restarted run gets a replicator of its own.
    .withNodeSetup((role, system, cluster) => {
      const distributedDataOptions = DistributedDataOptions.create()
        .withGossipInterval(GOSSIP_INTERVAL_MS)
        .withPruningInterval(200)
        .withMaxPruningDissemination(500);
      handles.set(role, system.extension(DistributedDataId).start(cluster, distributedDataOptions));
    });
  return new MultiNodeSpec(options);
}

/**
 * Wait for `holds` and report the values either way: a restart that loses
 * writes settles at a wrong value rather than never settling, so the
 * assertion after the wait is what names it.
 */
async function settle(spec: MultiNodeSpec, holds: () => boolean, description: string): Promise<void> {
  try {
    await spec.advanceUntil(holds, { budgetMs: BUDGET_MS, description });
  } catch {
    // The expectation that follows says what the values are.
  }
}

test('GCounter increments survive a restart of the incrementing node at the same address', async () => {
  const handles = new Map<string, DistributedDataHandle>();
  const spec = startSpec(handles);
  const valueOn = (role: string): number => handles.get(role)!.get<GCounter>('hits')?.value() ?? 0;
  try {
    await spec.start();
    await spec.advanceUntil(() => converged(spec, ROLES), { budgetMs: BUDGET_MS, description: 'three members up' });
    const before = handles.get('b')!;
    before.update<GCounter>('hits', GCounter.empty, (counter) => counter.increment(before.selfReplicaId(), 5));
    await settle(spec, () => ROLES.every((role) => valueOn(role) === 5), 'every node at 5');
    expect(ROLES.map(valueOn)).toEqual([5, 5, 5]);

    await spec.restart('b');
    const after = handles.get('b')!;
    // A different replica, though the address is the same.
    expect(after.selfReplicaId()).not.toBe(before.selfReplicaId());
    after.update<GCounter>('hits', GCounter.empty, (counter) => counter.increment(after.selfReplicaId(), 2));
    await spec.advanceUntil(() => converged(spec, ROLES), { budgetMs: BUDGET_MS, description: 'the new run is up everywhere' });
    await settle(spec, () => ROLES.every((role) => valueOn(role) === 7), 'every node at 7');
    expect(ROLES.map(valueOn)).toEqual([7, 7, 7]);

    // The old run's slot is folded away on every node, and the total stays.
    const holdsOldRun = (role: string): boolean =>
      handles.get(role)!.get<GCounter>('hits')?.replicaIds().has(before.selfReplicaId()) ?? false;
    await settle(spec, () => ROLES.every((role) => !holdsOldRun(role)), 'no node holds the old run');
    expect(ROLES.map(holdsOldRun)).toEqual([false, false, false]);
    expect(ROLES.map(valueOn)).toEqual([7, 7, 7]);
  } finally {
    await spec.stop();
  }
}, 61_000);

test('an ORSet add by a node restarted at the same address is still present after the next merge', async () => {
  const handles = new Map<string, DistributedDataHandle>();
  const spec = startSpec(handles);
  const hasOn = (role: string, element: string): boolean => handles.get(role)!.get<ORSet<string>>('cart')?.has(element) ?? false;
  try {
    await spec.start();
    await spec.advanceUntil(() => converged(spec, ROLES), { budgetMs: BUDGET_MS, description: 'three members up' });
    const before = handles.get('b')!;
    before.update<ORSet<string>>(
      'cart',
      () => ORSet.empty<string>(),
      (set) => set.add(before.selfReplicaId(), 'apple'),
    );
    await settle(spec, () => ROLES.every((role) => hasOn(role, 'apple')), 'every node holds the apple');
    before.update<ORSet<string>>(
      'cart',
      () => ORSet.empty<string>(),
      (set) => set.remove('apple'),
    );
    await settle(spec, () => ROLES.every((role) => !hasOn(role, 'apple')), 'every node removed the apple');
    expect(ROLES.map((role) => hasOn(role, 'apple'))).toEqual([false, false, false]);

    await spec.restart('b');
    const after = handles.get('b')!;
    after.update<ORSet<string>>(
      'cart',
      () => ORSet.empty<string>(),
      (set) => set.add(after.selfReplicaId(), 'apple'),
    );
    await spec.advanceUntil(() => converged(spec, ROLES), { budgetMs: BUDGET_MS, description: 'the new run is up everywhere' });
    await settle(spec, () => ROLES.every((role) => hasOn(role, 'apple')), 'every node holds the re-added apple');
    expect(ROLES.map((role) => hasOn(role, 'apple'))).toEqual([true, true, true]);
  } finally {
    await spec.stop();
  }
}, 61_000);
