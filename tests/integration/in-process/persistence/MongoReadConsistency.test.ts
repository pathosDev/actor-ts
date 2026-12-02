/**
 * #1242: the MongoDB stores read through whatever the connection says.  A
 * URI with `readPreference=secondary` — legal, documented, common — had the
 * recovery-critical reads served by a member that had not applied the newest
 * writes: a truncated replay, or a stale head under a newer snapshot that
 * makes `assertTrustworthySnapshot` accuse the store of tampering.  #736's
 * two failure modes, reached here with no attacker.
 *
 * The stores now open their collections with a read preference and read
 * concern of their own.  The client below stands in for a replica set whose
 * secondary has applied nothing yet: a collection opened without a primary
 * pin reads that secondary.
 */
import { describe, expect, test } from 'bun:test';
import type {
  MongoClientLike,
  MongoCollectionLike,
  MongoCollectionOptions,
  MongoCursorLike,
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

/** A cursor over nothing: what a secondary that has applied no write returns. */
function emptyCursor<TDocument>(): MongoCursorLike<TDocument> {
  const cursor: MongoCursorLike<TDocument> = {
    sort: () => cursor,
    limit: () => cursor,
    skip: () => cursor,
    toArray: async () => [],
  };
  return cursor;
}

/**
 * Writes reach the primary; reads reach a secondary that is behind by every
 * write — unless the collection was opened pinned to the primary.
 */
class LaggingReplicaSet implements MongoClientLike {
  private readonly primary = new FakeMongoClient();
  /** Every `collection()` call the stores made, with the options they passed. */
  readonly opened: Array<{ readonly name: string; readonly options: MongoCollectionOptions | undefined }> = [];

  async connect(): Promise<unknown> {
    return this;
  }
  async close(): Promise<void> {}

  db(name?: string): MongoDatabaseLike {
    const database = this.primary.db(name);
    return {
      collection: <TDocument extends MongoDocument = MongoDocument>(
        collectionName: string,
        options?: MongoCollectionOptions,
      ): MongoCollectionLike<TDocument> => {
        this.opened.push({ name: collectionName, options });
        const onPrimary = database.collection<TDocument>(collectionName);
        if (options?.readPreference === 'primary') return onPrimary;
        return {
          ...bound(onPrimary),
          find: () => emptyCursor<TDocument>(),
          findOne: async () => null,
          distinct: async () => [],
        };
      },
    };
  }
}

/** The collection's methods bound to it, so a spread copy still works. */
function bound<TDocument extends MongoDocument>(collection: MongoCollectionLike<TDocument>): MongoCollectionLike<TDocument> {
  return {
    insertMany: (documents, options) => collection.insertMany(documents, options),
    insertOne: (document) => collection.insertOne(document),
    find: (filter) => collection.find(filter),
    findOne: (filter) => collection.findOne(filter),
    updateOne: (filter, update, options) => collection.updateOne(filter, update, options),
    deleteMany: (filter) => collection.deleteMany(filter),
    deleteOne: (filter) => collection.deleteOne(filter),
    distinct: (field) => collection.distinct(field),
    createIndex: (spec, options) => collection.createIndex(spec, options),
  };
}

describe('the MongoDB stores read recovery state from the primary (#1242)', () => {
  test('a replay sees every acknowledged event, though the connection would read a lagging secondary', async () => {
    const replicaSet = new LaggingReplicaSet();
    const journal = new MongoJournal(MongoJournalOptions.create().withClient(replicaSet));
    await journal.append('account-1', [{ event: { n: 1 } }, { event: { n: 2 } }, { event: { n: 3 } }], 0);

    expect(await journal.highestSeq('account-1')).toBe(3);
    expect((await journal.read<{ n: number }>('account-1', 1)).map((persisted) => persisted.event)).toEqual([
      { n: 1 },
      { n: 2 },
      { n: 3 },
    ]);
    await journal.close();
  });

  test("the newest snapshot and durable state are read back, not the secondary's nothing", async () => {
    const replicaSet = new LaggingReplicaSet();
    const snapshots = new MongoSnapshotStore(MongoSnapshotStoreOptions.create().withClient(replicaSet));
    const state = new MongoDurableStateStore(MongoDurableStateStoreOptions.create().withClient(replicaSet));
    await snapshots.save('account-1', 4, { v: 4 });
    await state.upsert('account-1', 0, { v: 1 });

    const snapshot = await snapshots.loadLatest<{ v: number }>('account-1');
    expect(snapshot.isSome() && snapshot.value.sequenceNr).toBe(4);
    const record = await state.load<{ v: number }>('account-1');
    expect(record.isSome() && record.value.state).toEqual({ v: 1 });
    await snapshots.close();
    await state.close();
  });

  test('the storage identity is read back right after it is claimed', async () => {
    // The claim is an upsert followed by a read of the same document; read on
    // a lagging secondary, that read finds nothing and the store fails open.
    const replicaSet = new LaggingReplicaSet();
    const journal = new MongoJournal(MongoJournalOptions.create().withClient(replicaSet));
    const snapshots = new MongoSnapshotStore(MongoSnapshotStoreOptions.create().withClient(replicaSet));
    const identity = await journal.storageIdentity();
    expect(identity.length).toBeGreaterThan(0);
    expect(await snapshots.storageIdentity()).toBe(identity);
    await journal.close();
    await snapshots.close();
  });

  test('every collection the three stores open carries the pin: primary, read concern "local"', async () => {
    const replicaSet = new LaggingReplicaSet();
    const journal = new MongoJournal(MongoJournalOptions.create().withClient(replicaSet));
    const snapshots = new MongoSnapshotStore(MongoSnapshotStoreOptions.create().withClient(replicaSet));
    const state = new MongoDurableStateStore(MongoDurableStateStoreOptions.create().withClient(replicaSet));
    await journal.append('account-1', [{ event: { n: 1 } }], 0);
    await snapshots.save('account-1', 1, { v: 1 });
    await state.upsert('account-1', 0, { v: 1 });

    expect(replicaSet.opened.length).toBeGreaterThan(0);
    for (const { name, options } of replicaSet.opened) {
      expect({ name, options }).toEqual({ name, options: { readPreference: 'primary', readConcern: { level: 'local' } } });
    }
    await journal.close();
    await snapshots.close();
    await state.close();
  });
});
