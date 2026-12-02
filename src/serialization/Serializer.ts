import type { RESERVED_SERIALIZER_IDS_BELOW } from './Constants.js';

/**
 * Serializers encode values into bytes for transport between nodes and for
 * persistence.  The contract is intentionally small so that custom formats
 * (Protobuf, Avro, msgpack, …) slot in as plug-ins without touching core.
 */
export interface Serializer<T = unknown> {
  /**
   * Stable identifier that is embedded in every frame.  Numbers 1..99 are
   * reserved for the actor-ts built-ins (JSON=1, CBOR=2).  User-defined
   * serializers SHOULD use IDs ≥ {@link RESERVED_SERIALIZER_IDS_BELOW}.
   */
  readonly id: number;

  /** Human-readable name, surfaced in diagnostics. */
  readonly name: string;

  /** True when this serializer is willing to encode the given value. */
  includesManifest: boolean;

  /**
   * Return a tag describing the concrete type of `obj` so the decoder knows
   * how to reconstruct it.  Typical values: class name, event ID, "map",
   * "null", etc.  May return an empty string for serializers that don't
   * need a manifest.
   */
  manifest(obj: T): string;

  /** Encode to binary. */
  toBinary(obj: T): Uint8Array;

  /**
   * Decode from binary.  `manifest` is whatever was produced on the other
   * side (or '' when the serializer does not use one).
   */
  fromBinary(bytes: Uint8Array, manifest: string): T;
}

/**
 * A registry a writer asks for the serializer of each value, and a reader for
 * the serializer behind an id — the two questions `SerializationExtension`
 * answers, as a contract so that a consumer needs only these (#450).
 */
export interface SerializerRegistry {
  /** The serializer a class binding names for `value`, or `undefined` when none covers it. */
  boundSerializerFor(value: unknown): Serializer | undefined;
  /** The serializer registered under `id`, or `undefined`. */
  findById(id: number): Serializer | undefined;
}

/**
 * Where a persistence store gets its payload serializer from: one
 * {@link Serializer} for every value, or a {@link SerializerRegistry} that
 * picks one per value by class binding and per stored row by id (#450).
 */
export type SerializerSource = Serializer | SerializerRegistry;

/** Whether `source` is a registry rather than a single serializer. */
export function isSerializerRegistry(source: SerializerSource): source is SerializerRegistry {
  return (
    typeof (source as Partial<Serializer>).toBinary !== 'function'
    && typeof (source as Partial<SerializerRegistry>).boundSerializerFor === 'function'
  );
}

/**
 * Marker payload emitted whenever a serializer round-trips a value through
 * the wire — exposed for debugging tools and wire-level tests.
 */
export type SerializedValue = {
  readonly serializerId: number;
  readonly manifest: string;
  readonly bytes: Uint8Array;
};

/**
 * `options.cause` is how a decode that wraps an engine error — `JSON.parse`'s
 * `SyntaxError` (#1449) — keeps it: the message names the failure, the cause
 * keeps its type and stack for whoever prints the chain.
 */
export class SerializationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'SerializationError';
  }
}
