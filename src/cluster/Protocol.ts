import { decodeJsonTree, encodeJsonTree, RefusedTagError } from '../serialization/JsonTree.js';
import {
  defaultReadConstraintsOptions,
  ReadConstraintsOptionsValidator,
  type ReadConstraintsOptions,
  type ReadConstraintsOptionsType,
} from '../serialization/ReadConstraintsOptions.js';
import {
  defaultWireDecodeOptions,
  WireDecodeOptionsValidator,
  type WireDecodeOptions,
  type WireDecodeOptionsType,
} from '../serialization/WireDecodeOptions.js';
import { INITIAL_FRAME_BUFFER_BYTES, RETAINED_FRAME_BUFFER_BYTES } from './Constants.js';
import { NodeAddress, type NodeAddressData } from './NodeAddress.js';

/**
 * Lifecycle state of a cluster member.
 *   - `joining`    — announced itself, not yet part of the active set.
 *   - `weakly-up`  — reachable and has been waiting for leader convergence
 *     for a while; allowed to route traffic but isn't yet part of the
 *     leader-elected active set.  Transitioned to `up` on convergence.
 *   - `up`         — active member, receives and routes work.
 *   - `unreachable`— heartbeats missing; may recover.
 *   - `leaving`    — graceful shutdown in progress.
 *   - `down`       — declared dead, pending removal.
 *   - `removed`    — terminal state.  On the **definitive-removal**
 *     paths (`onLeave`, the downing provider's force-down, an
 *     operator's `down()`) the entry is kept in the local members
 *     map as a **tombstone** with a `removedAt` timestamp so stale
 *     gossip can't resurrect the address; the tombstone is reclaimed
 *     once `tombstoneTtlMs` (default 24 h) elapses.  The
 *     **FD-driven** path — no downing provider configured and
 *     `failure-detector.auto-down = on`, the default (#1426) — tombstones
 *     the entry the same way, so a peer still carrying the address cannot
 *     re-introduce it (#1834).  Public APIs (`getMembers`, `upMembers`,
 *     `reachableMembers`) and `Member.isReachable()` all filter
 *     `removed` out — only direct iteration of the raw map needs
 *     to check the status explicitly.  See #75 + the
 *     {@link MemberRemoved} JSDoc.
 */
export const MEMBER_STATUSES = [
  'joining',
  'weakly-up',
  'up',
  'unreachable',
  'leaving',
  'down',
  'removed',
] as const;

/**
 * The type is *derived* from {@link MEMBER_STATUSES} rather than declared
 * alongside it.  A status arrives off the wire as an arbitrary string, so the
 * runtime needs a list to check it against — and a hand-maintained second copy
 * of the same seven names is exactly the kind of thing that drifts.  Here a new
 * status cannot be added to one without the other.
 *
 * Why it needs checking at all: `Cluster.emitStatusTransition` dispatches on
 * this value with `match(...).exhaustive()`, which throws for anything outside
 * the union — and it runs *after* the member has been written to the map, so an
 * unchecked status both crashed the node and was re-gossiped to its peers
 * (#563).
 */
export type MemberStatus = (typeof MEMBER_STATUSES)[number];

/** Whether an arbitrary value is one of the seven legal member statuses. */
export function isMemberStatus(value: unknown): value is MemberStatus {
  return typeof value === 'string'
    && (MEMBER_STATUSES as readonly string[]).includes(value);
}

/**
 * Longest storage identity accepted off the wire (#1358).  The in-repo
 * stores mint 36-character UUIDs; the headroom admits other honest schemes
 * while capping what a hostile or broken peer can make every member record
 * carry — the same cap-untrusted-input posture as the frame-size limits.
 */
export const MAX_STORAGE_IDENTITY_LENGTH = 64;

/**
 * Identities of the stores a member actually uses, claimed by that member
 * (#1358).  Optional on the wire in both directions — absent on nodes that
 * predate the field and on nodes whose stores declare none — and absence
 * means no cross-check, which keeps a mixed-version cluster silent instead
 * of wrong.  Values are member-supplied strings: `Member.fromData` caps and
 * type-checks them before they enter the member map, dropping a bad field
 * rather than the record, because the field is advisory and the member is
 * not.
 */
export type StorageIdentitiesData = {
  readonly journal?: string;
  readonly snapshotStore?: string;
  readonly durableStateStore?: string;
};

/**
 * Longest configuration-fact **name** accepted off the wire (#844).  A name is
 * by convention the HOCON path whose effective value it carries, and the
 * longest one `reference.conf` ships is well under half of this; the headroom
 * admits an application publishing a fact of its own.
 */
export const MAX_CONFIGURATION_FACT_NAME_LENGTH = 128;

/**
 * Longest configuration-fact **value** accepted off the wire (#844).  Values
 * are stringified scalars — a byte count, a duration in milliseconds, an
 * algorithm name — so this is generous by an order of magnitude and still caps
 * what one hostile peer can make every member record carry.
 */
export const MAX_CONFIGURATION_FACT_VALUE_LENGTH = 128;

/**
 * How many configuration facts one member record may claim (#844).  The
 * framework publishes three and the whole point of `checked-paths` is that a
 * deployment lists a handful; a peer sending thousands is doing something else.
 * Without a count cap the per-value caps bound each string and nothing bounds
 * the record — the same asymmetry `MAX_STORAGE_IDENTITY_LENGTH` does not have,
 * because that shape has three fixed field names and this one has none.
 */
export const MAX_CONFIGURATION_FACTS = 16;

/**
 * The shape a configuration-fact name must have to be admitted, in either
 * direction (#844).  Deliberately the character set of a HOCON path under this
 * project's kebab-case convention (#1405), because that is what a name *is* by
 * convention — and because the diagnostic prints the name, so an unconstrained
 * one is peer-controlled text in an operator's log.
 *
 * It is also the first of two defences against a claim named `__proto__`:
 * underscores are outside the set.  The second is that
 * `Member.fromData` writes with `Object.defineProperty` and reads are
 * `Object.hasOwn`-guarded, so neither half depends on this pattern alone.
 */
export const CONFIGURATION_FACT_NAME_PATTERN = /^[a-z0-9][a-z0-9.-]*$/;

/**
 * Effective configuration values a member claims for itself, keyed by the
 * name the publisher gave them (#844).  Optional on the wire in both
 * directions, exactly like {@link StorageIdentitiesData}: absent on nodes that
 * predate the field, on nodes whose `checked-paths` is empty, and on any fact
 * the peer does not publish — and absence means **no cross-check**, which is
 * what keeps a mixed-version or partially-configured cluster silent rather
 * than wrong.
 *
 * The values are *effective*, not configured: the comparison is between what
 * each node resolved after `explicit options > HOCON > built-in defaults`, so
 * two nodes that disagree only because one used a builder still compare
 * unequal.  Comparing config paths instead would have missed that case by
 * construction, which is the documented-primary one.
 *
 * Every string here is member-supplied: `Member.fromData` caps the name, the
 * value and the count and drops a bad entry rather than the record, because
 * the field is advisory and the member is not.
 */
export type ConfigurationFactsData = Readonly<Record<string, string>>;

/**
 * Longest application version a member may state (#843).  Semantic versions,
 * dates, commit hashes and image tags all fit with room to spare; what the cap
 * bounds is what one hostile or broken peer can make every member record on
 * every node carry — the same posture as {@link MAX_STORAGE_IDENTITY_LENGTH}.
 */
export const MAX_APP_VERSION_LENGTH = 64;

/**
 * What an application version may be made of (#843): visible ASCII, `!`
 * through `~`.
 *
 * The label is printed — by `Member.toString`, by every log line that prints a
 * member, by `/cluster/members` — and a peer's arrives off the wire, so the set
 * is the one that makes printing it harmless.  No control character, which is
 * how a peer would end a log line early and forge the next one.  No
 * whitespace, because a trailing space prints exactly like none and compares
 * unequal, and `Member.toString` separates its fields with spaces.  Nothing
 * outside ASCII, which takes the bidirectional overrides that reorder what a
 * terminal shows with it.  Every version scheme in common use still fits:
 * `2.4.0-rc.1+build.5`, `2026.10.15`, `a1b2c3d`, `orders:1.2.3`.
 */
export const APP_VERSION_PATTERN = /^[\x21-\x7E]+$/;

/**
 * Whether a value is an application version a member may state (#843) — the
 * one rule both sides apply.  `Member.fromData` drops a peer's label that
 * fails it, and `ClusterOptionsValidator` refuses this node's own, so a node
 * can never publish a label that every peer would then silently discard.
 */
export function isAppVersion(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_APP_VERSION_LENGTH
    && APP_VERSION_PATTERN.test(value);
}

export type MemberData = {
  readonly address: NodeAddressData;
  readonly status: MemberStatus;
  /** Monotonic version clock; higher value wins during gossip merges. */
  readonly version: number;
  /** Arbitrary role tags used to filter placement (e.g. "backend"). */
  readonly roles?: string[];
  /** See {@link StorageIdentitiesData} — omitted when the member claims none. */
  readonly storageIdentities?: StorageIdentitiesData;
  /** See {@link ConfigurationFactsData} — omitted when the member claims none. */
  readonly configurationFacts?: ConfigurationFactsData;
  /**
   * The application version the member states (#843) — an operator-facing
   * label, read by nothing that places, routes or downs.  Omitted when the
   * member states none, and ignored by a node that predates the field, so a
   * mixed-version cluster carries it as far as the nodes that know it.  A
   * value that fails {@link isAppVersion} is dropped by `Member.fromData`,
   * never the record.
   */
  readonly appVersion?: string;
  /**
   * Wall-clock instant at which the tombstone was created, set only
   * when `status === 'removed'` (#75).  Travels in gossip so every
   * peer prunes the tombstone at roughly the same wall-clock time;
   * absent on non-tombstone members and on tombstones created by
   * older nodes that pre-date this field — see `mergeMember` for
   * the back-compat handling.
   */
  readonly removedAt?: number;
};

/**
 * Every wire message carries a discriminator `kind`.  Payload types that
 * contain user messages use `body`, which {@link encodeFrame} carries as a
 * tagged JSON tree — the same vocabulary the persistence stores write, so a
 * `Map` / `Set` / `Date` / `bigint` / `Uint8Array` survives a cross-node
 * `tell` (#450).  What that walker refuses — functions, symbols, `Promise`,
 * `WeakMap` / `WeakSet`, cycles — is refused loudly rather than silently
 * dropped.  Class identity is not preserved, and nothing about the class
 * travels: an instance arrives as a plain object with no type name beside it
 * (#1474), so a message the receiver has to tell apart says what it is in its
 * own `kind`.
 */
export type WireMessage =
  | HelloMessage
  | HelloAcknowledgmentMessage
  | HelloRefusedMessage
  | HeartbeatMessage
  | HeartbeatAcknowledgmentMessage
  | MembershipRefusedMessage
  | GossipMessage
  | EnvelopeMessage
  | LeaveMessage
  | WatchMessage
  | UnwatchMessage
  | WatchTerminatedMessage;

/**
 * A connection's opening frame.  `wireVersion` and `minWireVersion` announce the
 * cluster wire versions the sender speaks (#823); a `hello` without them is a
 * version-1 peer.  Optional on the type for that reason only — this build
 * always sends both.
 */
export type HelloMessage = {
  kind: 'hello';
  self: NodeAddressData;
  wireVersion?: number;
  minWireVersion?: number;
};

/** The acceptor's answer to a `hello` it takes, with the wire version it speaks (#823). */
export type HelloAcknowledgmentMessage = {
  kind: 'hello-ack';
  self: NodeAddressData;
  wireVersion?: number;
};

/**
 * The acceptor's answer to a `hello` it will not take, sent before it closes
 * the connection, so the peer's log says why rather than only that the
 * connection closed (#823).  An older peer does not know the kind and logs it
 * as an unclaimed frame — with the reason in it.
 */
export type HelloRefusedMessage = {
  kind: 'hello-refused';
  self: NodeAddressData;
  wireVersion: number;
  minWireVersion: number;
  reason: string;
};

export type HeartbeatMessage = {
  kind: 'heartbeat';
  from: NodeAddressData;
  seq: number;
  ts: number;
};

export type HeartbeatAcknowledgmentMessage = {
  kind: 'heartbeat-ack';
  from: NodeAddressData;
  seq: number;
};

/**
 * The answer to a heartbeat from a member the receiver holds as `removed`, in
 * place of the acknowledgment (#940).
 *
 * `subject` is the address of the tombstone the receiver holds — incarnation
 * included — so the heartbeat's sender can tell "you removed *me*" from "you
 * removed a previous run at my address".  The sender takes it as nothing more
 * than "this peer will no longer have me", which is a fact about the peer and
 * not about itself: it stops crediting that peer with liveness and leaves the
 * verdict to its own downing provider.  So the frame carries no status claim,
 * and a forged one achieves what dropping the peer's traffic already would.
 */
export type MembershipRefusedMessage = {
  kind: 'membership-refused';
  from: NodeAddressData;
  subject: NodeAddressData;
};

export type GossipMessage = {
  kind: 'gossip';
  from: NodeAddressData;
  /**
   * Strictly-increasing stamp from the wall clock of the node that composed
   * the frame — `max(previous + 1, Date.now())` — (#112, #1262).
   *
   * It exists so a receiver can tell a *new* frame from a **recording of an
   * old one**.  Nothing else on a gossip frame can: `members` is a snapshot
   * whose versions are per-member and only move when a status changes, so a
   * captured frame stays byte-for-byte valid indefinitely — and is accepted
   * again the moment the receiver has dropped one of the entries it names,
   * because the merge path's no-existing-entry branch has no lower bound to
   * hold it to.
   *
   * Required, not optional: an optional field whose absence skips the check is
   * bypassed by stripping it.
   *
   * A receiver holds it to two bounds, both in `Cluster.admitsGossipSequence`:
   * it must out-number the highest one that receiver has accepted from the same
   * connection peer, **and** it must be a finite number no further ahead than
   * that peer has shown it runs — its learned clock offset plus a short lead —
   * or, for a first frame, than `maxVersionSkewMs` past the receiver's clock.
   * The second is what stops a captured frame being restamped past every mark
   * and replayed without limit — only this field is fabricated in that attack,
   * the `members` array is still the recording (#940) — and what keeps such a
   * frame from pinning the mark against the real sender for long (#1262).
   */
  sequence: number;
  members: MemberData[];
  /**
   * Set on the frames a node that is already `up` sends to a seed it has not
   * met, and on the one answer such a frame gets (#1176).  Only these frames
   * ever cross between two same-name clusters that formed apart — ordinary
   * gossip goes to members only — so they are the only ones the island check
   * reads, and a member this node has simply not heard of yet is never taken
   * for a foreign cluster.
   */
  islandProbe?: true;
};

/**
 * A payload addressed to an actor path on the receiving node.
 *
 * It carries no type name for its body.  It used to — a `tag` holding the
 * sender's constructor name, or a literal on the framework's own frames — and
 * nothing ever read it: the per-path handlers dispatch on `body.kind` and the
 * trust gate on the path (#1474).  A frame from an older node that still
 * carries one is an ordinary frame here, because `wireFrameProblem` reads only
 * `to` and `from`.
 */
export type EnvelopeMessage = {
  kind: 'envelope';
  /** Full actor path string of the recipient on the target node. */
  to: string;
  /** Full actor path string of the sender, or null. */
  from: string | null;
  /**
   * User payload — carried as a tagged JSON tree, see {@link encodeFrame}, or,
   * when `serializerId` is set, as the bytes that serializer wrote.
   */
  body: unknown;
  /**
   * The id of the serializer a `SerializationExtension` class binding chose for
   * the body on the sending node (#450, cluster wire v4).  Absent for every body
   * no binding covers, which is most of them: those cross as the tagged tree.
   * When set, `body` is a `Uint8Array` and the receiver hands it to the
   * serializer it has registered under the same id.
   */
  serializerId?: number;
  /** The serializer's manifest for the body — present only beside `serializerId`. */
  manifest?: string;
  /**
   * Optional MDC snapshot captured at tell-time on the originating
   * node.  Re-installed by `Cluster.handleEnvelope` so the receiving
   * actor's log lines carry the same context as the sender's
   * (#53 — cross-node MDC).
   */
  context?: Readonly<Record<string, string | number | boolean>>;
  /**
   * Optional W3C trace context — the `traceparent` value carrying
   * the originating node's active span.  The receiving cluster
   * decodes it and links the new actor.receive span to that parent
   * (#10 — cross-node distributed tracing).
   */
  trace?: { readonly traceparent: string; readonly tracestate?: string };
};

export type LeaveMessage = {
  kind: 'leave';
  node: NodeAddressData;
};

/* ----------------------------- Remote death watch ------------------------- */

/**
 * The three frames of death watch across a node boundary (#918).  Core kinds
 * rather than an extension's: `context.watch` is core semantics, and a watch
 * that silently does nothing on a remote ref is the defect they replace.
 *
 * Paths travel in the full `actor-ts://…` form, because that is the only form
 * `parsePathSegments` reads (#1568).  The watcher's node sends `watch` and
 * `unwatch`; the watchee's node answers with `watch-terminated` — when the
 * watched actor stops, or at once when it does not exist, in which case
 * `existenceConfirmed` is `false`.  A node that goes away sends nothing: the
 * watcher's node synthesises the notification from membership, which is the
 * half of death watch that node loss is *for*.
 */
export type WatchMessage = {
  kind: 'watch';
  /** Full path of the watching actor, on the node that sent this frame. */
  watcher: string;
  /** Full path of the watched actor, on the node that receives this frame. */
  watchee: string;
};

export type UnwatchMessage = {
  kind: 'unwatch';
  watcher: string;
  watchee: string;
};

export type WatchTerminatedMessage = {
  kind: 'watch-terminated';
  /** Full path of the watching actor, on the node that receives this frame. */
  watcher: string;
  /** Full path of the actor that stopped, on the node that sent this frame. */
  watchee: string;
  /**
   * `false` when the watched path resolved to nothing on the watchee's node:
   * the watcher is told the actor is gone without anyone having seen it live,
   * which is `Terminated.existenceConfirmed`'s whole meaning.
   */
  existenceConfirmed: boolean;
};

/* -------------------------------- Framing -------------------------------- */

/** The big-endian length prefix in front of every frame's payload, in bytes. */
export const HEADER_SIZE = 4;

/**
 * Encode a WireMessage as a length-prefixed **tagged-JSON** frame — the same
 * tree format `JsonSerializer` marshals HTTP bodies with and the persistence
 * `PayloadCodec` writes every journal / snapshot / durable-state row in.
 *
 * It used to be a bare `JSON.stringify`, and the framework contradicted itself
 * across its own boundaries: a `Map` an actor could persist and recover
 * verbatim arrived at a peer as `{}`, a `Date` arrived as a string whose
 * `.getTime()` throws, a `Uint8Array` arrived as an index-keyed object, `NaN`
 * and `-0` arrived as `null` and `0`, and a `bigint` threw out of
 * `TcpTransport.send` — which is to say, out of the user's `ref.tell` (#450).
 * One walker for all three boundaries is the point: there is no per-transport
 * list of what a message may contain to keep in sync.
 *
 * Applied to the whole frame rather than just an envelope's `body` because the
 * frame kinds that carry user data are not all declared here — `ClusterClient`,
 * pub-sub, sharding and DistributedData all register their own through
 * `Cluster._onWire`, and every one of them was lossy in the same way.  The
 * header fields of the built-in kinds are plain JSON either way, so the walk
 * passes them through unchanged.
 *
 * `undefinedValues: 'omit'` matches what `JSON.stringify` did for object
 * properties, so a payload made of plain data still encodes to byte-identical
 * output; `undefined` in a value position (array slot, `Set` member, `Map` key
 * or value) is now preserved instead of becoming `null`.
 *
 * **What the receiver builds is its own decision, not the sender's** (#1303).
 * The encoder writes every tag it knows; {@link FrameDecoder} constructs only
 * the ones in `actor-ts.serialization.wire.admitted-tags` — the data tags by
 * default — and refuses a frame that uses any other, so a `RegExp`, `URL`,
 * `Error` or value-position `undefined` sent to a node on the default list
 * never arrives.  An older node writes those tags unasked, which is why the
 * allow-list came with cluster wire version 3: a v0.18 node is refused at the
 * handshake by version instead of losing those frames one at a time.
 *
 * **Rolling upgrade from a pre-tag node is not safe either.**  A frame from a
 * node older than #450 is untagged JSON, and `decodeJsonTree` interprets a tag
 * only when it is an object's sole own key, so nearly all legacy traffic is
 * carried through unchanged.  The exception is a legacy value that already had
 * that shape: `{__bytes__: 'not base64!!!'}` decodes to a `Uint8Array` and
 * `{__date__: 'whenever'}` to an Invalid Date, silently, while a malformed
 * admitted tag throws at any depth — and a decoder throw costs
 * {@link Transport} the whole connection, along with every frame batched into
 * the same chunk.  The `__literal__` escape only protects data *this* encoder
 * produced, so it does nothing here.  Since v0.18.0 the handshake negotiates a
 * wire version (#823), so nodes on either side of such a break refuse each
 * other instead of exchanging frames like these; the encoding itself is not
 * versioned.
 */
export function encodeFrame(message: WireMessage): Uint8Array {
  const json = JSON.stringify(encodeJsonTree(message, { undefinedValues: 'omit' }));
  const payload = new TextEncoder().encode(json);
  const frame = new Uint8Array(HEADER_SIZE + payload.byteLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, payload.byteLength, false); // big-endian
  frame.set(payload, HEADER_SIZE);
  return frame;
}

/**
 * Default cap on a single frame's payload size — 16 MiB.  Anything
 * larger is rejected by {@link FrameDecoder} before the buffer grows.
 *
 * **Why this exists (security):** the wire format prefixes each
 * payload with a 4-byte big-endian uint32, so a malicious or
 * malformed peer can claim a 4 GiB length and force the decoder to
 * either buffer up to that size (OOM) or wait indefinitely for the
 * rest of the bytes (DoS).  Capping at a sensible default closes
 * that vector; callers that genuinely send larger frames can raise
 * the cap via the `FrameDecoder` constructor or
 * `TcpTransport`'s options.
 */
export const DEFAULT_MAX_FRAME_BYTES = 16 * 1024 * 1024;

/**
 * Why {@link FrameDecoder.push} refused a peer's bytes: a length prefix past a
 * cap, a payload that is not JSON, or a JSON-tree payload the walker refused
 * as malformed or too deep.  `Transport` answers it by dropping the connection.
 *
 * A class of its own rather than a bare `Error` so that "the decoder refused
 * this input" can be told apart from a defect *inside* the decoder — a
 * `RangeError` out of a `DataView`, a stack overflow — by type rather than by
 * reading the message (#1369).  The generative properties in
 * `tests/unit/cluster/FrameDecoderFuzz.test.ts` assert exactly that over
 * arbitrary bytes, which a plain `Error` made impossible to state.  Where the
 * refusal came from the walker, its `SerializationError` is the `cause`.
 */
export class FrameDecodeError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'FrameDecodeError';
  }
}

/**
 * Incremental decoder that buffers bytes across multiple chunks and yields
 * whole frames.  TCP gives no message boundaries — the caller feeds bytes as
 * they arrive and collects whatever frames completed.
 *
 * **Frame-size cap (security):** the optional `maxFrameBytes`
 * constructor arg (default {@link DEFAULT_MAX_FRAME_BYTES}) rejects
 * frames whose claimed length-prefix exceeds the cap — before any
 * payload bytes are buffered.  An attacker claiming a 4 GiB frame
 * hits the cap immediately and the decoder throws, so neither OOM
 * nor an indefinite stall is possible.
 *
 * **Decode cost (security, #588):** the accumulator is a slab plus a read
 * cursor, not a `Uint8Array` rebuilt per chunk.  It used to be the latter —
 * `buffer = concat(buffer, chunk)` — which copies everything received so far
 * on *every* arriving chunk, so the work to assemble one frame was quadratic
 * in the number of chunks it was split into.  The peer chooses that split:
 * feeding a 16 MiB frame in ~1400-byte TCP-sized writes is ~12 000 chunks and
 * ≈ 100 GB of memcpy, an amplification of roughly 6000× on bytes the attacker
 * never had to send — and reachable before the `hello` gate, so no membership
 * was required.  Appending into a slab copies each byte once on arrival, which
 * makes the cost linear and the amplification 1×.
 */
export class FrameDecoder {
  /**
   * Bytes received and not yet decoded live in `slab[readOffset, writeOffset)`.
   * The two cursors are what remove the copy: a decoded frame advances
   * `readOffset` instead of reallocating, and the space it leaves is reclaimed
   * by the next compaction rather than by a fresh allocation.
   */
  private slab: Uint8Array = new Uint8Array(0);
  private readOffset = 0;
  private writeOffset = 0;
  private readonly maxFrameBytes: number;
  /**
   * Decode ceilings, applied at two points: `maxDocumentBytes` on the length
   * prefix, beside {@link maxFrameBytes}, and `maxNestingDepth` on the
   * tagged-JSON walk of an accepted frame.
   *
   * Separate from {@link maxFrameBytes} because the two bound different
   * things: a frame cap bounds the bytes a peer may make this node buffer, and
   * these bound the work it may make the *decoder* do with bytes that already
   * fit — a 16 MiB frame of `[[[[…` is inside every byte cap here and still
   * overflows the walker's stack without them (#880).
   */
  private readonly readConstraints: Required<ReadConstraintsOptionsType>;
  /** Which tags a frame may use — see `WireDecodeOptionsType` (#1303). */
  private readonly wireDecode: Required<WireDecodeOptionsType>;
  /** Refusals from the most recent {@link push}, cleared when the next one starts. */
  private refusals: RefusedTagError[] = [];
  /**
   * Frames this decoder refused for using a tag outside the allow-list, over
   * its whole life — the count beside the log line, for a test or a probe that
   * wants the number rather than the text.
   */
  refusedFrames = 0;

  constructor(
    maxFrameBytes: number = DEFAULT_MAX_FRAME_BYTES,
    readConstraints: ReadConstraintsOptions = {},
    wireDecode: WireDecodeOptions = {},
  ) {
    if (!Number.isFinite(maxFrameBytes) || maxFrameBytes < 1) {
      throw new Error(`FrameDecoder: maxFrameBytes must be a positive integer, got ${maxFrameBytes}`);
    }
    this.maxFrameBytes = Math.trunc(maxFrameBytes);
    this.readConstraints = {
      ...defaultReadConstraintsOptions,
      ...(readConstraints as Partial<ReadConstraintsOptionsType>),
    };
    new ReadConstraintsOptionsValidator().validate(this.readConstraints);
    this.wireDecode = {
      ...defaultWireDecodeOptions,
      ...(wireDecode as Partial<WireDecodeOptionsType>),
    };
    new WireDecodeOptionsValidator().validate(this.wireDecode);
  }

  /**
   * The frames the most recent {@link push} refused for using a tag outside the
   * allow-list, one error each, naming the tag.
   *
   * A pull rather than a callback so the decoder needs no logger and no idea
   * whose connection it serves: the transport, which knows the peer, reads this
   * right after `push` and logs it.  Cleared at the start of every `push`, so a
   * caller that never reads it holds no more than one chunk's worth.
   */
  lastRefusals(): readonly RefusedTagError[] {
    return this.refusals;
  }

  /**
   * Bytes of a frame this decoder is still holding — zero when the buffer has
   * drained exactly on a frame boundary.
   *
   * Exposed for the transport's stall deadline: "is a frame half-received?" is
   * the question that decides whether a silent socket is a peer between frames
   * (fine, that is most of them) or one holding memory it never intends to
   * complete (#588).
   */
  pendingBytes(): number {
    return this.writeOffset - this.readOffset;
  }

  push(chunk: Uint8Array): WireMessage[] {
    if (this.refusals.length > 0) this.refusals = [];
    this.append(chunk);
    const out: WireMessage[] = [];
    const decoder = new TextDecoder();
    while (this.pendingBytes() >= HEADER_SIZE) {
      const length = new DataView(
        this.slab.buffer, this.slab.byteOffset + this.readOffset, HEADER_SIZE,
      ).getUint32(0, false);
      if (length > this.maxFrameBytes) {
        // Reject BEFORE buffering — the attacker can't force an OOM
        // by claiming a 4 GiB frame.  Throwing here triggers
        // connection-shutdown in the transport layer.
        throw new FrameDecodeError(
          `wire frame claims length ${length} > maxFrameBytes ${this.maxFrameBytes} — `
          + `connection terminated to prevent OOM/DoS`,
        );
      }
      // The second bound on the same prefix, and the earliest point in the
      // framework at which `max-document-bytes` can be enforced at all: both
      // serializers check it against bytes that already exist, whereas here
      // the payload has not arrived yet.
      //
      // It answers a different question from the frame cap above — that one is
      // how many bytes this node will BUFFER for a transport, this one how
      // large a JSON document it will PARSE — and the difference matters most
      // on this path, because a frame goes to `JSON.parse` directly and never
      // through a serializer.  Without the check here the key governed every
      // untrusted decode in the process except the one whose bytes a hostile
      // peer actually chooses (#880).
      const documentCeiling = this.readConstraints.maxDocumentBytes;
      if (documentCeiling > 0 && length > documentCeiling) {
        throw new FrameDecodeError(
          `wire frame of ${length} bytes exceeds maxDocumentBytes ${documentCeiling} — `
          + `connection terminated before the document is buffered`,
        );
      }
      if (this.pendingBytes() < HEADER_SIZE + length) break;
      const payloadStart = this.readOffset + HEADER_SIZE;
      const json = decoder.decode(this.slab.subarray(payloadStart, payloadStart + length));
      this.readOffset = payloadStart + length;
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch (e) {
        throw new FrameDecodeError(`Invalid wire frame JSON: ${(e as Error).message}`, { cause: e });
      }
      // Reported separately from the parse failure: "the bytes were not JSON"
      // and "a tag in well-formed JSON was malformed" are different peers doing
      // different things, and the transport logs this reason to an operator.
      // A hostile peer can reach it — a malformed `__bytes__` is the cheapest
      // way to try — and it lands in the same `push` throw the transport
      // already answers by closing the connection.
      //
      // A tag outside the allow-list is the one decode failure that is NOT
      // that (#1303).  The frame was whole and well-formed and only asked for
      // a class this node will not build, so it is refused alone: its bytes are
      // already consumed, the frames after it in the chunk still decode, and
      // the connection stays.  An old node and a hostile one write the same
      // bytes here, and closing the link would hand either a cheap way to cost
      // a healthy peer every frame batched beside the one it sent.
      try {
        out.push(decodeJsonTree(parsed, {
          maxNestingDepth: this.readConstraints.maxNestingDepth,
          tags: this.wireDecode.admittedTags,
        }) as WireMessage);
      } catch (e) {
        if (e instanceof RefusedTagError) {
          this.refusals.push(e);
          this.refusedFrames += 1;
          continue;
        }
        throw new FrameDecodeError(`Invalid wire frame payload: ${(e as Error).message}`, { cause: e });
      }
    }
    this.reclaim();
    return out;
  }

  /* --------------------------- buffer management --------------------------- */

  private append(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    this.makeRoomFor(chunk.byteLength);
    this.slab.set(chunk, this.writeOffset);
    this.writeOffset += chunk.byteLength;
  }

  /**
   * Make `extra` bytes fit after {@link writeOffset}, compacting in place when
   * the slab is merely fragmented and growing only when it is genuinely too
   * small.
   *
   * **Sized from what arrived, never from what was claimed.**  Allocating
   * `HEADER_SIZE + length` the moment a header is read would be the obvious
   * pre-sizing, and it re-opens the vector the frame cap closed: a peer claims
   * just under the cap, sends no payload at all, and holds 16 MiB per
   * connection for free.  Doubling off received bytes gives the same amortised
   * cost with the resident size still bounded by what the peer actually paid
   * to send.
   */
  private makeRoomFor(extra: number): void {
    if (this.writeOffset + extra <= this.slab.byteLength) return;
    const pending = this.pendingBytes();
    const needed = pending + extra;
    if (needed <= this.slab.byteLength) {
      // The slab is big enough — the free space is just at the wrong end.
      this.slab.copyWithin(0, this.readOffset, this.writeOffset);
    } else {
      let capacity = Math.max(this.slab.byteLength, INITIAL_FRAME_BUFFER_BYTES);
      while (capacity < needed) capacity *= 2;
      // Doubling amortises many small growths, but rounding a slab that is
      // already frame-sized up to the next power of two would double the
      // per-connection ceiling this decoder exists to bound — so above one
      // whole frame the slab is sized to fit, not to the next step.
      const ceiling = Math.max(needed, HEADER_SIZE + this.maxFrameBytes);
      this.slab = replaceSlab(this.slab, this.readOffset, this.writeOffset, Math.min(capacity, ceiling));
    }
    this.readOffset = 0;
    this.writeOffset = pending;
  }

  /**
   * Hand a large slab back once the buffer has drained.
   *
   * A slab is as large as the biggest frame it ever had to hold, so without
   * this one oversized envelope pins that much memory per connection until the
   * peer disconnects.  Ordinary traffic never trips it: the buffer settles at
   * {@link INITIAL_FRAME_BUFFER_BYTES}, well under the retention bound, and is
   * reused for the life of the connection.
   */
  private reclaim(): void {
    if (this.readOffset !== this.writeOffset) return;
    this.readOffset = 0;
    this.writeOffset = 0;
    if (this.slab.byteLength > RETAINED_FRAME_BUFFER_BYTES) this.slab = new Uint8Array(0);
  }
}

/** Move `[start, end)` of `slab` into a fresh buffer of `capacity` bytes. */
function replaceSlab(slab: Uint8Array, start: number, end: number, capacity: number): Uint8Array {
  const grown = new Uint8Array(capacity);
  grown.set(slab.subarray(start, end), 0);
  return grown;
}

export const Protocol = {
  encodeFrame,
  NodeAddress: {
    toData: (a: NodeAddress): NodeAddressData => a.toJSON(),
    fromData: (d: NodeAddressData): NodeAddress => NodeAddress.fromJSON(d),
  },
};
