import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Envelope } from '../../../src/internal/Mailbox.js';
import { BoundedMailbox } from '../../../src/mailbox/BoundedMailbox.js';
import { PriorityMailbox } from '../../../src/mailbox/PriorityMailbox.js';

/**
 * #1292: `reportDrop` called every drop observer with nothing between it and
 * the sender.  `enqueue` runs on the sender's stack, inside `tell()`, so a
 * throwing `onDrop` failed the *sender* — an actor restarted because a
 * metrics callback on another actor's mailbox threw — and the observers after
 * it, the framework's own among them, never ran.  In `BoundedMailbox`'s
 * drop-head the throw also landed between evicting the head and admitting the
 * arrival, so two messages were lost for one counted drop.
 */

const envelope = (message: number): Envelope<number> => ({ message, sender: null });

function messages(mailbox: { dequeueUser(): Envelope<number> | undefined }): number[] {
  const out: number[] = [];
  for (let next = mailbox.dequeueUser(); next !== undefined; next = mailbox.dequeueUser()) out.push(next.message);
  return out;
}

const throwingOnDrop = (): void => {
  throw new Error('onDrop failed');
};

let printed: unknown[][] = [];
const originalError = console.error;
beforeEach(() => {
  printed = [];
  console.error = (...args: unknown[]): void => {
    printed.push(args);
  };
});
afterEach(() => {
  console.error = originalError;
});

describe('a throwing drop observer stays inside the mailbox (#1292)', () => {
  test('drop-head: the sender is not failed, and the arrival is still admitted', () => {
    const mailbox = new BoundedMailbox<number>({ capacity: 2, overflow: 'drop-head', onDrop: throwingOnDrop });
    mailbox.enqueue(envelope(1));
    mailbox.enqueue(envelope(2));

    expect(() => mailbox.enqueue(envelope(3))).not.toThrow();

    expect(messages(mailbox)).toEqual([2, 3]);
    expect(mailbox.droppedCount).toBe(1);
  });

  test('drop-new: the sender is not failed', () => {
    const mailbox = new BoundedMailbox<number>({ capacity: 1, overflow: 'drop-new', onDrop: throwingOnDrop });
    mailbox.enqueue(envelope(1));
    expect(() => mailbox.enqueue(envelope(2))).not.toThrow();
    expect(mailbox.droppedCount).toBe(1);
  });

  test('the observers after the throwing one still run', () => {
    const mailbox = new BoundedMailbox<number>({ capacity: 1, overflow: 'drop-new', onDrop: throwingOnDrop });
    const seen: number[] = [];
    mailbox.observeDrops((_reason, dropped) => {
      seen.push(dropped.message as number);
    });
    mailbox.enqueue(envelope(1));
    mailbox.enqueue(envelope(2));
    mailbox.enqueue(envelope(3));
    expect(seen).toEqual([2, 3]);
  });

  test('the throw is reported once per observer, with the error, and not once per drop', () => {
    const mailbox = new BoundedMailbox<number>({ capacity: 1, overflow: 'drop-new', onDrop: throwingOnDrop });
    mailbox.enqueue(envelope(1));
    for (const n of [2, 3, 4, 5]) mailbox.enqueue(envelope(n));
    expect(printed).toHaveLength(1);
    expect(String(printed[0]![0])).toContain('drop observer threw');
    expect((printed[0]!.find((arg) => arg instanceof Error) as Error).message).toBe('onDrop failed');
  });

  test('PriorityMailbox: a throwing onDrop does not fail the sender either', () => {
    const mailbox = new PriorityMailbox<number>({
      capacity: 1,
      priorityFor: (message) => message,
      onDrop: throwingOnDrop,
    });
    mailbox.enqueue(envelope(5));
    expect(() => mailbox.enqueue(envelope(1))).not.toThrow();
    expect(mailbox.droppedCount).toBe(1);
  });
});
