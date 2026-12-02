import type { NodeAddress } from '../cluster/NodeAddress.js';
import type { ReplicaId } from './Crdt.js';

/**
 * Separates the address from the incarnation in a node's replica id.
 *
 * `#` rather than anything `NodeAddress` could render itself: a system name,
 * a host and a port never carry one, so the first `#` in an id is the boundary
 * — whatever an `ORSet` appends after its own `#` to make a tag never reaches
 * a replica id.
 */
const INCARNATION_SEPARATOR = '#';

/**
 * The replica id DistributedData writes under for the process at `address`:
 * `system@host:port#<incarnation>` (#955).
 *
 * **Why the incarnation is in it.**  The address survives a restart; the
 * in-memory state of the replica does not.  An id that was only the address
 * made the new run count from zero under the old run's name, and the first
 * merge with a peer took the per-replica maximum — the old run's count — so
 * every write the new run made below it vanished on every node, with nothing
 * logged.  Naming the incarnation makes the new run a new replica: the two
 * contributions add up, and the old one is pruned once its run has left the
 * cluster (see `DistributedData`'s pruning).
 *
 * An address without an incarnation — nothing in this repository builds a
 * `selfAddress` without one since #940 — gives the bare address, which is
 * what every id was before, and is never pruned.
 */
export function replicaIdOf(address: NodeAddress): ReplicaId {
  const base = address.toString();
  return address.incarnation === undefined ? base : `${base}${INCARNATION_SEPARATOR}${address.incarnation}`;
}

/**
 * The incarnation a node-shaped replica id names, or `undefined` for any id of
 * another shape — a bare address, or a string the application chose.
 *
 * Only an id this answers for can be pruned, and that is the safety argument
 * for pruning at all: an incarnation is minted per process and never reused,
 * so once no member holds it no process will ever write under it again.  An
 * id without one can always be written again — by a process restarted at the
 * same address, or by whatever the application keys it on — and pruning it
 * would drop that later write.
 */
export function incarnationOfReplicaId(replica: ReplicaId): string | undefined {
  const at = replica.indexOf('@');
  if (at <= 0) return undefined;
  const separator = replica.indexOf(INCARNATION_SEPARATOR, at);
  if (separator < 0) return undefined;
  const address = replica.slice(0, separator);
  // `system@host:port` — a port after the last colon, so an application id
  // that merely contains an `@` and a `#` is not taken for a node's.
  const colon = address.lastIndexOf(':');
  if (colon <= at || !/^[0-9]+$/.test(address.slice(colon + 1))) return undefined;
  const incarnation = replica.slice(separator + 1);
  return incarnation.length > 0 ? incarnation : undefined;
}
