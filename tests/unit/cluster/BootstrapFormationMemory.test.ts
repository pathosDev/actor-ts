/**
 * #1549 — formation memory: a node that has been a member does not found a
 * second cluster when it later finds nobody to join.
 *
 * `new-cluster-enabled = off` (#860, its own suite) stops founding once a
 * deployment remembered to set it.  These cases cover the guard that needs no
 * one to remember: the node's own record in a `DurableStateStore`.  Each
 * "restart" is a new system over the same store, which is what a pod restart
 * with its volume looks like.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { ActorSystem } from '../../../src/ActorSystem.js';
import { ClusterFormed, type ClusterEvent } from '../../../src/cluster/ClusterEvents.js';
import { bootstrapCluster, type BootstrappedCluster } from '../../../src/cluster/ClusterBootstrap.js';
import {
  ClusterBootstrapOptions,
  DEFAULT_ALLOW_NEW_CLUSTER,
  readClusterBootstrapDiscoveryFromConfig,
  type ClusterBootstrapOptionsBuilder,
} from '../../../src/cluster/ClusterBootstrapOptions.js';
import {
  FormationMemory,
  formationPersistenceId,
  NewClusterRefusedError,
  type FormationRecord,
} from '../../../src/cluster/bootstrap/FormationMemory.js';
import { NodeAddress } from '../../../src/cluster/NodeAddress.js';
import { InMemoryTransport } from '../../../src/cluster/Transport.js';
import { Config } from '../../../src/config/Config.js';
import { ConfigKeys } from '../../../src/config/ConfigKeys.js';
import type { SeedProvider } from '../../../src/discovery/index.js';
import type { DurableStateRecord, DurableStateStore } from '../../../src/persistence/DurableStateStore.js';
import type { Option } from '../../../src/util/Option.js';
import { InMemoryDurableStateStore } from '../../../src/persistence/durable-state-stores/InMemoryDurableStateStore.js';
import { awaitCondition } from '../../util/AwaitCondition.js';
import { expectExactOptions } from '../../util/ExactOptions.js';
import { RecordingLogger } from '../../util/RecordingLogger.js';

const ALLOW_KEY = ConfigKeys.cluster.bootstrap.allowNewCluster;
const NOBODY: SeedProvider = { lookup: async () => [] };
const HOST = '127.0.0.1';

const BOOTSTRAP_VARIABLES = [
  'CLUSTER_HOST',
  'POD_IP',
  'HOSTNAME',
  'CLUSTER_PORT',
  'CLUSTER_SEEDS',
  'CLUSTER_SERVICE_NAME',
  'CLUSTER_NAMESPACE',
  'KUBERNETES_SERVICE_HOST',
] as const;
const savedVariables = new Map<string, string | undefined>();
const started: ActorSystem[] = [];

beforeEach(() => {
  for (const name of BOOTSTRAP_VARIABLES) {
    savedVariables.set(name, process.env[name]);
    delete process.env[name];
  }
});

afterEach(async () => {
  for (const system of started.splice(0, started.length)) {
    try {
      await system.terminate();
    } catch {
      /* teardown is best-effort */
    }
  }
  for (const [name, value] of savedVariables) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedVariables.clear();
});

function node(
  name: string,
  port: number,
  store: DurableStateStore | null,
  log = new RecordingLogger(),
): ClusterBootstrapOptionsBuilder {
  return ClusterBootstrapOptions.create(name)
    .withHost(HOST)
    .withPort(port)
    .withTransport(new InMemoryTransport(new NodeAddress(name, HOST, port)))
    .withAwaitReady(false)
    .withReceptionist(false)
    .withShutdownOnSignals(false)
    .withFormationMemory(store)
    .withLogger(log);
}

async function bootstrap(options: ClusterBootstrapOptionsBuilder): Promise<BootstrappedCluster> {
  const bootstrapped = await bootstrapCluster(options);
  started.push(bootstrapped.system);
  return bootstrapped;
}

async function stored(store: DurableStateStore, systemName: string): Promise<FormationRecord | null> {
  const loaded = await store.load<FormationRecord>(formationPersistenceId(systemName));
  return loaded.isSome() ? loaded.value.state : null;
}

async function awaitRecord(store: DurableStateStore, systemName: string, epoch: number): Promise<FormationRecord> {
  let record: FormationRecord | null = null;
  await awaitCondition(
    async () => {
      record = await stored(store, systemName);
      return record !== null && record.epoch === epoch;
    },
    { timeoutMs: 3_000, label: `the formation record reached epoch ${epoch}` },
  );
  return record!;
}

async function refusalOf(options: ClusterBootstrapOptionsBuilder): Promise<unknown> {
  try {
    started.push((await bootstrapCluster(options)).system);
  } catch (error) {
    return error;
  }
  return undefined;
}

/** A store whose writes wait until the test lets them through. */
class GatedStore implements DurableStateStore {
  private readonly inner = new InMemoryDurableStateStore();
  private release: () => void = () => {};
  private readonly gate = new Promise<void>((resolve) => {
    this.release = resolve;
  });

  open(): void {
    this.release();
  }

  async upsert<S>(persistenceId: string, expectedRevision: number, state: S): Promise<DurableStateRecord<S>> {
    await this.gate;
    return this.inner.upsert(persistenceId, expectedRevision, state);
  }

  load<S>(persistenceId: string): Promise<Option<DurableStateRecord<S>>> {
    return this.inner.load<S>(persistenceId);
  }

  delete(persistenceId: string): Promise<void> {
    return this.inner.delete(persistenceId);
  }
}

describe('actor-ts.cluster.bootstrap.allow-new-cluster is read (#1549)', () => {
  test('the key reads through, the shipped default is off', () => {
    expectExactOptions(readClusterBootstrapDiscoveryFromConfig(Config.parseString(`${ALLOW_KEY} = on`)), {
      allowNewCluster: true,
    });
    expect(Config.loadReference().getBoolean(ALLOW_KEY)).toBe(false);
    expect(DEFAULT_ALLOW_NEW_CLUSTER).toBe(false);
  });
});

describe('formation memory (#1549)', () => {
  test('a founder records epoch 1 and announces ClusterFormed', async () => {
    const store = new GatedStore();
    const founder = await bootstrap(node('formation-founder', 58401, store).withDiscovery(NOBODY));
    const seen: ClusterEvent[] = [];
    founder.cluster.subscribe((event) => {
      seen.push(event);
    });
    store.open();

    const record = await awaitRecord(store, 'formation-founder', 1);
    expect(record.formedBy).toBe(`formation-founder@${HOST}:58401`);
    await awaitCondition(() => seen.some((event) => event instanceof ClusterFormed), { label: 'ClusterFormed was published' });
    const formed = seen.find((event) => event instanceof ClusterFormed) as ClusterFormed;
    expect(formed.epoch).toBe(1);
    expect(formed.formedBy.toString()).toBe(`formation-founder@${HOST}:58401`);
  });

  test('a restarted founder that finds nobody refuses, and its system is shut down', async () => {
    const store = new InMemoryDurableStateStore();
    const first = await bootstrap(node('formation-restart', 58402, store).withDiscovery(NOBODY));
    await awaitRecord(store, 'formation-restart', 1);
    await first.system.terminate();

    const log = new RecordingLogger();
    const refusal = await refusalOf(node('formation-restart', 58402, store, log).withDiscovery(NOBODY));
    expect(refusal).toBeInstanceOf(NewClusterRefusedError);
    expect((refusal as NewClusterRefusedError).remembered.epoch).toBe(1);
    expect((refusal as Error).message).toContain(ALLOW_KEY);
    // The guard ended the system: its failed-start line is the last word.
    expect(log.records.some((record) => record.level === 'error')).toBe(true);
    // Nothing was overwritten by the refused start.
    expect((await stored(store, 'formation-restart'))!.epoch).toBe(1);
  });

  test('an explicit seeds: [] is "nobody to join" too', async () => {
    const store = new InMemoryDurableStateStore();
    const first = await bootstrap(node('formation-explicit', 58403, store).withSeeds([]));
    await awaitRecord(store, 'formation-explicit', 1);
    await first.system.terminate();

    expect(await refusalOf(node('formation-explicit', 58403, store).withSeeds([]))).toBeInstanceOf(NewClusterRefusedError);
  });

  test("a seed list naming only this node is nobody to join — the file's list included", async () => {
    // Every node of a deployment often shares one seed list, and the first
    // node's entry names itself: that is not a peer to wait for.
    const store = new InMemoryDurableStateStore();
    const self = `formation-self-seed@${HOST}:58411`;
    const first = await bootstrap(node('formation-self-seed', 58411, store).withDiscovery(NOBODY));
    await awaitRecord(store, 'formation-self-seed', 1);
    await first.system.terminate();

    expect(await refusalOf(node('formation-self-seed', 58411, store).withSeeds([self]))).toBeInstanceOf(NewClusterRefusedError);
    const fileSeeds = Config.parseString(`actor-ts.cluster.seed-nodes = ["${self}"]`);
    const viaFile = node('formation-self-seed', 58411, store).withDiscovery(NOBODY).withConfig(fileSeeds);
    expect(await refusalOf(viaFile)).toBeInstanceOf(NewClusterRefusedError);
  });

  test('allow-new-cluster lets the restart found a new cluster, raises the epoch, and warns', async () => {
    const store = new InMemoryDurableStateStore();
    const first = await bootstrap(node('formation-allowed', 58404, store).withDiscovery(NOBODY));
    await awaitRecord(store, 'formation-allowed', 1);
    await first.system.terminate();

    const log = new RecordingLogger();
    const again = await bootstrap(
      node('formation-allowed', 58404, store, log)
        .withDiscovery(NOBODY)
        .withConfig(Config.parseString(`${ALLOW_KEY} = on`)),
    );
    expect(again.formedNewCluster).toBe(true);
    expect((await awaitRecord(store, 'formation-allowed', 2)).epoch).toBe(2);
    expect(log.records.some((record) => record.level === 'warn' && record.message.includes(ALLOW_KEY))).toBe(true);
  });

  test('no warning about the override while it is off', async () => {
    const log = new RecordingLogger();
    await bootstrap(node('formation-quiet', 58405, new InMemoryDurableStateStore(), log).withDiscovery(NOBODY));
    expect(log.records.some((record) => record.message.includes(ALLOW_KEY))).toBe(false);
  });

  test('a node that only joined remembers the founder, and refuses alone too', async () => {
    const founderStore = new InMemoryDurableStateStore();
    const joinerStore = new InMemoryDurableStateStore();
    const name = 'formation-joiner';
    const founder = await bootstrap(node(name, 58406, founderStore).withDiscovery(NOBODY));
    const joiner = await bootstrap(node(name, 58407, joinerStore).withSeeds([`${name}@${HOST}:58406`]));
    const record = await awaitRecord(joinerStore, name, 0);
    expect(record.formedBy).toBe(`${name}@${HOST}:58406`);
    expect(joiner.formedNewCluster).toBe(false);

    await joiner.system.terminate();
    await founder.system.terminate();
    expect(await refusalOf(node(name, 58407, joinerStore).withDiscovery(NOBODY))).toBeInstanceOf(NewClusterRefusedError);
  });

  test('a former member that finds peers joins them, and never founds', async () => {
    const name = 'formation-rejoin';
    const founder = await bootstrap(node(name, 58408, new InMemoryDurableStateStore()).withDiscovery(NOBODY));
    const store = new InMemoryDurableStateStore();
    const memory = new FormationMemory(store, name);
    await memory.rememberMembership({
      previous: null,
      selfElected: false,
      selfAddress: 'x',
      formedBy: `${name}@${HOST}:58408`,
      now: 1,
    });

    const rejoined = await bootstrap(node(name, 58409, store).withSeeds([`${name}@${HOST}:58408`]));
    await awaitCondition(() => founder.cluster.upMembers().length === 2, { timeoutMs: 3_000, label: 'the former member joined' });
    expect(rejoined.formedNewCluster).toBe(false);
  });

  test('without formation memory a restart founds again — the behaviour before #1549', async () => {
    const first = await bootstrap(node('formation-none', 58410, null).withDiscovery(NOBODY));
    expect(first.formedNewCluster).toBe(true);
    await first.system.terminate();
    const again = await bootstrap(node('formation-none', 58410, null).withDiscovery(NOBODY));
    expect(again.formedNewCluster).toBe(true);
  });
});
