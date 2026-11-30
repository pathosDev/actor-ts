/**
 * #1755: a store over a client the application handed over never recovered
 * from a failed first open in the same process.  The open's `{ ping: 1 }`
 * makes the driver connect implicitly; when that fails, the driver keeps the
 * closed topology on the client, and every later command fails at once with
 * "Topology is closed" without reaching the server.  Only an explicit
 * `connect()` builds a new one.  The fake below behaves that way.
 */
import { describe, expect, test } from 'bun:test';
import type {
  MongoClientLike,
  MongoCollectionLike,
  MongoDatabaseLike,
  MongoDocument,
} from '../../../../src/persistence/journals/MongoClient.js';
import {
  MongoDurableStateStore,
  MongoDurableStateStoreOptions,
  MongoJournal,
  MongoJournalOptions,
  MongoSnapshotStore,
  MongoSnapshotStoreOptions,
} from '../../../../src/persistence/index.js';
import { FakeMongoClient } from './FakeMongoClient.js';

/**
 * A handed-over client against a deployment that is down until `up` is set.
 * A failed implicit connect leaves the topology closed; `connect()` reopens it.
 */
class FlakyDeploymentClient implements MongoClientLike {
  up = false;
  closedTopology = false;
  connects = 0;
  private readonly inner = new FakeMongoClient();

  async connect(): Promise<unknown> {
    this.connects += 1;
    if (!this.up) throw new Error('connect ECONNREFUSED');
    this.closedTopology = false;
    return this;
  }

  async close(): Promise<void> {}

  db(name?: string): MongoDatabaseLike {
    const database = this.inner.db(name);
    return {
      collection: <TDocument extends MongoDocument = MongoDocument>(collectionName: string): MongoCollectionLike<TDocument> =>
        database.collection<TDocument>(collectionName),
      command: async (_command: MongoDocument): Promise<MongoDocument> => {
        if (this.closedTopology) throw new Error('Topology is closed');
        if (!this.up) {
          this.closedTopology = true;
          throw new Error('read ECONNRESET');
        }
        return { ok: 1 };
      },
    };
  }
}

describe('a store over a handed-over client recovers once the deployment is back (#1755)', () => {
  test('the open after a failed one reaches the deployment again', async () => {
    const client = new FlakyDeploymentClient();
    const journal = new MongoJournal(MongoJournalOptions.create().withClient(client).withAutoCreateIndexes(false));

    await expect(journal.start()).rejects.toThrow(/ECONNRESET/);
    client.up = true;
    await journal.start();
    expect(client.connects).toBe(1);
    await journal.close();
  });

  test('a sibling store over the same client recovers too, though its own first open is the one after the failure', async () => {
    const client = new FlakyDeploymentClient();
    const journal = new MongoJournal(MongoJournalOptions.create().withClient(client).withAutoCreateIndexes(false));
    const snapshots = new MongoSnapshotStore(MongoSnapshotStoreOptions.create().withClient(client).withAutoCreateIndexes(false));
    // The durable-state store creates no index, so it has no switch for it.
    const state = new MongoDurableStateStore(MongoDurableStateStoreOptions.create().withClient(client));

    await expect(journal.start()).rejects.toThrow(/ECONNRESET/);
    client.up = true;
    await snapshots.start();
    await state.start();
    await journal.start();
    await journal.close();
    await snapshots.close();
    await state.close();
  });

  test('a client whose opens succeed is never connected by a store — the caller owns it', async () => {
    const client = new FlakyDeploymentClient();
    client.up = true;
    const journal = new MongoJournal(MongoJournalOptions.create().withClient(client).withAutoCreateIndexes(false));
    await journal.start();
    expect(client.connects).toBe(0);
    await journal.close();
  });
});
