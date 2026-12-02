/**
 * #1256: the `ActorSystem` constructor attaches the logger to the scheduler
 * early and validates later subsystems after it, with nothing in between to
 * undo the attach.  A `BatchingSink` arms a fixed-rate ticker on attach, so an
 * invalid value read after it — a dead-letter option, from the builder or from
 * HOCON — threw out of `create` with the ticker still armed: the process
 * printed the error and then hung instead of exiting.
 *
 * The logger below stands in for such a sink: it arms a ticker on the
 * scheduler it is handed and records whether it was closed.
 */
import { describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../src/ActorSystemOptions.js';
import type { LogContextData } from '../../src/LogContext.js';
import { LogLevel, type Logger } from '../../src/Logger.js';
import type { Cancellable, Scheduler } from '../../src/Scheduler.js';
import { OptionsError } from '../../src/util/OptionsValidator.js';

class TickingLogger implements Logger {
  level = LogLevel.Off;
  ticker: Cancellable | null = null;
  closed = 0;

  attach(context: { scheduler?: Scheduler }): void {
    this.ticker = context.scheduler?.scheduleAtFixedRateFunction(1_000, 1_000, () => {}) ?? null;
  }

  /** Deliberately leaves its ticker alone, so the test sees what the system itself released. */
  async close(): Promise<void> {
    this.closed += 1;
  }

  debug(): void {}
  info(): void {}
  warn(): void {}
  error(): void {}
  withSource(_source: string): Logger {
    return this;
  }
  withFields(_fields: LogContextData): Logger {
    return this;
  }
}

function createWith(
  configure: (options: ReturnType<typeof ActorSystemOptions.create>) => ReturnType<typeof ActorSystemOptions.create>,
): { error: unknown; logger: TickingLogger } {
  const logger = new TickingLogger();
  let error: unknown;
  try {
    ActorSystem.create('1256-failed-construction', configure(ActorSystemOptions.create().withLogger(logger)));
  } catch (caught) {
    error = caught;
  }
  return { error, logger };
}

describe('a construction that fails after the logger is attached releases it (#1256)', () => {
  test('an invalid withDeadLetters value: the ticker is cleared and the logger closed', () => {
    const { error, logger } = createWith((options) => options.withDeadLetters({ maxEntries: -1 }));
    expect(error).toBeInstanceOf(OptionsError);
    expect(logger.ticker).not.toBeNull();
    expect(logger.ticker!.isCancelled).toBe(true);
    expect(logger.closed).toBe(1);
  });

  test('the same value through HOCON is released the same way', () => {
    const { error, logger } = createWith((options) =>
      options.withConfig({
        'actor-ts': { 'dead-letters': { 'max-entries': -1 } },
      }),
    );
    expect(error).toBeDefined();
    expect(logger.ticker!.isCancelled).toBe(true);
    expect(logger.closed).toBe(1);
  });

  test('a successful construction is not touched', async () => {
    const logger = new TickingLogger();
    const system = ActorSystem.create('1256-ok', ActorSystemOptions.create().withLogger(logger));
    expect(logger.ticker!.isCancelled).toBe(false);
    expect(logger.closed).toBe(0);
    await system.terminate();
  });
});
