import { createHash } from 'node:crypto';
import { type Extension, type ExtensionId, extensionId } from '../Extension.js';
import { CborSerializer } from './CborSerializer.js';
import { JsonSerializer } from './JsonSerializer.js';
import { readReadConstraintsOptionsFromConfig, type ReadConstraintsOptions } from './ReadConstraintsOptions.js';
import {
  readSerializationBindingsOptionsFromConfig,
  SerializationBindingsOptionsValidator,
  type SerializationBindingsOptions,
  type SerializationBindingsOptionsType,
  type SerializerReference,
} from './SerializationBindingsOptions.js';
import { SerializationError, type SerializedValue, type Serializer } from './Serializer.js';

type ClassConstructor = abstract new (...args: any[]) => unknown;

/**
 * Registry that resolves serializers by ID (at decode time) and by message
 * class (at encode time).  JSON (id=1) is the built-in fallback; CBOR
 * (id=2) is registered and available but used only when explicitly bound
 * to a class or asked for by ID.
 *
 * Reached as `system.extension(SerializationExtensionId)` — the id declared
 * below is what installs it, lazily and once per system, so nothing
 * constructs this class on an `ActorSystem`'s behalf.
 *
 * **Where a binding reaches.**  {@link SerializationExtension.encode}, and the
 * cluster wire: a body whose class (or an ancestor) is bound crosses as that
 * serializer's bytes, named by its id (#450).  An unbound body keeps crossing
 * as the tagged JSON tree.
 *
 * **Bindings from configuration** (#450): `actor-ts.serialization.bindings`
 * maps the name a class was registered under ({@link registerClass}) to a
 * serializer id or name, and `default-serializer` picks the fallback.  The
 * configuration only ever names things code registered — see
 * `SerializationBindingsOptions` for why that is the safe direction.
 */
export class SerializationExtension implements Extension {
  private readonly byId = new Map<number, Serializer>();
  private readonly byClass = new Map<ClassConstructor, Serializer>();
  private readonly classesByName = new Map<string, ClassConstructor>();
  private readonly namesByClass = new Map<ClassConstructor, string>();
  /** Classes `bind` was called for — a binding from configuration never replaces one. */
  private readonly boundInCode = new Set<ClassConstructor>();
  private readonly configuredBindings: ReadonlyMap<string, SerializerReference>;
  private readonly configuredDefault: SerializerReference | undefined;
  private defaultSetInCode = false;
  private readonly changeListeners = new Set<() => void>();
  private _default: Serializer;

  /**
   * `readConstraints` are the decode ceilings the two built-in serializers
   * inherit.  They are a constructor argument rather than something the
   * serializers read for themselves because a `Serializer` is a plain value
   * with no `ActorSystem` handle — the extension is the one place that has
   * both the config and the construction (#880).
   */
  constructor(readConstraints: ReadConstraintsOptions = {}, bindings: SerializationBindingsOptions = {}) {
    const settings = { ...(bindings as SerializationBindingsOptionsType) };
    new SerializationBindingsOptionsValidator().validate(settings);
    this.configuredBindings = new Map(Object.entries(settings.bindings ?? {}));
    this.configuredDefault = settings.defaultSerializer;
    this._default = new JsonSerializer(readConstraints);
    this.register(this._default);
    this.register(new CborSerializer(readConstraints));
  }

  /** The serializer used for values with no explicit class binding.  Defaults to JSON. */
  get defaultSerializer(): Serializer {
    return this._default;
  }

  /** Set the fallback serializer.  Wins over `default-serializer` from configuration. */
  setDefault(serializer: Serializer): void {
    if (!this.byId.has(serializer.id)) this.register(serializer);
    this.defaultSetInCode = true;
    this._default = serializer;
    this.notifyChanged();
  }

  register(serializer: Serializer): void {
    const existing = this.byId.get(serializer.id);
    if (existing && existing !== serializer) {
      throw new SerializationError(`Serializer id ${serializer.id} already registered as "${existing.name}"`);
    }
    this.byId.set(serializer.id, serializer);
    this.applyConfiguredBindings();
  }

  /** Bind a message class to a specific serializer (by ID).  Wins over a binding from configuration. */
  bind(cls: ClassConstructor, serializerId: number): void {
    const ser = this.byId.get(serializerId);
    if (!ser) throw new SerializationError(`No serializer registered with id ${serializerId}`);
    this.boundInCode.add(cls);
    this.byClass.set(cls, ser);
    this.notifyChanged();
  }

  /**
   * Make `cls` known under `name` — the name `actor-ts.serialization.bindings`
   * refers to it by.
   *
   * Registering binds nothing by itself; a configured binding for `name`, if
   * there is one, applies now (or once its serializer is registered).  An
   * explicit name rather than `cls.name`, because a bundler renames classes
   * and two modules may well both export an `Order`.  One name per class and
   * one class per name: a second registration that would change either is
   * refused rather than silently re-pointing a binding.
   */
  registerClass(name: string, cls: ClassConstructor): void {
    if (name.length === 0) throw new SerializationError('registerClass: the name must not be empty');
    const existing = this.classesByName.get(name);
    if (existing !== undefined && existing !== cls) {
      throw new SerializationError(`registerClass: "${name}" is already registered for another class`);
    }
    const existingName = this.namesByClass.get(cls);
    if (existingName !== undefined && existingName !== name) {
      throw new SerializationError(`registerClass: the class is already registered as "${existingName}"`);
    }
    this.classesByName.set(name, cls);
    this.namesByClass.set(cls, name);
    this.applyConfiguredBindings();
  }

  /**
   * The configured bindings that have not taken effect, each with the reason —
   * no class registered under that name, or a serializer reference that names
   * no registered serializer (or a name more than one carries).  Empty once
   * every entry applied.  For a startup check or a diagnostic: configuration
   * read before the application registered its classes is not an error by
   * itself, which is why nothing throws for it.
   */
  unresolvedConfiguredBindings(): string[] {
    const unresolved: string[] = [];
    for (const [className, reference] of this.configuredBindings) {
      if (!this.classesByName.has(className)) {
        unresolved.push(`${className}: no class is registered under this name (registerClass)`);
      } else if (this.resolveReference(reference) === undefined) {
        unresolved.push(`${className}: serializer ${JSON.stringify(reference)} is not registered, or its name is ambiguous`);
      }
    }
    if (
      this.configuredDefault !== undefined
      && !this.defaultSetInCode
      && this.resolveReference(this.configuredDefault) === undefined
    ) {
      unresolved.push(
        `default-serializer: serializer ${JSON.stringify(this.configuredDefault)} is not registered, or its name is ambiguous`,
      );
    }
    return unresolved;
  }

  /**
   * Apply every configured binding whose class and serializer are both
   * registered, and the configured default — skipping whatever code decided.
   * Called after each registration, so the order the application registers
   * things in does not matter.
   */
  private applyConfiguredBindings(): void {
    for (const [className, reference] of this.configuredBindings) {
      const cls = this.classesByName.get(className);
      if (cls === undefined || this.boundInCode.has(cls)) continue;
      const serializer = this.resolveReference(reference);
      if (serializer !== undefined) this.byClass.set(cls, serializer);
    }
    if (this.configuredDefault !== undefined && !this.defaultSetInCode) {
      const serializer = this.resolveReference(this.configuredDefault);
      if (serializer !== undefined) this._default = serializer;
    }
    this.notifyChanged();
  }

  /** The one registered serializer `reference` names, by id or by name — `undefined` for none or several. */
  private resolveReference(reference: SerializerReference): Serializer | undefined {
    if (typeof reference === 'number') return this.byId.get(reference);
    const named = [...this.byId.values()].filter((serializer) => serializer.name === reference);
    return named.length === 1 ? named[0] : undefined;
  }

  /** Find a serializer by ID (used by decoders). */
  findById(id: number): Serializer | undefined {
    return this.byId.get(id);
  }

  /** Look up by ID or throw. */
  requireById(id: number): Serializer {
    const serializer = this.findById(id);
    if (!serializer) throw new SerializationError(`No serializer registered with id ${id}`);
    return serializer;
  }

  /**
   * Find the appropriate serializer for a value.  Lookup order:
   *   1. Exact constructor binding (`bind(Foo, 2)`).
   *   2. Walk the prototype chain for a bound ancestor.
   *   3. Default (JSON).
   */
  findFor(value: unknown): Serializer {
    return this.boundSerializerFor(value) ?? this._default;
  }

  /**
   * The serializer a class binding names for `value` — steps 1 and 2 of
   * {@link findFor} — or `undefined` when no binding covers it.
   *
   * The cluster wire asks this rather than `findFor` (#450): a value nothing is
   * bound for keeps crossing as the tagged JSON tree, which carries `Map`,
   * `Date`, `bigint` and the rest, whereas the default serializer here is plain
   * JSON.  Only an explicit `bind` changes what a `tell` puts on the wire.
   */
  boundSerializerFor(value: unknown): Serializer | undefined {
    if (this.byClass.size === 0 || value === null || typeof value !== 'object') return undefined;
    const proto = Object.getPrototypeOf(value) as object | null;
    // Walk the prototype chain from the value's own class upward.
    let walker = (proto as { constructor?: ClassConstructor } | null)?.constructor;
    while (walker) {
      const found = this.byClass.get(walker);
      if (found) return found;
      const parent = Object.getPrototypeOf(walker) as ClassConstructor | null;
      walker = parent && parent !== Function.prototype ? parent : undefined;
    }
    return undefined;
  }

  /* ------------------------- Convenience encode/decode ------------------------ */

  /** Encode a value using the resolved serializer; returns a tagged SerializedValue. */
  encode(value: unknown): SerializedValue {
    const ser = this.findFor(value);
    return {
      serializerId: ser.id,
      manifest: ser.manifest(value),
      bytes: ser.toBinary(value),
    };
  }

  /** Decode a SerializedValue using the serializer it names. */
  decode(sv: SerializedValue): unknown {
    const ser = this.requireById(sv.serializerId);
    return ser.fromBinary(sv.bytes, sv.manifest);
  }

  /** Snapshot registered serializer IDs — useful for diagnostics. */
  registeredIds(): number[] {
    return Array.from(this.byId.keys()).sort((a, b) => a - b);
  }

  /**
   * The ids of the serializers a binding points at — what this node may put
   * on the cluster wire as a body's bytes (#450).  Sorted, without repeats.
   * The default serializer is not among them unless something is bound to it:
   * an unbound body crosses as the tagged tree, not through the registry.
   */
  encodingSerializerIds(): number[] {
    return [...new Set([...this.byClass.values()].map((serializer) => serializer.id))].sort((a, b) => a - b);
  }

  /**
   * A SHA-256 over every registered serializer — its id, name and whether it
   * writes a manifest — and the names of the classes bound to it, in a
   * canonical order, as 64 hex characters (#450).
   *
   * Two nodes with the same digest encode every bound class the same way and
   * can decode each other's bound bodies; that is what the cluster gossips it
   * for, as the configuration fact `actor-ts.serialization.bindings-digest`.
   * Order-independent — registration order does not change it — and
   * sensitive to a class's name, so renaming a class (or registering it under
   * another name) changes it.  A class is listed under the name
   * {@link registerClass} gave it, else under its constructor's `name`.
   *
   * Manifests are not in it, though the 2026-09-14 proposal on #450 listed
   * them: a manifest is what a serializer writes for one *value*, so there is
   * no static set of them to hash.  Whether a serializer writes one at all is
   * in it instead.
   */
  bindingsDigest(): string {
    const classesById = new Map<number, string[]>();
    for (const [cls, serializer] of this.byClass) {
      const names = classesById.get(serializer.id) ?? [];
      names.push(this.namesByClass.get(cls) ?? cls.name);
      classesById.set(serializer.id, names);
    }
    const canonical = this.registeredIds().map((id) => {
      const serializer = this.byId.get(id)!;
      return [id, serializer.name, serializer.includesManifest, (classesById.get(id) ?? []).sort()];
    });
    return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  }

  /**
   * Call `listener` after every change to what this registry encodes or
   * decodes — a serializer registered, a class bound or registered, the
   * default replaced.  Returns the function that unsubscribes it.  The
   * cluster re-publishes its serialization facts through this, because an
   * application registers its serializers whenever it likes — usually after
   * the cluster has started.
   */
  onBindingsChanged(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notifyChanged(): void {
    for (const listener of this.changeListeners) listener();
  }
}

/** ExtensionId for the stock serialisation registry — install via `system.extension(...)`. */
export const SerializationExtensionId: ExtensionId<SerializationExtension> = extensionId(
  'SerializationExtension',
  (system) =>
    new SerializationExtension(
      readReadConstraintsOptionsFromConfig(system.config),
      readSerializationBindingsOptionsFromConfig(system.config),
    ),
);
