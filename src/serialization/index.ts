export type { Serializer, SerializedValue, SerializerRegistry, SerializerSource } from './Serializer.js';
export { isSerializerRegistry, SerializationError } from './Serializer.js';
export { RESERVED_SERIALIZER_IDS_BELOW } from './Constants.js';
export { JsonSerializer } from './JsonSerializer.js';
export { encodeJsonTree, decodeJsonTree, RefusedTagError } from './JsonTree.js';
export type {
  JsonTreeDecodeOptions,
  JsonTreeEncodeOptions,
  JsonTreeTagOptions,
  UndefinedValueHandling,
} from './JsonTree.js';
export { JSON_TREE_TAG_NAMES } from './Constants.js';
export type { JsonTreeTagName } from './Constants.js';
export {
  DEFAULT_MAX_DOCUMENT_BYTES,
  DEFAULT_MAX_NESTING_DEPTH,
  DEFAULT_MAX_STRING_LENGTH,
  defaultReadConstraintsOptions,
  ReadConstraintsOptions,
  ReadConstraintsOptionsBuilder,
  ReadConstraintsOptionsValidator,
  readReadConstraintsOptionsFromConfig,
} from './ReadConstraintsOptions.js';
export type { ReadConstraintsOptionsType } from './ReadConstraintsOptions.js';
export {
  DEFAULT_WIRE_ADMITTED_TAGS,
  defaultWireDecodeOptions,
  readWireDecodeOptionsFromConfig,
  WireDecodeOptions,
  WireDecodeOptionsBuilder,
  WireDecodeOptionsValidator,
} from './WireDecodeOptions.js';
export type { WireDecodeOptionsType } from './WireDecodeOptions.js';
export { CborSerializer } from './CborSerializer.js';
export { CborDecoder, CborEncoder, CborDecodeError, CborEncodeError } from './CborCodec.js';
export { SerializationExtension, SerializationExtensionId } from './SerializationExtension.js';
export {
  readSerializationBindingsOptionsFromConfig,
  SerializationBindingsOptions,
  SerializationBindingsOptionsBuilder,
  SerializationBindingsOptionsValidator,
} from './SerializationBindingsOptions.js';
export type { SerializationBindingsOptionsType, SerializerReference } from './SerializationBindingsOptions.js';

// #73 — schema-driven binary serializers.  The schema library stays the
// user's (`avsc` / `protobufjs` / generated code); actor-ts takes the
// compiled type structurally and never imports either package.
export { AvroSerializer } from './AvroSerializer.js';
export {
  AvroSerializerOptions,
  AvroSerializerOptionsBuilder,
  AvroSerializerOptionsValidator,
} from './AvroSerializerOptions.js';
export type { AvroSerializerOptionsType, AvroType } from './AvroSerializerOptions.js';
export { ProtobufSerializer } from './ProtobufSerializer.js';
export {
  ProtobufSerializerOptions,
  ProtobufSerializerOptionsBuilder,
  ProtobufSerializerOptionsValidator,
} from './ProtobufSerializerOptions.js';
export type {
  ProtobufSerializerOptionsType,
  ProtobufMessageType,
  ProtobufWriter,
  ProtobufConversionOptions,
} from './ProtobufSerializerOptions.js';
