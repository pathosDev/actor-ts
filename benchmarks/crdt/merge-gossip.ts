/**
 * CRDT merge and gossip cost — what DistributedData pays per replica it hears
 * from (#528).
 *
 * Two rows per type and size:
 *
 *   - **merge** — `local.merge(remote)` on two replicas that have diverged:
 *     the pure join, which every gossip round and every write with a
 *     consistency above local runs once per peer state it receives.
 *   - **gossip receipt** — `toJSON()` → `JSON.stringify` → `JSON.parse` →
 *     `decodeCrdt` → `merge`: the remote state crossing a process boundary
 *     and being folded in.  It stands in for the wire path rather than
 *     reproducing it (the transport frames and the delta bookkeeping are left
 *     out), so read it as the CRDT's own share of a gossip message, not as
 *     the whole of one.
 *
 * Sizes are chosen where the per-element work shows: a GCounter over 16 and
 * 256 replicas (its state is one entry per replica that ever incremented),
 * and an ORSet of 100 and 2 000 elements with a tenth of them removed on one
 * side, so the tombstone veto in `merge` has work to do.
 *
 *   bun run benchmarks/crdt/merge-gossip.ts
 */
import { GCounter, ORSet, decodeCrdt, type CrdtJson } from '../../src/crdt/index.js';
import { runGroup, type BenchmarkSpec } from '../lib/harness.js';

type Mergeable<T> = { merge(other: T): T; toJSON(): unknown };

function counters(replicas: number): { local: GCounter; remote: GCounter } {
  let local = GCounter.empty();
  let remote = GCounter.empty();
  for (let index = 0; index < replicas; index++) {
    local = local.increment(`replica-${index}`, index + 1);
    // The remote is ahead on every other replica, so the join has to pick.
    remote = remote.increment(`replica-${index}`, index % 2 === 0 ? index + 5 : 1);
  }
  return { local, remote };
}

function sets(elements: number): { local: ORSet<string>; remote: ORSet<string> } {
  let local = ORSet.empty<string>();
  let remote = ORSet.empty<string>();
  for (let index = 0; index < elements; index++) {
    local = local.add('replica-a', `element-${index}`);
    if (index % 2 === 0) remote = remote.add('replica-b', `element-${index}`);
  }
  // Seen by the remote, then a tenth of it removed there: tombstones to veto.
  remote = remote.merge(local);
  for (let index = 0; index < elements; index += 10) remote = remote.remove(`element-${index}`);
  return { local, remote };
}

function rows<T extends Mergeable<T>>(label: string, local: T, remote: T, iterations: number): BenchmarkSpec[] {
  return [
    {
      name: `${label} · merge`,
      unit: 'merge',
      iterations,
      run: () => {
        local.merge(remote);
      },
    },
    {
      name: `${label} · gossip receipt`,
      unit: 'merge',
      iterations,
      run: () => {
        const received = decodeCrdt(JSON.parse(JSON.stringify(remote.toJSON())) as CrdtJson) as unknown as T;
        local.merge(received);
      },
    },
  ];
}

async function main(): Promise<void> {
  const smallCounter = counters(16);
  const largeCounter = counters(256);
  const smallSet = sets(100);
  const largeSet = sets(2_000);

  await runGroup('crdt · merge and gossip receipt', [
    ...rows('GCounter 16 replicas', smallCounter.local, smallCounter.remote, 20_000),
    ...rows('GCounter 256 replicas', largeCounter.local, largeCounter.remote, 2_000),
    ...rows('ORSet 100 elements', smallSet.local, smallSet.remote, 2_000),
    ...rows('ORSet 2000 elements', largeSet.local, largeSet.remote, 200),
  ]);
}

void main();
