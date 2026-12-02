/**
 * An `ask` through a `RemoteActorRef` to this node's own address gets its
 * reply whichever way the recipient answers (#1582).
 *
 * Such a message travels the transport loopback and is decoded on arrival like
 * any other.  The envelope's sender is rebuilt as a ref back to the ask's
 * path, which a per-path handler answers (#517); a `replyTo` marker inside the
 * body is resolved by the ref decoder instead, against the actor tree, where
 * an ask ref does not live — so it decoded to `Nobody` and the ask timed out.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Actor } from '../../../src/Actor.js';
import type { ActorRef } from '../../../src/ActorRef.js';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { Cluster } from '../../../src/cluster/Cluster.js';
import { ClusterOptions } from '../../../src/cluster/ClusterOptions.js';
import { NodeAddress } from '../../../src/cluster/NodeAddress.js';
import { RemoteActorRef } from '../../../src/cluster/RemoteActorRef.js';
import { InMemoryTransport } from '../../../src/cluster/Transport.js';
import { NoopLogger } from '../../../src/Logger.js';

type ProbeCommand = {
  readonly kind: 'probe';
  readonly via: 'sender' | 'reply-to';
  readonly replyTo: ActorRef<string>;
};

class Probe extends Actor<ProbeCommand> {
  override onReceive(command: ProbeCommand): void {
    if (command.via === 'sender') this.sender.forEach((sender) => sender.tell('via sender'));
    else command.replyTo.tell('via reply-to');
  }
}

let running: { readonly system: ActorSystem; readonly cluster: Cluster } | null = null;

afterEach(async () => {
  if (running === null) return;
  await running.cluster.leave().catch(() => {
    /* best-effort */
  });
  await running.system.terminate().catch(() => {
    /* best-effort */
  });
  running = null;
});

async function loopbackProbe(port: number): Promise<{ readonly cluster: Cluster; readonly viaSelf: ActorRef<ProbeCommand> }> {
  const system = ActorSystem.create('loopback-ask', ActorSystemOptions.create().withLogger(new NoopLogger()));
  const clusterOptions = ClusterOptions.create()
    .withHost('h')
    .withPort(port)
    .withSeeds([])
    .withTransport(new InMemoryTransport(new NodeAddress('loopback-ask', 'h', port)));
  const cluster = await Cluster.join(system, clusterOptions);
  running = { system, cluster };
  system.spawn(Probe, 'probe');
  return { cluster, viaSelf: new RemoteActorRef<ProbeCommand>(cluster.selfAddress, '/user/probe', cluster) };
}

describe('an ask through a ref to this node (#1582)', () => {
  test('is answered through replyTo, as it is through the sender', async () => {
    const { viaSelf } = await loopbackProbe(47_011);

    expect(await viaSelf.ask<string>({ kind: 'probe', via: 'sender' }, 3_000)).toBe('via sender');
    expect(await viaSelf.ask<string>({ kind: 'probe', via: 'reply-to' }, 3_000)).toBe('via reply-to');
  });

  test('leaves nothing registered once the ask has settled', async () => {
    const { cluster, viaSelf } = await loopbackProbe(47_013);
    const outbound = (cluster as unknown as { readonly outboundAskRefs: Map<string, ActorRef> }).outboundAskRefs;

    await viaSelf.ask<string>({ kind: 'probe', via: 'reply-to' }, 3_000);

    expect(outbound.size).toBe(0);
  });
});
