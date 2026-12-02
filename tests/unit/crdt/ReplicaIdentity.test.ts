import { describe, expect, test } from 'bun:test';
import { NodeAddress } from '../../../src/cluster/NodeAddress.js';
import { incarnationOfReplicaId, replicaIdOf } from '../../../src/crdt/ReplicaIdentity.js';

/**
 * #955: the replica id names the process, not only the address — and only an
 * id that names a process is ever pruned.
 */
describe('replicaIdOf', () => {
  test('names the incarnation after the address', () => {
    const address = new NodeAddress('app', '10.0.0.5', 2552, 'run-1');
    expect(replicaIdOf(address)).toBe('app@10.0.0.5:2552#run-1');
  });

  test('two runs at one address are two replicas', () => {
    const first = new NodeAddress('app', '10.0.0.5', 2552, NodeAddress.mintIncarnation());
    const second = new NodeAddress('app', '10.0.0.5', 2552, NodeAddress.mintIncarnation());
    expect(first.equals(second)).toBe(true);
    expect(replicaIdOf(first)).not.toBe(replicaIdOf(second));
  });

  test('an address without an incarnation gives the bare address', () => {
    expect(replicaIdOf(new NodeAddress('app', 'h', 1))).toBe('app@h:1');
  });
});

describe('incarnationOfReplicaId', () => {
  test('reads back the incarnation replicaIdOf wrote', () => {
    const incarnation = NodeAddress.mintIncarnation();
    expect(incarnationOfReplicaId(replicaIdOf(new NodeAddress('app', 'h', 7, incarnation)))).toBe(incarnation);
  });

  test.each([
    ['a bare address', 'app@h:2552'],
    ['an application id', 'alice'],
    ['an application id with an @ and a #', 'alice@example.com#3'],
    ['an empty incarnation', 'app@h:2552#'],
    ['an ORSet-like id without a port', 'node-a#1'],
    ['an empty string', ''],
  ])('answers undefined for %s, which is therefore never pruned', (_name, replica) => {
    expect(incarnationOfReplicaId(replica)).toBeUndefined();
  });
});
