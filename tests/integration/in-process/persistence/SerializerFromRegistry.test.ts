import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorSystem } from '../../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../../src/ActorSystemOptions.js';
import type { ConfigObject } from '../../../../src/config/HoconParser.js';
import { LogLevel, NoopLogger } from '../../../../src/Logger.js';
import {
  PersistenceExtensionId,
  registerSqlitePlugins,
  SQLITE_DURABLE_STATE_PLUGIN_ID,
  SQLITE_JOURNAL_PLUGIN_ID,
  SQLITE_SNAPSHOT_PLUGIN_ID,
  type PersistencePlugin,
} from '../../../../src/persistence/index.js';
import { decodePayload, encodePayload } from '../../../../src/persistence/storage/PayloadCodec.js';
import { getSqliteDriver } from '../../../../src/runtime/sqlite/index.js';
import { SerializationExtension, SerializationExtensionId } from '../../../../src/serialization/SerializationExtension.js';
import { SerializationError, type Serializer } from '../../../../src/serialization/Serializer.js';

/**
 * #450, the persistence half of the registry: a store can take the system's
 * `SerializationExtension` in place of one serializer, and then writes a bound
 * class with its bound serializer and reads a row back by the id it names.
 * Stores the `PersistenceExtension` builds from configuration are handed the
 * registry when `actor-ts.persistence.serializer-from-registry` is on; an
 * explicit serializer still wins, and with the switch off nothing changes.
 */

class Money {
  constructor(
    readonly currency: string,
    readonly cents: number,
  ) {}
  formatted(): string {
    return `${this.currency} ${(this.cents / 100).toFixed(2)}`;
  }
}

const moneySerializer = (id: number): Serializer => ({
  id,
  name: `money-${id}`,
  includesManifest: true,
  manifest: (value) => (value instanceof Money ? 'Money' : ''),
  toBinary: (value) => new TextEncoder().encode(JSON.stringify(value)),
  fromBinary: (bytes, manifest) => {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>;
    return manifest === 'Money' ? new Money(parsed['currency'] as string, parsed['cents'] as number) : parsed;
  },
});

const MONEY_ID = 4_520;

function registryWithMoney(): SerializationExtension {
  const registry = new SerializationExtension();
  registry.register(moneySerializer(MONEY_ID));
  registry.bind(Money, MONEY_ID);
  return registry;
}

describe('PayloadCodec with a serializer registry', () => {
  test('a bound value is framed with its bound serializer and read back as an instance', () => {
    const registry = registryWithMoney();
    const text = encodePayload(new Money('EUR', 1550), registry);
    expect(JSON.parse(text)).toMatchObject({ __serialized__: { id: MONEY_ID, manifest: 'Money' } });
    const decoded = decodePayload(text, registry);
    expect(decoded).toBeInstanceOf(Money);
    expect((decoded as Money).formatted()).toBe('EUR 15.50');
  });

  test('a value no binding covers stays on the tagged tree, Map and all', () => {
    const registry = registryWithMoney();
    const text = encodePayload({ counts: new Map([['a', 1]]) }, registry);
    expect(text).not.toContain('__serialized__');
    expect(decodePayload(text, registry)).toEqual({ counts: new Map([['a', 1]]) });
  });

  test('a row written with an explicit serializer reads back through a registry that holds its id', () => {
    const text = encodePayload(new Money('USD', 99), moneySerializer(MONEY_ID));
    expect(decodePayload(text, registryWithMoney())).toBeInstanceOf(Money);
  });

  test('a row naming an id the registry does not hold is refused, naming the id', () => {
    const text = encodePayload(new Money('USD', 99), moneySerializer(4_999));
    expect(() => decodePayload(text, registryWithMoney())).toThrow(SerializationError);
    expect(() => decodePayload(text, registryWithMoney())).toThrow('serializer id 4999');
  });
});

/* ------------------------- stores built from config ------------------------- */

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* still locked on Windows */
    }
  }
});

function tempDatabase(): string {
  const dir = mkdtempSync(join(tmpdir(), 'actor-ts-serializer-registry-'));
  roots.push(dir);
  return join(dir, 'journal.db');
}

function sqliteSelected(path: string, serializerFromRegistry?: boolean): ConfigObject {
  return {
    'actor-ts': {
      persistence: {
        ...(serializerFromRegistry === undefined ? {} : { 'serializer-from-registry': serializerFromRegistry }),
        journal: { plugin: SQLITE_JOURNAL_PLUGIN_ID, sqlite: { path } },
        'snapshot-store': { plugin: SQLITE_SNAPSHOT_PLUGIN_ID, sqlite: { path } },
        'durable-state': { plugin: SQLITE_DURABLE_STATE_PLUGIN_ID, sqlite: { path } },
      },
    },
  } as ConfigObject;
}

function systemWith(config: ConfigObject, plugin: PersistencePlugin): ActorSystem {
  const systemOptions = ActorSystemOptions.create()
    .withLogger(new NoopLogger())
    .withLogLevel(LogLevel.Off)
    .withConfig(config)
    .withPersistence({ plugins: [plugin] });
  return ActorSystem.create('serializer-from-registry', systemOptions);
}

/** The raw payload column of every event row, read through a fresh handle. */
async function storedPayloads(file: string): Promise<string[]> {
  const database = (await getSqliteDriver()).open(file);
  try {
    return database
      .prepare('SELECT payload FROM events')
      .all<{ payload: string }>()
      .map((row) => row.payload);
  } finally {
    database.close();
  }
}

/** Append one `Money` event through the system's journal and read it back. */
async function roundTrip(system: ActorSystem): Promise<unknown> {
  const journal = system.extension(PersistenceExtensionId).journal;
  await journal.append('wallet-1', [{ event: new Money('EUR', 1550) }], 0);
  const [entry] = await journal.read('wallet-1', 1);
  return entry!.event;
}

describe('actor-ts.persistence.serializer-from-registry', () => {
  test('on: a store built from configuration writes a bound class through the system registry', async () => {
    const file = tempDatabase();
    const system = systemWith(sqliteSelected(file, true), (persistence) => registerSqlitePlugins(persistence));
    try {
      const registry = system.extension(SerializationExtensionId);
      registry.register(moneySerializer(MONEY_ID));
      registry.bind(Money, MONEY_ID);
      const event = await roundTrip(system);
      expect(event).toBeInstanceOf(Money);
      expect(JSON.parse((await storedPayloads(file))[0]!)).toMatchObject({ __serialized__: { id: MONEY_ID } });
    } finally {
      await system.terminate();
    }
  }, 15_000);

  test('off, the default: the same store writes the tagged tree and the class does not survive', async () => {
    const file = tempDatabase();
    const system = systemWith(sqliteSelected(file), (persistence) => registerSqlitePlugins(persistence));
    try {
      const registry = system.extension(SerializationExtensionId);
      registry.register(moneySerializer(MONEY_ID));
      registry.bind(Money, MONEY_ID);
      const event = await roundTrip(system);
      expect(event).not.toBeInstanceOf(Money);
      expect(event).toEqual({ currency: 'EUR', cents: 1550 });
      expect((await storedPayloads(file))[0]).not.toContain('__serialized__');
    } finally {
      await system.terminate();
    }
  }, 15_000);

  test('on, with a serializer given to the helper: the explicit one wins', async () => {
    const file = tempDatabase();
    const explicit = moneySerializer(4_521);
    const system = systemWith(sqliteSelected(file, true), (persistence) =>
      registerSqlitePlugins(persistence, { serializer: explicit }),
    );
    try {
      const registry = system.extension(SerializationExtensionId);
      registry.register(moneySerializer(MONEY_ID));
      registry.bind(Money, MONEY_ID);
      expect(await roundTrip(system)).toBeInstanceOf(Money);
      expect(JSON.parse((await storedPayloads(file))[0]!)).toMatchObject({ __serialized__: { id: 4_521 } });
    } finally {
      await system.terminate();
    }
  }, 15_000);
});
