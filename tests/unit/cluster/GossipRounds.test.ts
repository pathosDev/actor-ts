import { describe, expect, test } from 'bun:test';
import { MAX_GOSSIP_ROUND_PARTS } from '../../../src/cluster/Constants.js';
import {
  GossipRoundAssembler,
  gossipWireBytes,
  splitGossipEntries,
  WIDEST_GOSSIP_ROUND_FIELDS,
} from '../../../src/cluster/GossipRounds.js';

/** One byte per character plus the separator, as the mediator measures a topic. */
const topicBytes = (topic: string): number => gossipWireBytes(topic) + 1;

describe('splitGossipEntries (#1305, #1261)', () => {
  test('a registry that fits is one frame', () => {
    const split = splitGossipEntries(['a', 'b', 'c'], 10, 1_000, topicBytes);
    expect(split.frames).toEqual([['a', 'b', 'c']]);
    expect(split.oversize).toBe(0);
    expect(split.tooManyParts).toBe(false);
  });

  test('an empty registry is still one frame, so "I hold nothing now" is sent', () => {
    expect(splitGossipEntries([], 10, 1_000, topicBytes).frames).toEqual([[]]);
  });

  test('frames never exceed the budget, and every entry lands in exactly one', () => {
    const entries = Array.from({ length: 50 }, (_, index) => `topic-${index}`);
    const envelope = 40;
    const budget = 120;
    const split = splitGossipEntries(entries, envelope, budget, topicBytes);
    expect(split.frames.length).toBeGreaterThan(1);
    for (const frame of split.frames) {
      const used = envelope + frame.reduce((sum, entry) => sum + topicBytes(entry), 0);
      expect(used).toBeLessThanOrEqual(budget);
    }
    expect(split.frames.flat()).toEqual(entries);
  });

  test('an entry larger than a frame on its own is left out and counted, not waited on', () => {
    const huge = 'h'.repeat(500);
    const split = splitGossipEntries(['a', huge, 'b'], 10, 100, topicBytes);
    expect(split.frames.flat()).toEqual(['a', 'b']);
    expect(split.oversize).toBe(1);
    expect(split.largestOversizeBytes).toBe(topicBytes(huge));
  });

  test('a registry needing more frames than a round may have is not split at all', () => {
    const entries = Array.from({ length: MAX_GOSSIP_ROUND_PARTS + 1 }, (_, index) => `t${index}`);
    // Room for one entry per frame.
    const split = splitGossipEntries(entries, 10, 10 + topicBytes('t99'), topicBytes);
    expect(split.tooManyParts).toBe(true);
    expect(split.frames).toEqual([]);
  });

  test('the widest round fields measure at least as wide as any real round', () => {
    const base = { kind: 'pubsub-gossip', entries: [] };
    const widest = gossipWireBytes({ ...base, ...WIDEST_GOSSIP_ROUND_FIELDS });
    const real = gossipWireBytes({ ...base, round: 123_456, part: 3, parts: 7 });
    expect(widest).toBeGreaterThanOrEqual(real);
  });
});

describe('GossipRoundAssembler (#1305, #1261)', () => {
  test('a frame with no round fields is a whole registry on its own', () => {
    const assembler = new GossipRoundAssembler<string>();
    expect(assembler.offer('a', {}, ['x'])).toEqual({ kind: 'complete', entries: ['x'] });
  });

  test('a round is applied only once every part has arrived, in part order', () => {
    const assembler = new GossipRoundAssembler<string>();
    expect(assembler.offer('a', { round: 1, part: 1, parts: 3 }, ['b'])).toEqual({ kind: 'pending' });
    expect(assembler.offer('a', { round: 1, part: 0, parts: 3 }, ['a'])).toEqual({ kind: 'pending' });
    expect(assembler.offer('a', { round: 1, part: 2, parts: 3 }, ['c']))
      .toEqual({ kind: 'complete', entries: ['a', 'b', 'c'] });
  });

  test('a round that lost a part is superseded by the next, never applied half', () => {
    const assembler = new GossipRoundAssembler<string>();
    assembler.offer('a', { round: 1, part: 0, parts: 2 }, ['old']);
    // Part 1 of round 1 never arrives.
    expect(assembler.offer('a', { round: 2, part: 0, parts: 2 }, ['new-0'])).toEqual({ kind: 'pending' });
    expect(assembler.offer('a', { round: 2, part: 1, parts: 2 }, ['new-1']))
      .toEqual({ kind: 'complete', entries: ['new-0', 'new-1'] });
  });

  test('senders are buffered apart', () => {
    const assembler = new GossipRoundAssembler<string>();
    assembler.offer('a', { round: 1, part: 0, parts: 2 }, ['a0']);
    assembler.offer('b', { round: 1, part: 0, parts: 2 }, ['b0']);
    expect(assembler.offer('a', { round: 1, part: 1, parts: 2 }, ['a1']))
      .toEqual({ kind: 'complete', entries: ['a0', 'a1'] });
  });

  test('a single-frame registry discards a round left half-buffered', () => {
    const assembler = new GossipRoundAssembler<string>();
    assembler.offer('a', { round: 1, part: 0, parts: 2 }, ['stale']);
    assembler.offer('a', {}, ['whole']);
    // The other half of the stale round must not complete anything now.
    expect(assembler.offer('a', { round: 1, part: 1, parts: 2 }, ['late'])).toEqual({ kind: 'pending' });
  });

  test('forget drops what a departed sender had buffered', () => {
    const assembler = new GossipRoundAssembler<string>();
    assembler.offer('a', { round: 1, part: 0, parts: 2 }, ['a0']);
    assembler.forget('a');
    expect(assembler.offer('a', { round: 1, part: 1, parts: 2 }, ['a1'])).toEqual({ kind: 'pending' });
  });

  test.each([
    [{ round: -1, part: 0, parts: 2 }],
    [{ round: 1.5, part: 0, parts: 2 }],
    [{ round: 1, part: 2, parts: 2 }],
    [{ round: 1, part: 0, parts: 0 }],
    [{ round: 1, part: 0, parts: MAX_GOSSIP_ROUND_PARTS + 1 }],
    [{ round: 1, part: 0 }],
  ])('round fields that describe no part of any round are refused: %o', (fields) => {
    const assembler = new GossipRoundAssembler<string>();
    expect(assembler.offer('a', fields, ['x']).kind).toBe('invalid');
  });
});
