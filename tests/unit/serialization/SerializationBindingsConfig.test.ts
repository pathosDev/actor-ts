import { describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { Config, ConfigError } from '../../../src/config/Config.js';
import { REFERENCE_CONF } from '../../../src/config/Reference.js';
import { knownConfigPaths, unknownConfigKeys } from '../../../src/diagnostics/UnknownConfigKeys.js';
import {
  readSerializationBindingsOptionsFromConfig,
  SerializationBindingsOptions,
} from '../../../src/serialization/SerializationBindingsOptions.js';
import { SerializationExtension, SerializationExtensionId } from '../../../src/serialization/SerializationExtension.js';
import { SerializationError, type Serializer } from '../../../src/serialization/Serializer.js';
import { OptionsError } from '../../../src/util/OptionsValidator.js';
import { expectExactOptions } from '../../util/ExactOptions.js';

/**
 * `actor-ts.serialization.bindings` and `default-serializer` (#450): the
 * configuration names a class registered in code and a serializer registered
 * in code, and nothing else — no module path, no constructor.
 */

class OrderPlaced {
  constructor(readonly sku: string) {}
}
class Invoice {
  constructor(readonly total: number) {}
}

/** A serializer of our own, under a user-range id. */
const textSerializer = (id: number, name: string): Serializer => ({
  id,
  name,
  includesManifest: false,
  manifest: () => '',
  toBinary: (value) => new TextEncoder().encode(JSON.stringify(value)),
  fromBinary: (bytes) => JSON.parse(new TextDecoder().decode(bytes)),
});

describe('readSerializationBindingsOptionsFromConfig', () => {
  test('reads the default and every binding, digits as ids and words as names', () => {
    const config = Config.parseString(`
      actor-ts.serialization {
        default-serializer = cbor
        bindings {
          order-placed = cbor
          "billing.Invoice" = 100
          quoted-id = "101"
        }
      }
    `);
    expectExactOptions(readSerializationBindingsOptionsFromConfig(config), {
      defaultSerializer: 'cbor',
      bindings: { 'order-placed': 'cbor', 'billing.Invoice': 100, 'quoted-id': 101 },
    });
  });

  test('a default given as an id is read as the id', () => {
    const config = Config.parseString('actor-ts.serialization.default-serializer = 2');
    expectExactOptions(readSerializationBindingsOptionsFromConfig(config), { defaultSerializer: 2 });
  });

  test('the shipped reference.conf binds nothing and leaves the default alone', () => {
    expectExactOptions(readSerializationBindingsOptionsFromConfig(Config.parseString(REFERENCE_CONF)), {});
  });

  test('the class names under bindings are the application\'s own, so start does not report them as unknown keys', () => {
    const configured = Config.parseString(`
      actor-ts.serialization { bindings { order-placed = cbor, "billing.Invoice" = 100 }, default-serializer = cbor }
    `).toJSON();
    expect(unknownConfigKeys(configured, knownConfigPaths(Config.loadReference()))).toEqual([]);
  });

  test('a binding that is not an id or a name is refused, naming the class', () => {
    const config = Config.parseString('actor-ts.serialization.bindings { order-placed = [cbor] }');
    expect(() => readSerializationBindingsOptionsFromConfig(config)).toThrow(ConfigError);
    expect(() => readSerializationBindingsOptionsFromConfig(config)).toThrow('order-placed');
  });
});

describe('SerializationExtension — bindings from configuration', () => {
  const configured = (bindings: Record<string, string | number>, defaultSerializer?: string | number): SerializationExtension => {
    const bindingsOptions = SerializationBindingsOptions.create().withBindings(bindings);
    if (defaultSerializer !== undefined) bindingsOptions.withDefaultSerializer(defaultSerializer);
    return new SerializationExtension({}, bindingsOptions);
  };

  test('a configured binding applies to the class registered under that name', () => {
    const extension = configured({ 'order-placed': 'cbor' });
    expect(extension.boundSerializerFor(new OrderPlaced('a'))).toBeUndefined();
    extension.registerClass('order-placed', OrderPlaced);
    expect(extension.boundSerializerFor(new OrderPlaced('a'))?.name).toBe('cbor');
    expect(extension.boundSerializerFor(new Invoice(1))).toBeUndefined();
  });

  test('registration order does not matter: a binding to a serializer registered later applies when it is', () => {
    const extension = configured({ invoice: 'billing-text' });
    extension.registerClass('invoice', Invoice);
    expect(extension.boundSerializerFor(new Invoice(1))).toBeUndefined();
    expect(extension.unresolvedConfiguredBindings()).toEqual([
      'invoice: serializer "billing-text" is not registered, or its name is ambiguous',
    ]);
    extension.register(textSerializer(100, 'billing-text'));
    expect(extension.boundSerializerFor(new Invoice(1))?.id).toBe(100);
    expect(extension.unresolvedConfiguredBindings()).toEqual([]);
  });

  test('a serializer is found by id as well as by name', () => {
    const extension = configured({ invoice: 100 });
    extension.register(textSerializer(100, 'billing-text'));
    extension.registerClass('invoice', Invoice);
    expect(extension.boundSerializerFor(new Invoice(1))?.name).toBe('billing-text');
  });

  test('a binding made in code wins over the configured one, whichever comes first', () => {
    const before = configured({ 'order-placed': 'cbor' });
    before.bind(OrderPlaced, 1);
    before.registerClass('order-placed', OrderPlaced);
    expect(before.boundSerializerFor(new OrderPlaced('a'))?.name).toBe('json');

    const after = configured({ 'order-placed': 'cbor' });
    after.registerClass('order-placed', OrderPlaced);
    after.bind(OrderPlaced, 1);
    after.register(textSerializer(100, 'late'));
    expect(after.boundSerializerFor(new OrderPlaced('a'))?.name).toBe('json');
  });

  test('a configured binding naming no registered class waits, and says so', () => {
    const extension = configured({ 'nobody-registered-this': 'cbor' });
    expect(extension.unresolvedConfiguredBindings()).toEqual([
      'nobody-registered-this: no class is registered under this name (registerClass)',
    ]);
  });

  test('a serializer name two serializers carry binds nothing rather than guessing', () => {
    const extension = configured({ invoice: 'twin' });
    extension.register(textSerializer(100, 'twin'));
    extension.register(textSerializer(101, 'twin'));
    extension.registerClass('invoice', Invoice);
    expect(extension.boundSerializerFor(new Invoice(1))).toBeUndefined();
  });

  test('default-serializer picks the fallback encode uses; setDefault in code wins over it', () => {
    const extension = configured({}, 'cbor');
    expect(extension.defaultSerializer.name).toBe('cbor');
    expect(extension.encode({ plain: true }).serializerId).toBe(2);
    extension.setDefault(textSerializer(100, 'mine'));
    extension.register(textSerializer(101, 'other'));
    expect(extension.defaultSerializer.name).toBe('mine');
  });

  test('a class takes one name and a name one class', () => {
    const extension = new SerializationExtension();
    extension.registerClass('order-placed', OrderPlaced);
    extension.registerClass('order-placed', OrderPlaced);
    expect(() => extension.registerClass('order-placed', Invoice)).toThrow(SerializationError);
    expect(() => extension.registerClass('renamed', OrderPlaced)).toThrow(SerializationError);
  });

  test('a malformed reference is refused when the extension is built', () => {
    expect(() => new SerializationExtension({}, { bindings: { invoice: 0 } })).toThrow(OptionsError);
    expect(() => new SerializationExtension({}, { defaultSerializer: '' })).toThrow(OptionsError);
  });

  test('the system extension reads its bindings from the system configuration', async () => {
    const config = Config.parseString('actor-ts.serialization.bindings { order-placed = cbor }');
    const systemOptions = ActorSystemOptions.create().withConfig(config);
    const system = ActorSystem.create('serialization-bindings-config', systemOptions);
    try {
      const extension = system.extension(SerializationExtensionId);
      extension.registerClass('order-placed', OrderPlaced);
      expect(extension.boundSerializerFor(new OrderPlaced('a'))?.name).toBe('cbor');
    } finally {
      await system.terminate();
    }
  });
});
