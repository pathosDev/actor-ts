import { describe, expect, test } from 'bun:test';
import { after } from '../../../src/pattern/After.js';

/**
 * #927: `after(...).cancel()` rejected the promise, and the reason a caller
 * cancels is that they no longer want the result — so there is usually no
 * `.catch` attached, and on Node an unhandled rejection ends the process under
 * the default `--unhandled-rejections=throw`.  The documented idiom must not
 * be able to do that; a caller who is still awaiting must still learn of it.
 */

/** Let pending rejections surface as `unhandledRejection` events. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 20));

describe('after(...).cancel() (#927)', () => {
  test('cancel with no handler attached raises no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      const delayed = after(5_000, async () => 'never');
      delayed.cancel();
      await settle();
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  test('a caller awaiting the promise still learns it was cancelled', async () => {
    const delayed = after(5_000, async () => 'never');
    const outcome = delayed.then(
      () => 'resolved',
      (error: Error) => error.message,
    );
    delayed.cancel();
    expect(await outcome).toBe('after: cancelled');
  });

  test('the factory never runs after a cancel', async () => {
    let ran = false;
    const delayed = after(5, async () => {
      ran = true;
      return 1;
    });
    delayed.cancel();
    await settle();
    expect(ran).toBe(false);
  });
});
