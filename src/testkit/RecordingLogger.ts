/**
 * A `Logger` that keeps what it is told, so a test can assert on logging
 * (#1374).
 *
 * "This misconfiguration produces a warning" was untestable from outside the
 * repository: nothing in the framework captured log records.  Hand one of
 * these to `ActorSystemOptions.withLogger(...)` and read it back.
 *
 *   const logger = new RecordingLogger();
 *   const system = ActorSystem.create('app', ActorSystemOptions.create().withLogger(logger));
 *   await logger.expectLogged('warn', /no seeds configured/, async () => {
 *     await Cluster.join(system, clusterOptions);
 *   });
 *
 * Children made by `withSource` / `withFields` — what the system hands each
 * actor and subsystem — write into the same list, so one logger sees
 * everything the system logs.  Every call is kept whatever `level` says: the
 * level is what the system reads to decide what to log, and a recorder that
 * filtered again would hide the very lines a test is after.
 */
import type { LogContextData } from '../LogContext.js';
import { LogLevel, type Logger } from '../Logger.js';

/** The four levels a `Logger` writes at, as recorded. */
export type RecordedLogLevel = 'debug' | 'info' | 'warn' | 'error';

/** One call a {@link RecordingLogger} was given. */
export type RecordedLog = {
  readonly level: RecordedLogLevel;
  readonly message: string;
};

/** What a recorded message is matched against: a substring, or a regular expression. */
export type LogMessageMatcher = string | RegExp;

export class RecordingLogger implements Logger {
  private readonly sink: RecordedLog[];

  constructor(
    readonly level: LogLevel = LogLevel.Debug,
    root: RecordingLogger | null = null,
  ) {
    this.sink = root === null ? [] : root.sink;
  }

  /** Every record so far, oldest first — this logger's and its children's. */
  get records(): readonly RecordedLog[] {
    return this.sink;
  }

  /** Forget everything recorded so far. */
  clear(): void {
    this.sink.length = 0;
  }

  /** The records at `level` whose message matches `message` (all of that level when omitted). */
  find(level: RecordedLogLevel, message?: LogMessageMatcher): RecordedLog[] {
    return this.sink.filter((record) => record.level === level && matches(record.message, message));
  }

  /**
   * Assert that a record at `level` matching `message` was logged — while
   * `during` ran, when given, otherwise at any point so far.  Returns the
   * first such record.  The failure lists what was logged at that level, so
   * a near miss in the wording shows up in the message.
   */
  async expectLogged(level: RecordedLogLevel, message: LogMessageMatcher, during?: () => unknown): Promise<RecordedLog> {
    const window = await this.window(during);
    const found = window.find((record) => record.level === level && matches(record.message, message));
    if (found !== undefined) return found;
    const atLevel = window.filter((record) => record.level === level).map((record) => `  ${record.message}`);
    throw new Error(
      `RecordingLogger: expected a ${level} record matching ${describe(message)}${during ? ' during the block' : ''}, `
        + (atLevel.length === 0 ? `but nothing was logged at ${level}` : `but ${level} had only:\n${atLevel.join('\n')}`),
    );
  }

  /**
   * Assert that no record at `level` matching `message` (any message, when
   * omitted) was logged — while `during` ran, when given, otherwise so far.
   */
  async expectNotLogged(level: RecordedLogLevel, message?: LogMessageMatcher, during?: () => unknown): Promise<void> {
    const window = await this.window(during);
    const found = window.find((record) => record.level === level && matches(record.message, message));
    if (found === undefined) return;
    throw new Error(
      `RecordingLogger: expected no ${level} record${message === undefined ? '' : ` matching ${describe(message)}`}`
        + `${during ? ' during the block' : ''}, but got: ${found.message}`,
    );
  }

  debug(message: string): void {
    this.record('debug', message);
  }
  info(message: string): void {
    this.record('info', message);
  }
  warn(message: string): void {
    this.record('warn', message);
  }
  error(message: string): void {
    this.record('error', message);
  }

  withSource(_source: string): Logger {
    return new RecordingLogger(this.level, this);
  }
  withFields(_fields: LogContextData): Logger {
    return new RecordingLogger(this.level, this);
  }

  private record(level: RecordedLogLevel, message: string): void {
    this.sink.push({ level, message });
  }

  /** The records `during` added, or every record when there is no block. */
  private async window(during: (() => unknown) | undefined): Promise<readonly RecordedLog[]> {
    if (during === undefined) return this.sink;
    const from = this.sink.length;
    await during();
    return this.sink.slice(from);
  }
}

function matches(text: string, matcher: LogMessageMatcher | undefined): boolean {
  if (matcher === undefined) return true;
  return typeof matcher === 'string' ? text.includes(matcher) : matcher.test(text);
}

function describe(matcher: LogMessageMatcher): string {
  return typeof matcher === 'string' ? JSON.stringify(matcher) : String(matcher);
}
