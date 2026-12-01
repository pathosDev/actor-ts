/**
 * Base class for per-options validators — the `XOptionsValidator` half of
 * the `XOptions.ts` pattern (see `OptionsBuilder` for the builder half).
 *
 * Before this module existed, option values were checked ad hoc inside
 * individual consumers (and sometimes only on the HOCON path), so a value
 * supplied via the builder or a plain object could bypass a check entirely.
 * A validator runs ONCE, at consume time, on the MERGED settings — after
 * `{ ...defaults, ...options }` / `mergeOptions` — so every input path
 * (builder, plain object, HOCON) hits the same rules, and cross-field
 * rules see the final resolved values.
 *
 * Subclasses implement {@link rules} using the protected check helpers.
 * The helpers take only the FIELD NAME (typo-checked against `T` via
 * {@link KeysMatching}) and read the value from the settings under
 * validation themselves — the name is what the error message needs, and
 * the value cannot be recovered from at runtime if only the value were
 * passed.  Every helper is a no-op when the field is `undefined`: an
 * unset optional always passes (mirroring `stripUndefined` in
 * `mergeOptions`); required-ness is enforced elsewhere (e.g.
 * `BrokerActor.requiredOptions()`).
 *
 * Cross-field rules are plain imperative code at the end of `rules(s)` —
 * guard the participants against `undefined`, then call {@link fail}.
 *
 * Validator instances are throwaway check helpers; the short-lived
 * settings reference held during {@link validate} is harmless (JS is
 * single-threaded and `rules` never re-enters `validate`).
 */
import { MAX_TIMER_DELAY_MS } from './Constants.js';
import { redactUrlCredentials } from './RedactUrlCredentials.js';
import { safeStringify } from './SafeStringify.js';

/**
 * An option value that is well-typed but outside its domain — regardless
 * of whether it arrived via the builder, a plain object, or HOCON.
 * (Missing required broker options keep throwing `BrokerOptionsError`;
 * malformed HOCON keeps throwing `ConfigError` — this error is only for
 * domain validity of present values.)
 */
export class OptionsError extends Error {
  constructor(
    message: string,
    /** Options family the value belongs to, e.g. `'MqttOptions'`. */
    readonly options: string,
    /** Offending field (dotted path for nested fields). */
    readonly field: string,
    /** The rejected value. */
    readonly value?: unknown,
  ) {
    super(message);
    this.name = 'OptionsError';
  }

  /**
   * Render a rejected value for the `(got …)` tail of a message.
   *
   * A `static` on the error rather than a second module export, so every site
   * that builds one of these — {@link OptionsValidator.fail}, and the two
   * written-out guards that have no validator to belong to
   * (`ActorRef.ask`'s `assertAskTimeout`, `Behaviors.withStash`'s
   * `assertStashCapacity`) — spells a value the same way.  They did not: the
   * validator quoted strings and the two guards used a bare `String`, so
   * `withStash('10')` reported `got 10` and told a JavaScript caller their
   * `10` had been rejected for not being an integer.  That is precisely the
   * arrival path the guards' comments say the `Number.isInteger` /
   * `Number.isFinite` checks exist to catch, so the diagnostic that reports it
   * has to be the one that survives it.
   *
   * Numbers go through `String` and everything else through
   * {@link safeStringify}, and the split is the whole rule.  `String` is right
   * for a number and only for a number: it is the only renderer that keeps
   * `NaN` and `Infinity` legible, both of which `JSON.stringify` flattens to
   * `null` — and those two are the values these guards exist for.  For
   * everything else `String` is what loses the diagnostic: a string arrives
   * indistinguishable from the number it looks like, and `String([])` is the
   * empty string, so an array capacity reported as `got ` named nothing at
   * all.  `safeStringify` rather than `JSON.stringify` because this runs on a
   * path that is already failing — a circular object or a `BigInt` must not
   * replace the error being reported with one thrown from inside the
   * reporting.
   */
  static renderValue(value: unknown): string {
    return typeof value === 'number' ? String(value) : safeStringify(value);
  }
}

/**
 * Keys of `T` whose (non-nullable) value type is assignable to `V` —
 * makes e.g. `positiveNumber` on a string field a compile error, and any
 * typo in a field name one too.
 */
type KeysMatching<T, V> = {
  [K in keyof T]-?: NonNullable<T[K]> extends V ? K : never;
}[keyof T] & string;

/** Why {@link OptionsValidator.timerCeiling} refuses a value — shared by validators that check a nested field by hand. */
export const TIMER_CEILING_REASON = `must be at most MAX_TIMER_DELAY_MS (${MAX_TIMER_DELAY_MS} ms) — a host timer `
  + 'cannot hold a longer delay and fires it after about 1 ms';

/** Whether `value` is a number past what a host timer holds (#1764). */
export function exceedsTimerCeiling(value: unknown): boolean {
  return typeof value === 'number' && value > MAX_TIMER_DELAY_MS;
}

export abstract class OptionsValidator<T extends object> {
  /** Options under validation — only set for the duration of {@link validate}. */
  private s: Partial<T> | undefined;

  protected constructor(
    /** Options family, prefixed to every error message, e.g. `'MqttOptions'`. */
    private readonly optionsName: string,
  ) {}

  /**
   * Check the (merged) settings; throws {@link OptionsError} on the first
   * violation.  Unset (`undefined`) fields always pass.
   */
  validate(settings: Partial<T>): void {
    this.s = settings;
    try {
      this.rules(settings);
    } finally {
      this.s = undefined;
    }
  }

  /**
   * Subclass: the field and cross-field rules.  `s` is the same object
   * passed to {@link validate} — use it for cross-field guards; the
   * per-field helpers read from it implicitly.
   */
  protected abstract rules(s: Partial<T>): void;

  /* --------------------------- check helpers --------------------------- */
  /* All helpers: no-op when the field is undefined, throw OptionsError    */
  /* otherwise the value violates the rule.                                */

  /** Finite and `> 0` — durations, intervals, factors. */
  protected positiveNumber(field: KeysMatching<T, number>): void {
    const value = this.read(field);
    if (value === undefined) return;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      this.fail(field, 'must be a positive finite number', value);
    }
  }

  /** Integer `>= 1` — counts like quorum sizes, shard counts, retries. */
  protected positiveInt(field: KeysMatching<T, number>): void {
    const value = this.read(field);
    if (value === undefined) return;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      this.fail(field, 'must be an integer >= 1', value);
    }
  }

  /** Finite and `>= 0`. */
  protected nonNegativeNumber(field: KeysMatching<T, number>): void {
    const value = this.read(field);
    if (value === undefined) return;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      this.fail(field, 'must be a non-negative finite number', value);
    }
  }

  /** Integer `>= 0` — buffer limits, logical DB indexes. */
  protected nonNegativeInt(field: KeysMatching<T, number>): void {
    const value = this.read(field);
    if (value === undefined) return;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
      this.fail(field, 'must be an integer >= 0', value);
    }
  }

  /** Finite number in `[min, max]` (inclusive). */
  protected numberInRange(field: KeysMatching<T, number>, min: number, max: number): void {
    const value = this.read(field);
    if (value === undefined) return;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
      this.fail(field, `must be a number in [${min}, ${max}]`, value);
    }
  }

  /**
   * At most {@link MAX_TIMER_DELAY_MS} (~24.9 days) — for a delay that ends up
   * in a host timer (#1764).  `setTimeout` and `setInterval` cannot hold a
   * longer one: Bun and Node arm it as 1 ms behind a warning, Deno wraps it, so
   * a 30-day timeout fired at once.  Only the ceiling: pair it with
   * {@link positiveNumber} or another lower bound, which this does not repeat.
   */
  protected timerCeiling(field: KeysMatching<T, number>): void {
    const value = this.read(field);
    if (!exceedsTimerCeiling(value)) return;
    this.fail(field, TIMER_CEILING_REASON, value);
  }

  /** Integer TCP/UDP port, `1–65535`. */
  protected port(field: KeysMatching<T, number>): void {
    const value = this.read(field);
    if (value === undefined) return;
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
      this.fail(field, 'must be an integer port in [1, 65535]', value);
    }
  }

  /** Exactly one of the allowed literals — enum-like fields. */
  protected oneOf<K extends keyof T & string>(
    field: K,
    allowed: readonly NonNullable<T[K]>[],
  ): void {
    const value = this.read(field);
    if (value === undefined) return;
    if (!allowed.includes(value as NonNullable<T[K]>)) {
      this.fail(
        field,
        `must be one of ${allowed.map((a) => OptionsError.renderValue(a)).join(', ')}`,
        value,
      );
    }
  }

  /** Non-empty string. */
  protected nonEmptyString(field: KeysMatching<T, string>): void {
    const value = this.read(field);
    if (value === undefined) return;
    if (typeof value !== 'string' || value.length === 0) {
      this.fail(field, 'must be a non-empty string', value);
    }
  }

  /** Array with at least one entry. */
  protected nonEmptyArray(field: KeysMatching<T, readonly unknown[]>): void {
    const value = this.read(field);
    if (value === undefined) return;
    if (!Array.isArray(value) || value.length === 0) {
      this.fail(field, 'must contain at least one entry', value);
    }
  }

  /**
   * Parseable URL (via `new URL()`), optionally restricted to the given
   * protocols (without the trailing `:`, e.g. `['mqtt', 'mqtts']`).
   */
  protected url(field: KeysMatching<T, string>, protocols?: readonly string[]): void {
    const value = this.read(field);
    if (value === undefined) return;
    // Never report the value as given: a connection URL carries its password
    // inline (`amqp://user:pass@host`), and this message is logged at ERROR
    // by ActorCell when it fails a broker's preStart (#590).  Redaction
    // happens here, at the rule, rather than in `fail` keyed on the field
    // name — `credentials` on CorsOptions is a boolean flag, and suppressing
    // *its* value would only cost a diagnostic.
    const redacted = typeof value === 'string' ? redactUrlCredentials(value) : value;
    let parsed: URL;
    try {
      parsed = new URL(value as string);
    } catch {
      this.fail(field, 'must be a valid URL', redacted);
    }
    if (protocols !== undefined) {
      const protocol = parsed.protocol.replace(/:$/, '');
      if (!protocols.includes(protocol)) {
        this.fail(field, `must use protocol ${protocols.join(', ')}`, redacted);
      }
    }
  }

  /**
   * Throw a formatted {@link OptionsError} — for cross-field and other
   * bespoke rules.  `field` is free-form so nested paths like
   * `'reconnect.initialDelayMs'` work.
   */
  protected fail(field: string, reason: string, value?: unknown): never {
    const got = arguments.length >= 3 ? ` (got ${OptionsError.renderValue(value)})` : '';
    throw new OptionsError(
      `${this.optionsName}: ${field} ${reason}${got}`,
      this.optionsName,
      field,
      value,
    );
  }

  /** Value of `field` in the settings under validation. */
  private read(field: string): unknown {
    if (this.s === undefined) {
      throw new Error('OptionsValidator check helpers must be called from within rules()');
    }
    return (this.s as Record<string, unknown>)[field];
  }
}
