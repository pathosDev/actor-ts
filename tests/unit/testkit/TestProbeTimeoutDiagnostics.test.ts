/**
 * A timed-out probe expectation says what it was waiting for (#1011).
 *
 * `expectMessage` captured its expectation and lost it one call later: on a
 * timeout `receiveOne` rejected before the comparison ran, and the error came
 * from the generic wait, which knew only the budget — `TestProbe timeout after
 * 3000ms`, with no expected value, no probe, nothing about what it had seen.
 * That is the failure a dropped `tell` or a mis-wired router produces, which
 * is most of them.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { TestKit } from '../../../src/testkit/TestKit.js';
import { TestProbeOptions } from '../../../src/testkit/TestProbeOptions.js';

class Pong {
  constructor(readonly id: number) {}
}

let kit: TestKit | null = null;

afterEach(async () => {
  await kit?.shutdown();
  kit = null;
});

function probeNamed(name: string) {
  kit = TestKit.create('probe-diagnostics');
  return kit.createTestProbe(TestProbeOptions.create().withName(name));
}

/** The message `promise` rejects with. */
async function failureOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error('expected the call to fail');
}

describe('a probe timeout says what it was waiting for (#1011)', () => {
  test('expectMessage names the expected value, the probe and the last sender', async () => {
    const probe = probeNamed('replies');

    const message = await failureOf(probe.expectMessage({ kind: 'pong' }, 20));

    expect(message).toContain('expectMessage:');
    expect(message).toContain('TestProbe(replies)');
    expect(message).toContain('timeout after 20ms');
    expect(message).toContain('waiting for {"kind":"pong"}');
    expect(message).toContain('last sender <none>');
  });

  test('expectMessageType names the expected class', async () => {
    const probe = probeNamed('typed');

    const message = await failureOf(probe.expectMessageType(Pong, 20));

    expect(message).toContain('expectMessageType:');
    expect(message).toContain('waiting for an instance of Pong');
  });

  test('receiveN names which of the n it was waiting for', async () => {
    const probe = probeNamed('batch');
    probe.tell('first');
    probe.tell('second');

    const message = await failureOf(probe.receiveN(5, 20));

    expect(message).toContain('receiveN:');
    expect(message).toContain('waiting for message 3 of 5');
  });

  test('fishForMessage says how much arrived without matching', async () => {
    const probe = probeNamed('fishing');
    probe.tell('noise');
    // Part-way through the window, so the wait that finally times out is a
    // remainder of it — and the error still has to report the whole window.
    setTimeout(() => probe.tell('more noise'), 30);

    const message = await failureOf(probe.fishForMessage((m) => m === 'signal', 80));

    expect(message).toContain('fishForMessage:');
    expect(message).toContain('timeout after 80ms');
    expect(message).toContain('2 received and discarded so far');
  });

  test('the wrong-message path is unchanged', async () => {
    const probe = probeNamed('wrong');
    probe.tell({ kind: 'ping' });

    const message = await failureOf(probe.expectMessage({ kind: 'pong' }, 20));

    expect(message).toBe('expectMessage: expected {"kind":"pong"} but got {"kind":"ping"}');
  });
});
