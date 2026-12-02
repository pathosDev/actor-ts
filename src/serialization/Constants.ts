/**
 * Tuned values shared across the serialization subsystem.
 *
 * The decoder guards live here rather than beside the codec because they
 * are caps, not format: a CBOR tag number defines what a byte *means* and
 * belongs in `CborCodec.ts`, while a depth or size ceiling only says how
 * much of it this process will tolerate.
 *
 * This module imports nothing, so it can never close an import cycle —
 * the same property `XOptions.ts` has by construction.
 */

/**
 * Ceiling on container nesting for the ENCODER, and the ceiling the read side
 * may be tuned down from but never past.  The decoder recurses once per array,
 * map and tag level, so without a bound a couple of hundred KB of `0x81` bytes
 * exhausts the JS stack (#618); the encoder measures the same levels so it
 * cannot write something its own decoder would refuse (#1036).  Real payloads
 * are shallow; anything near this is malformed or hostile.
 *
 * It stays a hard constant on the write half deliberately.  What a node
 * *accepts* is a security posture and belongs in config — that half is
 * `actor-ts.serialization.read-constraints.max-nesting-depth`, whose built-in
 * default is this value (#880).  What a node *emits* is a wire contract its
 * peers decode, so making it settable would let one misconfigured member write
 * frames the rest of the cluster refuses; `ReadConstraintsOptionsValidator`
 * enforces the resulting one-way relation, `read <= write`.
 */
export const MAX_NESTING_DEPTH = 256;

/**
 * Ceiling on the byte length of a tag 2 / tag 3 bignum magnitude, i.e.
 * 8192-bit integers.  Comfortably above anything a real message carries — an
 * RSA-4096 modulus is 512 bytes — and the cost of rebuilding one is now
 * linear anyway, so this is a backstop rather than the fix.
 */
export const MAX_BIGNUM_BYTES = 1024;

/**
 * The widest magnitude a {@link MAX_BIGNUM_BYTES}-byte bignum holds,
 * `2^8192 - 1`.  A CBOR tag 2 carries `n` and a tag 3 carries `-1 - n`, so the
 * integers the CBOR codec takes run from `-2^8192` to `2^8192 - 1`.  The JSON
 * tree holds a decoded `__bigint__` to the same magnitude, measured the same
 * way, so the two codecs accept the same integers — and both encoders refuse
 * to write past it, so neither writes a value that a decoder refuses.
 */
export const MAX_BIGNUM_MAGNITUDE: bigint = (1n << BigInt(MAX_BIGNUM_BYTES * 8)) - 1n;

/**
 * Ceiling on the digits of a JSON tree `__bigint__` tag, a leading minus sign
 * aside: the decimal twin of {@link MAX_BIGNUM_BYTES}.  It is the length of
 * {@link MAX_BIGNUM_MAGNITUDE} written out — 2467 digits — and `-2^8192`, the
 * other end of the CBOR range, is as long.
 *
 * Here the cap is the fix rather than a backstop.  The JSON tree hands the
 * string to `BigInt()`, and parsing a decimal string costs more than linear
 * time in its length: measured on Bun 1.4.2, a million digits took a third of
 * a second and four million almost two.  So the string is measured before
 * anything parses it.  A digit count is coarser than the range — 2467 digits
 * reach about nine times past `2^8192` — so the parsed value is checked
 * against the magnitude as well.
 */
export const MAX_BIGINT_DIGITS: number = MAX_BIGNUM_MAGNITUDE.toString().length;

/**
 * First id a user-defined serializer may claim; 1..99 belong to the
 * built-ins.  The shipped schema serializers reject anything below it at
 * construction: an id is a wire contract that outlives the process, so a
 * collision with JSON or CBOR would only surface when stored rows stop
 * decoding.
 */
export const RESERVED_SERIALIZER_IDS_BELOW = 100;

/**
 * Every name a `JsonTree` decode allow-list may hold, one per type tag
 * (#967, #1303).  Listing all of them admits the full set.
 *
 * Here rather than beside the tag keys in `JsonTree.ts` because three files
 * read it and two are options files — `http/EntityOptions.ts` and
 * `WireDecodeOptions.ts` validate a list against it — which may not import a
 * functional module to reach a constant.  `JsonTree.ts` maps each name to its
 * key, and that map's `Record` type is what keeps the two in step.
 */
export const JSON_TREE_TAG_NAMES = [
  'date',
  'bytes',
  'map',
  'set',
  'bidirectional-map',
  'bidirectional-multi-map',
  'bigint',
  'number',
  'undefined',
  'regexp',
  'url',
  'error',
  'typed-array',
] as const;

/** One entry of {@link JSON_TREE_TAG_NAMES}. */
export type JsonTreeTagName = (typeof JSON_TREE_TAG_NAMES)[number];
