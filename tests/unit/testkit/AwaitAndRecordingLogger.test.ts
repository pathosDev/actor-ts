/**
 * The waiting and log-capturing helpers the testkit ships (#1374), used the
 * way an application's test would: from the testkit barrel.
 *
 * `awaitCondition` itself has its own suite beside its re-export
 * (`tests/util/AwaitCondition.test.ts`); these cases cover what is new — the
 * retrying `awaitAssert`, and the recording logger's assertions.
 */
import { describe, expect, test } from 'bun:test';
import { Actor } from '../../../src/Actor.js';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { LogLevel } from '../../../src/Logger.js';
import * as testkit from '../../../src/testkit/index.js';
import { awaitAssert, awaitCondition, RecordingLogger } from '../../../src/testkit/index.js';

/** The message `promise` rejects with. */
async function failureOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected the call to fail');
}

describe('the testkit exports (#1374)', () => {
  test('awaitCondition, awaitAssert and RecordingLogger are exported, sleep is not', () => {
    expect(typeof testkit.awaitCondition).toBe('function');
    expect(typeof testkit.awaitAssert).toBe('function');
    expect(typeof testkit.RecordingLogger).toBe('function');
    expect('sleep' in testkit).toBe(false);
  });
});

describe('awaitAssert', () => {
  test('retries a throwing assertion until it holds, and returns its value', async () => {
    let calls = 0;

    const value = await awaitAssert(
      () => {
        calls++;
        expect(calls).toBeGreaterThanOrEqual(3);
        return calls;
      },
      { timeoutMs: 1_000, intervalMs: 1 },
    );

    expect(value).toBe(3);
  });

  test('a timeout carries the last failure as its cause and in its message', async () => {
    const failure = await failureOf(
      awaitAssert(
        () => {
          expect('pending').toBe('shipped');
        },
        { timeoutMs: 30, intervalMs: 5, label: 'the order shipped' },
      ),
    );

    expect(failure.message).toContain('awaitAssert: the order shipped still failed after 30ms');
    expect(failure.message).toContain('shipped');
    expect(failure.cause).toBeInstanceOf(Error);
  });

  test('unlike awaitCondition, which fails at once on a throwing predicate', async () => {
    let calls = 0;
    const failure = await failureOf(
      awaitCondition(
        () => {
          calls++;
          throw new Error('broken check');
        },
        { timeoutMs: 1_000 },
      ),
    );

    expect(failure.message).toBe('broken check');
    expect(calls).toBe(1);
  });
});

describe('RecordingLogger', () => {
  test('records every level, through withSource and withFields children', () => {
    const logger = new RecordingLogger(LogLevel.Warn);
    logger.withSource('actor-ts://app/user/a').debug('from a child');
    logger.withFields({ requestId: 'r-1' }).error('from another');

    expect(logger.records).toEqual([
      { level: 'debug', message: 'from a child' },
      { level: 'error', message: 'from another' },
    ]);
    expect(logger.find('error', /another/)).toHaveLength(1);
  });

  test('expectLogged finds a record, and its failure lists what was logged at that level', async () => {
    const logger = new RecordingLogger();
    logger.warn('no seeds configured — forming a cluster of one');

    const found = await logger.expectLogged('warn', /no seeds/);
    expect(found.message).toContain('cluster of one');

    const failure = await failureOf(logger.expectLogged('warn', 'lease lost'));
    expect(failure.message).toContain('expected a warn record matching "lease lost"');
    expect(failure.message).toContain('no seeds configured');
  });

  test('with a block, only what the block logged counts', async () => {
    const logger = new RecordingLogger();
    logger.warn('before the block');

    const failure = await failureOf(
      logger.expectLogged('warn', 'before', () => {
        logger.info('inside');
      }),
    );
    expect(failure.message).toContain('during the block');

    await logger.expectLogged('warn', 'inside', async () => {
      logger.warn('inside, at last');
    });
    await logger.expectNotLogged('error', undefined, () => {
      logger.warn('still no error');
    });
  });

  test('expectNotLogged fails on a matching record', async () => {
    const logger = new RecordingLogger();
    logger.error('the journal is unavailable');

    const failure = await failureOf(logger.expectNotLogged('error', /journal/));

    expect(failure.message).toContain('but got: the journal is unavailable');
  });

  test('a system logs through it, so a test can assert on what an actor logged', async () => {
    const logger = new RecordingLogger();
    const system = ActorSystem.create('recording', ActorSystemOptions.create().withLogger(logger));
    class Grumpy extends Actor<string> {
      override onReceive(message: string): void {
        this.log.warn(`refusing ${message}`);
      }
    }
    try {
      await logger.expectLogged('warn', 'refusing tea', async () => {
        system.spawn(Grumpy, 'grumpy').tell('tea');
        await awaitCondition(() => logger.find('warn', 'refusing').length > 0, { label: 'the actor logged' });
      });
    } finally {
      await system.terminate();
    }
  });
});
