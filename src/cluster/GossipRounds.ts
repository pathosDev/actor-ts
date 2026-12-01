import { encodeJsonTree } from '../serialization/JsonTree.js';
import { MAX_GOSSIP_ROUND_PARTS } from './Constants.js';

/**
 * Registry gossip that does not fit in one frame (#1305, #1261).
 *
 * The Receptionist and the pub-sub mediator each gossip their whole local
 * registry, and the receiver *replaces* the sender's contribution with what a
 * frame holds — that is how a deregistration or an unsubscribe propagates.  So
 * the slicing `DistributedData` uses (#691) is not available here: a frame
 * carrying part of the registry would read as "everything else is gone".
 *
 * Instead a registry too large for one frame is sent as a **round**: a run of
 * frames to one peer, in one tick, numbered `part` of `parts` under one
 * `round` id.  The receiver holds the parts and replaces the sender's
 * contribution only when the round is complete.  Frames on one connection are
 * ordered, so the parts arrive in order; a round that loses a part is
 * superseded by the sender's next round rather than applied half.
 *
 * A registry that fits in one frame is sent exactly as before, with no round
 * fields, so the frame a node sends in the ordinary case is unchanged on the
 * wire.
 */

/** The fields a frame of a multi-part round carries.  All three or none. */
export type GossipRoundFields = {
  readonly round?: number;
  readonly part?: number;
  readonly parts?: number;
};

/** How a registry was laid out over frames, and what could not go anywhere. */
export type GossipSplit<E> = {
  /** One entry list per frame; a single list means no round fields are needed. */
  readonly frames: ReadonlyArray<ReadonlyArray<E>>;
  /** Entries larger than a frame on their own, and the largest of them in bytes. */
  readonly oversize: number;
  readonly largestOversizeBytes: number;
  /** The registry needed more than {@link MAX_GOSSIP_ROUND_PARTS} frames, so none is sent. */
  readonly tooManyParts: boolean;
};

const utf8 = new TextEncoder();

/**
 * Bytes `value` takes on the wire, measured the way `encodeFrame` encodes it —
 * `encodeJsonTree` with `undefinedValues: 'omit'`, `JSON.stringify`, UTF-8 —
 * because a budget checked against another serialisation is not a budget.
 */
export function gossipWireBytes(value: unknown): number {
  return utf8.encode(JSON.stringify(encodeJsonTree(value, { undefinedValues: 'omit' }))).byteLength;
}

/**
 * The widest round fields a frame can carry, for measuring an envelope: a
 * budget measured against narrower numbers would come in low on exactly the
 * frames near the cap.
 */
export const WIDEST_GOSSIP_ROUND_FIELDS: Required<GossipRoundFields> = {
  round: Number.MAX_SAFE_INTEGER,
  part: MAX_GOSSIP_ROUND_PARTS,
  parts: MAX_GOSSIP_ROUND_PARTS,
};

/**
 * Lay `entries` out over frames of at most `budget` payload bytes.
 *
 * `envelopeBytes` is what a frame costs with no entries in it — measured with
 * {@link WIDEST_GOSSIP_ROUND_FIELDS} — and `entryBytes` what one entry adds,
 * separator included.  Both err high, never low: the receiver compares the
 * length prefix with `>`, and a frame one byte over its cap is dropped.
 *
 * An entry too large for a frame of its own is left out and counted, rather
 * than parked on, which would starve every entry behind it.
 */
export function splitGossipEntries<E>(
  entries: ReadonlyArray<E>,
  envelopeBytes: number,
  budget: number,
  entryBytes: (entry: E) => number,
): GossipSplit<E> {
  const frames: E[][] = [];
  let current: E[] = [];
  let used = envelopeBytes;
  let oversize = 0;
  let largestOversizeBytes = 0;
  for (const entry of entries) {
    const bytes = entryBytes(entry);
    if (envelopeBytes + bytes > budget) {
      oversize++;
      largestOversizeBytes = Math.max(largestOversizeBytes, bytes);
      continue;
    }
    if (used + bytes > budget) {
      frames.push(current);
      current = [];
      used = envelopeBytes;
    }
    current.push(entry);
    used += bytes;
  }
  // An empty registry is still one frame: it is how "I hold nothing now"
  // reaches a peer that still lists this node's last registration.
  frames.push(current);
  const tooManyParts = frames.length > MAX_GOSSIP_ROUND_PARTS;
  return { frames: tooManyParts ? [] : frames, oversize, largestOversizeBytes, tooManyParts };
}

/** A round is complete: replace the sender's contribution with these entries. */
type CompleteRound<E> = { readonly kind: 'complete'; readonly entries: ReadonlyArray<E> };
/** A part of a round that is still missing others; nothing to apply yet. */
type PendingRound = { readonly kind: 'pending' };
/** Round fields that do not describe a part of any round; the frame is dropped. */
type InvalidRound = { readonly kind: 'invalid'; readonly reason: string };
export type GossipRoundOutcome<E> = CompleteRound<E> | PendingRound | InvalidRound;

type BufferedRound<E> = {
  readonly round: number;
  readonly parts: number;
  readonly received: Map<number, ReadonlyArray<E>>;
};

/**
 * The receiving half: holds each sender's parts until its round is complete.
 *
 * One buffered round per sender.  A frame of a different round discards the
 * one buffered, because the sender only starts a new round once it has sent
 * every part of the previous one: a gap means a part was lost, and the newer
 * round supersedes the incomplete one.  What one sender can make this hold is
 * bounded by {@link MAX_GOSSIP_ROUND_PARTS} frames.
 */
export class GossipRoundAssembler<E> {
  private readonly buffered = new Map<string, BufferedRound<E>>();

  /**
   * Take one frame's entries.  A frame with no round fields is a whole
   * registry on its own and completes at once, discarding any buffered round.
   */
  offer(sender: string, fields: GossipRoundFields, entries: ReadonlyArray<E>): GossipRoundOutcome<E> {
    const { round, part, parts } = fields;
    if (round === undefined && part === undefined && parts === undefined) {
      this.buffered.delete(sender);
      return { kind: 'complete', entries };
    }
    const problem = describeInvalidRound(round, part, parts);
    if (problem !== null) return { kind: 'invalid', reason: problem };
    let buffer = this.buffered.get(sender);
    if (buffer === undefined || buffer.round !== round || buffer.parts !== parts) {
      buffer = { round: round!, parts: parts!, received: new Map() };
      this.buffered.set(sender, buffer);
    }
    buffer.received.set(part!, entries);
    if (buffer.received.size < buffer.parts) return { kind: 'pending' };
    this.buffered.delete(sender);
    const all: E[] = [];
    for (let index = 0; index < buffer.parts; index++) all.push(...buffer.received.get(index)!);
    return { kind: 'complete', entries: all };
  }

  /** Drop whatever `sender` had buffered — it left the cluster. */
  forget(sender: string): void {
    this.buffered.delete(sender);
  }
}

function describeInvalidRound(
  round: number | undefined,
  part: number | undefined,
  parts: number | undefined,
): string | null {
  if (!Number.isSafeInteger(round) || round! < 0) return 'round is not a non-negative integer';
  if (!Number.isSafeInteger(parts) || parts! < 1 || parts! > MAX_GOSSIP_ROUND_PARTS) {
    return `parts is not an integer from 1 to ${MAX_GOSSIP_ROUND_PARTS}`;
  }
  if (!Number.isSafeInteger(part) || part! < 0 || part! >= parts!) return 'part is not an index into parts';
  return null;
}
