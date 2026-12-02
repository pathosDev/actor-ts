import { ConfigError, type Config } from '../config/Config.js';
import { ConfigKeys } from '../config/ConfigKeys.js';
import { OptionsBuilder } from '../util/OptionsBuilder.js';
import { OptionsValidator } from '../util/OptionsValidator.js';

/**
 * A serializer named by configuration: its numeric `id`, or its `name` — the
 * `Serializer.name` it was registered with (`json`, `cbor`, or a custom one).
 */
export type SerializerReference = string | number;

/**
 * Which registered serializer a registered class is written with, and which
 * serializer `encode` falls back to — the shape behind
 * `actor-ts.serialization.bindings` and `actor-ts.serialization.default-serializer`
 * (#450).
 *
 * **Configuration names, code supplies.**  A binding maps a class *name* to a
 * serializer *reference*, and both ends must already be registered in code:
 * the class through `SerializationExtension.registerClass(name, Class)`, the
 * serializer through `register(serializer)`.  Nothing here loads a module,
 * constructs a serializer or resolves a name against anything but those two
 * registries, so a configuration file can re-point a known class at another
 * known serializer and can do nothing else — it is not a code-loading surface.
 * The other design, `serializers { protobuf = "./codec.js#OrderCodec" }`, would
 * have made every config file an `import()` of a path it names.
 *
 * A binding made in code (`bind(Class, id)`) wins over one from here, and a
 * default set in code (`setDefault`) over `default-serializer`, by the project's
 * explicit > HOCON > built-in rule.  An entry whose class or serializer is not
 * registered yet waits: it applies the moment both are, whichever is
 * registered last, and `unresolvedConfiguredBindings()` names those still
 * waiting.
 */
export type SerializationBindingsOptionsType = {
  /** The serializer `encode` uses for a value no binding covers.  Unset: JSON. */
  readonly defaultSerializer?: SerializerReference;
  /** Registered class name → serializer reference. */
  readonly bindings?: Readonly<Record<string, SerializerReference>>;
};

/** Fluent builder for {@link SerializationBindingsOptionsType}. */
export class SerializationBindingsOptionsBuilder extends OptionsBuilder<SerializationBindingsOptionsType> {
  /** Start a fresh builder.  Equivalent to `new SerializationBindingsOptionsBuilder()`. */
  static create(): SerializationBindingsOptionsBuilder {
    return new SerializationBindingsOptionsBuilder();
  }

  /** The serializer `encode` uses for a value no binding covers. */
  withDefaultSerializer(defaultSerializer: SerializerReference): this {
    return this.set('defaultSerializer', defaultSerializer);
  }

  /** Registered class name → serializer reference. */
  withBindings(bindings: Readonly<Record<string, SerializerReference>>): this {
    return this.set('bindings', { ...bindings });
  }
}

export type SerializationBindingsOptions = SerializationBindingsOptionsBuilder | SerializationBindingsOptionsType;
export const SerializationBindingsOptions = SerializationBindingsOptionsBuilder;

/** Validates resolved {@link SerializationBindingsOptionsType} settings. */
export class SerializationBindingsOptionsValidator extends OptionsValidator<SerializationBindingsOptionsType> {
  constructor() {
    super('SerializationBindingsOptions');
  }

  protected rules(s: Partial<SerializationBindingsOptionsType>): void {
    if (s.defaultSerializer !== undefined && !isSerializerReference(s.defaultSerializer)) {
      this.fail('defaultSerializer', REFERENCE_SHAPE, s.defaultSerializer);
    }
    if (s.bindings === undefined) return;
    if (typeof s.bindings !== 'object' || s.bindings === null || Array.isArray(s.bindings)) {
      this.fail('bindings', 'must be an object mapping class names to serializer references', s.bindings);
    }
    for (const [className, reference] of Object.entries(s.bindings)) {
      if (className.length === 0) this.fail('bindings', 'names a class with an empty name');
      if (!isSerializerReference(reference)) this.fail(`bindings.${className}`, REFERENCE_SHAPE, reference);
    }
  }
}

const REFERENCE_SHAPE = 'must be a serializer id (a positive integer) or a serializer name (a non-empty string)';

function isSerializerReference(value: unknown): value is SerializerReference {
  return (typeof value === 'string' && value.length > 0) || (Number.isInteger(value) && (value as number) > 0);
}

/**
 * A reference as configuration spells it: a bare integer is an id, anything
 * else a name.  HOCON keeps `2` and `"2"` apart only by quoting, and nobody
 * names a serializer with digits alone, so the digits are read as the id.
 */
function referenceOf(path: string, value: unknown): SerializerReference {
  if (typeof value === 'number') return value;
  if (typeof value === 'string') return /^\d+$/.test(value) ? Number(value) : value;
  throw new ConfigError(`Config at "${path}" must be a serializer id or name, got ${typeof value}`);
}

/**
 * Read `actor-ts.serialization.default-serializer` and
 * `actor-ts.serialization.bindings` into the shape the extension layers under
 * what code registers.  Only keys actually present are returned.
 *
 * `bindings` is an open map — its keys are class names the application chose —
 * so a key holding dots must be quoted (`"com.example.Order" = cbor`).
 */
export function readSerializationBindingsOptionsFromConfig(
  config: Config,
): Partial<SerializationBindingsOptionsType> {
  const keys = ConfigKeys.serialization;
  const out: { -readonly [K in keyof SerializationBindingsOptionsType]?: SerializationBindingsOptionsType[K] } = {};
  if (config.hasPath(keys.defaultSerializer)) {
    out.defaultSerializer = referenceOf(keys.defaultSerializer, config.getString(keys.defaultSerializer));
  }
  if (config.hasPath(keys.bindings)) {
    const bindings: Record<string, SerializerReference> = {};
    for (const [className, value] of Object.entries(config.getObject(keys.bindings))) {
      bindings[className] = referenceOf(`${keys.bindings}."${className}"`, value);
    }
    out.bindings = bindings;
  }
  return out;
}
