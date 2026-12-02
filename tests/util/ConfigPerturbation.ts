import { match } from 'ts-pattern';
import { Config, ConfigError } from '../../src/config/Config.js';
import { parseDuration } from '../../src/config/Duration.js';
import { isPlainObject } from '../../src/config/HoconParser.js';
import type { ConfigObject, ConfigValue } from '../../src/config/HoconParser.js';
import { parseSize } from '../../src/config/Size.js';

/**
 * One-leaf perturbation of a parsed configuration, and what a reader does
 * with it (#1425).
 *
 * The question the dead-key gate asks of every `reference.conf` leaf is
 * whether some reader *reads* it, and reading is a runtime fact: a reader
 * reads a leaf when its answer depends on the leaf's value.  So a leaf is
 * changed, one at a time, and each registered reader runs twice — over the
 * unchanged config and over the changed one.  A reader that answers
 * differently has read it; a reader that answers the same has not, whatever
 * its source text says.  That is what the substring check this replaces could
 * not tell apart: a key named in a comment, in a sibling's accessor, in a
 * `void keys.x;`, or read into a value the reader then dropped.
 *
 * A key the config does not publish has no unchanged value to start from, so
 * it is introduced at one value and changed to another, and the two answers
 * are compared ({@link introductionFor}).  Comparing the key absent with the
 * key present would count a reader that answers only whether it is there.
 * For the same reason a leaf that starts empty — the empty string, list or
 * object — is compared at two non-empty values: from empty, a reader that
 * keeps only whether the value is empty answers differently too
 * ({@link LeafPerturbation.secondValue}).
 *
 * Only the answer counts.  A reader that *refuses* the new value has shown
 * that it checks the leaf, not that it keeps it: a URL validated and then
 * dropped refuses `perturbed` exactly as a URL that is used does.  Leaves
 * whose reader refuses every value but the members of an enum therefore get
 * another member from {@link PERTURBATION_OVERRIDES}, so there is an answer
 * to compare.
 *
 * The new value keeps the leaf's **kind**, inferred from the shipped literal,
 * and that is load-bearing.  Were `off` perturbed into a word no `getBoolean`
 * accepts, the getter would throw, and a gate that counted that throw as a
 * read would pass a `getBoolean` whose answer is discarded.  A value of the
 * leaf's own kind is one every correct accessor takes, so a reader can only
 * be observed through what it returns.  Which is also why a *kind mismatch*
 * is reported as a failure of the leaf: it means the reader takes the leaf
 * with an accessor of another kind than the literal it ships with, or that
 * the literal cannot suggest the kind and {@link PERTURBATION_OVERRIDES} or
 * {@link KIND_DECLARATIONS} needs an entry.
 *
 * A value of the leaf's own kind cannot catch every accessor of another kind,
 * though: a bare integer reads the same through `getInt`, `getNumber`,
 * `getDuration` and `getBytes`.  So each leaf with a kind a getter checks
 * also gets an **off-kind** value — one its own accessor refuses and the
 * accessor it is most easily confused with accepts (a fraction and a byte
 * count for an integer, a size for a duration, a duration for a size) — and a
 * reader that *accepts* that value and answers differently reads the leaf with
 * the wrong accessor.
 */

/** What a leaf's literal (or its {@link KIND_DECLARATIONS} entry) says it is. */
export type LeafKind = 'boolean' | 'switch' | 'integer' | 'fraction' | 'duration' | 'size' | 'text' | 'list' | 'object';

/** The two values one leaf is perturbed with. */
export type LeafPerturbation = {
  readonly leaf: string;
  readonly kind: LeafKind;
  /** The value the leaf ships with; `undefined` for a leaf the config does not publish. */
  readonly literal: ConfigValue | undefined;
  /**
   * For a leaf the config does not publish, the value it is introduced at
   * first: the answer to it is the one the answer to {@link value} is
   * compared with, as the answer to the literal is for a published leaf.
   */
  readonly introducedAs?: ConfigValue;
  /** A value of the leaf's kind that differs from the literal, or from {@link introducedAs}. */
  readonly value: ConfigValue;
  /**
   * For a leaf whose literal — or {@link introducedAs} — is empty, a second
   * value of its kind, non-empty and distinct from {@link value}.  Changed from
   * empty, a leaf moves both its value and whether it is empty, so a reader
   * that keeps only the latter answers differently all the same; between two
   * non-empty values only the value moves.  A probe counts as reading such a
   * leaf only when it answers the two differently.
   */
  readonly secondValue?: ConfigValue;
  /**
   * Values its own accessor refuses, each one a getter of another kind takes;
   * absent for kinds no getter checks.  An integer and a fraction have two,
   * because no one spelling is taken by both `getDuration` and `getBytes`.
   */
  readonly offKindValues?: readonly ConfigValue[];
  /** Why {@link value} was not inferred, when it was not. */
  readonly reason?: string;
};

/** A value a literal cannot suggest, with the reason the inferred one is wrong. */
export type PerturbationOverride = {
  readonly value: ConfigValue;
  readonly reason: string;
  /**
   * Required where the literal is empty: another value the reader answers
   * to, compared with {@link value} (see {@link LeafPerturbation.secondValue}).
   */
  readonly secondValue?: ConfigValue;
};

const ANOTHER_MEMBER =
  'the reader refuses any word outside the enum, and a refusal alone is not a read, '
  + 'so only another member gives an answer to compare';

/**
 * Leaves whose inferred perturbation no reader can answer to, though the leaf
 * is read: the reader maps the inferred value onto the answer the literal
 * already gives, refuses every value but its members, or takes it with the
 * accessor of an arm the literal is not in.  The kind is inferred from the
 * override value, not from the literal.
 */
export const PERTURBATION_OVERRIDES: ReadonlyMap<string, PerturbationOverride> = new Map([
  ['actor-ts.cluster.split-brain-resolver.active-strategy', { value: 'keep-majority', reason: ANOTHER_MEMBER }],
  ['actor-ts.cluster.bootstrap.discovery.method', { value: 'dns', reason: ANOTHER_MEMBER }],
  ['actor-ts.http.backend', { value: 'hono', reason: ANOTHER_MEMBER }],
  ['actor-ts.http.native.listener', { value: 'runtime', reason: ANOTHER_MEMBER }],
  // Shipped empty, so a second member as well: `filesystem` alone would pass
  // a reader that keeps only whether a backend is chosen.
  [
    'actor-ts.persistence.snapshot-store.object-storage.backend',
    {
      value: 'filesystem',
      secondValue: 's3',
      reason: ANOTHER_MEMBER,
    },
  ],
  ['actor-ts.persistence.snapshot-store.object-storage.compression.algorithm', { value: 'zstd', reason: ANOTHER_MEMBER }],
  ['actor-ts.persistence.snapshot-store.object-storage.encryption.mode', { value: 'sse-s3', reason: ANOTHER_MEMBER }],
  ['actor-ts.persistence.journal.dynamodb.billing-mode', { value: 'provisioned', reason: ANOTHER_MEMBER }],
  ['actor-ts.persistence.snapshot-store.dynamodb.billing-mode', { value: 'provisioned', reason: ANOTHER_MEMBER }],
  ['actor-ts.persistence.durable-state.dynamodb.billing-mode', { value: 'provisioned', reason: ANOTHER_MEMBER }],
  ['actor-ts.persistence.journal.cassandra.replication.class', { value: 'network-topology-strategy', reason: ANOTHER_MEMBER }],
  [
    'actor-ts.persistence.snapshot-store.cassandra.replication.class',
    { value: 'network-topology-strategy', reason: ANOTHER_MEMBER },
  ],
  ['actor-ts.mailbox.default.overflow', { value: 'drop-new', reason: ANOTHER_MEMBER }],
  ['actor-ts.coordination.lease.backend', { value: 'kubernetes', reason: ANOTHER_MEMBER }],
  [
    'actor-ts.logger.level',
    {
      value: 'debug',
      reason:
        'readLoggerLevelFromConfig maps an unknown level name to info, the level reference.conf ships, '
        + 'so a suffixed name reads exactly like the literal',
    },
  ],
  [
    'actor-ts.backoff-supervisor.reset-counter',
    {
      value: '5s',
      reason:
        'the leaf is the word after-min-stable or a duration; any other word is parsed as a duration '
        + "and refused as one, so only the duration arm is a value of the leaf's kind",
    },
  ],
  [
    'actor-ts.backoff-supervisor.drain-grace',
    {
      value: '5ms',
      reason:
        'the leaf is the word auto or a duration; any other word is parsed as a duration and refused '
        + "as one, so only the duration arm is a value of the leaf's kind",
    },
  ],
  [
    'actor-ts.offload-pool.size',
    {
      value: 3,
      reason: 'the leaf is the word auto or a worker count; the count is the arm a suffixed word cannot reach',
    },
  ],
  [
    'actor-ts.worker-cluster.workers',
    {
      value: 3,
      reason: 'the leaf is the word auto or a worker count; the count is the arm a suffixed word cannot reach',
    },
  ],
  [
    'actor-ts.worker-mesh.workers',
    {
      value: 3,
      reason: 'the leaf is the word auto or a worker count; the count is the arm a suffixed word cannot reach',
    },
  ],
  [
    'actor-ts.cluster.failure-detector.phi.expected-response-after',
    {
      value: '5s',
      reason:
        'the leaf is the word auto or a duration; any other word is parsed as a duration and refused as '
        + 'one (Invalid duration: auto-perturbed), so only the duration arm is a value the reader answers to',
    },
  ],
]);

/** A kind a whole-valued literal cannot show, with the reason the leaf has it. */
export type KindDeclaration = {
  readonly kind: LeafKind;
  readonly reason: string;
};

/**
 * Leaves whose literal shows a kind they do not have.  HOCON parses `1.0` as
 * the number `1`, a byte or millisecond count can be written without its
 * unit, and `off` is a member of several enums as well as a switch — so the
 * literal alone cannot tell these from a count or a switch, and the off-kind
 * value of a count or a switch is one their own reader rightly accepts.
 */
export const KIND_DECLARATIONS: ReadonlyMap<string, KindDeclaration> = new Map<string, KindDeclaration>([
  [
    'actor-ts.dead-letters.store',
    {
      kind: 'text',
      reason: 'an enum (off | in-memory | persistent); the reader passes the word through to the options validator',
    },
  ],
  [
    'actor-ts.diagnostics.message-boundary.structured-clone',
    {
      kind: 'text',
      reason: 'an enum (off | warn | fail); the reader passes the word through to the options validator',
    },
  ],
  [
    'actor-ts.diagnostics.message-boundary.serializer-round-trip',
    {
      kind: 'text',
      reason: 'an enum (off | warn | fail); the reader passes the word through to the options validator',
    },
  ],
  [
    'actor-ts.cluster.failure-detector.phi.unreachable-threshold',
    {
      kind: 'fraction',
      reason: 'a phi threshold, which takes any positive number; 8 is shipped without a decimal point',
    },
  ],
  [
    'actor-ts.cluster.failure-detector.phi.down-threshold',
    {
      kind: 'fraction',
      reason: 'a phi threshold, which takes any positive number; 12 is shipped without a decimal point',
    },
  ],
  [
    'actor-ts.serialization.read-constraints.max-document-bytes',
    {
      kind: 'size',
      reason: 'a byte cap shipped as the bare count 0 (no cap)',
    },
  ],
  [
    'actor-ts.circuit-breaker.default.backoff-factor',
    {
      kind: 'fraction',
      reason: 'a growth factor; the shipped 1.0 parses as the whole number 1',
    },
  ],
  [
    'actor-ts.circuit-breaker.default.random-factor',
    {
      kind: 'fraction',
      reason: 'a jitter fraction; the shipped 0.0 parses as the whole number 0',
    },
  ],
  [
    'actor-ts.cache.in-memory.time-to-live',
    {
      kind: 'duration',
      reason: 'a duration shipped as the bare count 0 (entries live forever)',
    },
  ],
  [
    'actor-ts.cache.in-memory.time-to-idle',
    {
      kind: 'duration',
      reason: 'a duration shipped as the bare count 0 (a read extends nothing)',
    },
  ],
  [
    'actor-ts.sharding.passivation.admission-window-proportion',
    {
      kind: 'fraction',
      reason: 'a proportion of the entity cap; the shipped 0.0 parses as the whole number 0',
    },
  ],
  [
    'actor-ts.sharding.passivation.admission-filter',
    {
      kind: 'text',
      reason: 'an enum (off | frequency-sketch); the reader passes the word through to the options validator',
    },
  ],
]);

/** The suffix a text leaf is perturbed with, and the word an off-kind check uses. */
export const PERTURBATION_WORD = 'perturbed';

/**
 * The word an empty leaf's second value is spelled with: lowercase letters
 * only, like {@link PERTURBATION_WORD}, so that a reader taking the first takes
 * this one for the same reasons, and exactly as long, so that a reader keeping
 * only the length — a redaction masking each character — cannot tell them
 * apart either.
 */
export const SECOND_PERTURBATION_WORD = 'disturbed';

const SWITCH_SPELLINGS: ReadonlyMap<string, string> = new Map([
  ['on', 'off'],
  ['off', 'on'],
  ['yes', 'no'],
  ['no', 'yes'],
  ['true', 'false'],
  ['false', 'true'],
]);

const QUANTITY = /^(\d+(?:\.\d+)?)(\s*)([A-Za-zµμΜ]+)$/;

function parses(parser: (input: string) => number, input: string): boolean {
  try {
    parser(input);
    return true;
  } catch {
    return false;
  }
}

/** The kind a literal is, read off its JavaScript type and its spelling. */
export function inferKind(literal: ConfigValue): LeafKind {
  if (typeof literal === 'boolean') return 'boolean';
  if (typeof literal === 'number') return Number.isInteger(literal) ? 'integer' : 'fraction';
  if (Array.isArray(literal)) return 'list';
  if (isPlainObject(literal)) return 'object';
  if (typeof literal === 'string') {
    if (SWITCH_SPELLINGS.has(literal.toLowerCase())) return 'switch';
    const quantity = literal.match(QUANTITY);
    if (quantity) {
      const duration = parses(parseDuration, literal);
      const size = parses(parseSize, literal);
      // Both parsers fold case, so `m` is minutes to one and mebibytes to the
      // other.  The spelling convention decides: `5m` is a duration and `16M`
      // a size — the two readings a reader with the wrong accessor confuses.
      if (duration && size) return quantity[3] === 'M' ? 'size' : 'duration';
      if (duration) return 'duration';
      if (size) return 'size';
    }
    return 'text';
  }
  throw new Error(`no perturbation for a ${literal === null ? 'null' : typeof literal} literal: add an override`);
}

/** `on` → `off`, `YES` → `NO`: the other value, in the literal's own spelling and case. */
function flipSwitch(literal: string): string {
  const flipped = SWITCH_SPELLINGS.get(literal.toLowerCase())!;
  return literal === literal.toUpperCase() ? flipped.toUpperCase() : flipped;
}

/** Strip the binary noise `0.2 + 0.1` leaves behind, so the value is the one a person would write. */
function round(value: number): number {
  return Number(value.toFixed(10));
}

/** A fraction one tenth away, staying inside [0, 1] when it starts there. */
function nudgeFraction(literal: number): number {
  if (literal >= 0 && literal <= 1 && literal + 0.1 > 1) return round(literal - 0.1);
  return round(literal + 0.1);
}

/** The same unit and spacing, one more of it: `5s` → `6s`, `1 MiB` → `2 MiB`. */
function nudgeQuantity(literal: string): string {
  const [, quantity, spacing, unit] = literal.match(QUANTITY)!;
  return `${round(Number(quantity) + 1)}${spacing}${unit}`;
}

/** The same quantity in another unit: `6s` → `6KiB`; a bare count gains the unit. */
function inUnit(value: ConfigValue, unit: string): string {
  if (typeof value === 'number') return `${value}${unit}`;
  const [, quantity, spacing] = (value as string).match(QUANTITY)!;
  return `${quantity}${spacing}${unit}`;
}

/**
 * The unit a bare count of each quantity kind stands in: `getDuration` reads
 * `250` as 250 ms and `getBytes` as 250 bytes.
 *
 * A duration or size leaf that ships as a bare count — only a
 * {@link KIND_DECLARATIONS} entry can say it is one — is perturbed to the
 * count one higher **spelled with this unit**, never to the bare count.  A bare
 * count is a value `getInt` and `getNumber` take as readily as the declared
 * accessor, so a reader that switched to either answered it differently and
 * passed as a read, while the off-kind value carries a unit those two refuse
 * as well: neither value told the declared accessor from an integer one.
 * Spelled with its unit the value is the same quantity, the declared accessor
 * reads it as such, and an integer accessor refuses it as the wrong kind.
 */
const BARE_COUNT_UNITS = { duration: 'ms', size: 'B' } as const;

function inKindValue(kind: LeafKind, literal: ConfigValue): ConfigValue {
  return match(kind)
    .returnType<ConfigValue>()
    .with('boolean', () => !(literal as boolean))
    .with('switch', () => flipSwitch(literal as string))
    .with('integer', () => (literal as number) + 1)
    .with('fraction', () => nudgeFraction(literal as number))
    .with('duration', 'size', (quantityKind) =>
      typeof literal === 'number' ? inUnit(literal + 1, BARE_COUNT_UNITS[quantityKind]) : nudgeQuantity(literal as string),
    )
    .with('text', () => (literal === '' ? PERTURBATION_WORD : `${String(literal)}-${PERTURBATION_WORD}`))
    .with('list', () => [...(literal as ConfigValue[]), listElement(literal as ConfigValue[])])
    .with('object', () => objectValue(literal as ConfigObject))
    .exhaustive();
}

/** One more element of the list's element type — a string for an empty list. */
function listElement(literal: readonly ConfigValue[]): ConfigValue {
  const sample = literal[0];
  if (typeof sample === 'number') return Math.max(...(literal as number[])) + 1;
  if (typeof sample === 'boolean') return !sample;
  return PERTURBATION_WORD;
}

/**
 * The object with its first entry's value changed within that value's own
 * kind — `{ "rsp:" = 7000 }` → `{ "rsp:" = 7001 }`, recursing into a nested
 * block — and every entry name kept.  The names stay because a perturbation
 * is laid over the config as an overlay, and an overlay merges an object into
 * the one beneath it: a renamed entry would arrive beside the old one rather
 * than in its place.  They are also what a reader checks (a known phase, a
 * role it looks up), while the value is what it keeps.  An empty object, which
 * has no entry to change, gains one.
 */
function objectValue(literal: ConfigObject): ConfigObject {
  const [first] = Object.entries(literal);
  if (first === undefined) return { [PERTURBATION_WORD]: PERTURBATION_WORD };
  const [name, value] = first;
  return { ...literal, [name]: inKindValue(inferKind(value), value) };
}

/**
 * Values the leaf's own accessor refuses, each spelled in a kind it is easily
 * confused with, or none when no getter checks the kind.  Usually one; an
 * integer and a fraction get two, because no one spelling is taken by both
 * `getDuration` and `getBytes`: the one takes a fraction and a time unit, the
 * other only a whole number of bytes.
 */
function offKindValues(kind: LeafKind, value: ConfigValue): readonly ConfigValue[] {
  return (
    match(kind)
      .returnType<readonly ConfigValue[]>()
      // `getInt` refuses both.  `getNumber`, `getDuration` and `getString` take
      // the fraction, which `getBytes` refuses since a size is a whole number of
      // bytes (#1728); `getBytes` takes the count spelled in bytes, which
      // `getNumber` and `getDuration` refuse.  The count's magnitude, as a size
      // takes no sign: it still differs from the literal as the in-kind count
      // does.
      .with('integer', () => [(value as number) + 0.5, `${Math.abs(value as number)}B`])
      // `getNumber` refuses a unit.  `getDuration` takes a time unit and
      // `getBytes` a byte unit, neither the other's, so a fraction gets one of
      // each; `getString` takes both.  The byte one is the whole part of the
      // magnitude plus one, in KiB: a size has to come to whole bytes and takes
      // no sign (#1728), and counted in bytes it could read as the literal it
      // was nudged from — 1 is nudged down to 0.9, and `1B` is 1.
      .with('fraction', () => [`${String(value)}s`, `${Math.trunc(Math.abs(value as number)) + 1}KiB`])
      // `getDuration` refuses a byte unit and `getBytes` a time unit, each
      // spelled so the other cannot read it (`KiB`, `s`) — unlike `m`.
      .with('duration', () => [inUnit(value, 'KiB')])
      .with('size', () => [inUnit(value, 's')])
      // `getObject` refuses a word as `getBoolean` and `getStringList` do;
      // `getString` takes one.
      .with('boolean', 'switch', 'list', 'object', () => [PERTURBATION_WORD])
      .with('text', () => [])
      .exhaustive()
  );
}

/** How `leaf`, shipping as `literal`, is perturbed. */
export function perturbationFor(leaf: string, literal: ConfigValue): LeafPerturbation {
  const override = PERTURBATION_OVERRIDES.get(leaf);
  if (override) {
    const kind = inferKind(override.value);
    return withOffKind(withSecondValue({ leaf, kind, literal, value: override.value, reason: override.reason }, override));
  }
  const kind = KIND_DECLARATIONS.get(leaf)?.kind ?? inferKind(literal);
  return withOffKind(withSecondValue({ leaf, kind, literal, value: inKindValue(kind, literal) }));
}

/**
 * How `leaf`, which the config does not publish, is introduced: set to
 * `value` first, then changed to another value of the kind `value` shows —
 * or to `override`'s, where the reader can answer to no inferred one — and
 * only an answer that differs between the two counts as a read.
 *
 * Two values, not absent and present, because absent and present is a
 * question every reader of a key answers whether or not it reads the value:
 * `if (hasPath(key)) out.x = 10` does, and so does a reader that builds a
 * block whenever the block exists, since introducing a key into a block the
 * config lacks creates the block.  At two values the key and its block are
 * there both times, and only the value is left to answer to.
 */
export function introductionFor(
  leaf: string,
  value: ConfigValue,
  reason: string,
  override?: PerturbationOverride,
): LeafPerturbation {
  if (override) {
    const kind = inferKind(override.value);
    return withOffKind(
      withSecondValue(
        {
          leaf,
          kind,
          literal: undefined,
          introducedAs: value,
          value: override.value,
          reason: override.reason,
        },
        override,
      ),
    );
  }
  const kind = inferKind(value);
  return withOffKind(
    withSecondValue({
      leaf,
      kind,
      literal: undefined,
      introducedAs: value,
      value: inKindValue(kind, value),
      reason,
    }),
  );
}

/** Whether a value is the empty one of its kind: the empty string, list or object. */
function isEmpty(value: ConfigValue | undefined): boolean {
  if (value === '') return true;
  if (Array.isArray(value)) return value.length === 0;
  return isPlainObject(value) && Object.keys(value).length === 0;
}

/**
 * `perturbation` with the second value a leaf that starts empty is compared
 * at (see {@link LeafPerturbation.secondValue}): the first value's shape with
 * the second word in it, or the override's own second value, which an
 * override of an empty leaf has to give — no word is guaranteed to be one
 * more member of the override's enum.
 */
function withSecondValue(perturbation: LeafPerturbation, override?: PerturbationOverride): LeafPerturbation {
  const start = perturbation.literal === undefined ? perturbation.introducedAs : perturbation.literal;
  if (!isEmpty(start)) return perturbation;
  if (override !== undefined) {
    if (override.secondValue === undefined) {
      throw new Error(`${perturbation.leaf} starts empty, so its override needs a secondValue the reader answers to`);
    }
    return { ...perturbation, secondValue: override.secondValue };
  }
  const secondValue = match(perturbation.kind)
    .returnType<ConfigValue | undefined>()
    .with('text', () => SECOND_PERTURBATION_WORD)
    .with('list', () => [SECOND_PERTURBATION_WORD])
    .with('object', () => ({ [PERTURBATION_WORD]: SECOND_PERTURBATION_WORD }))
    .otherwise(() => undefined);
  return secondValue === undefined ? perturbation : { ...perturbation, secondValue };
}

function withOffKind(perturbation: LeafPerturbation): LeafPerturbation {
  const offKind = offKindValues(perturbation.kind, perturbation.value);
  return offKind.length === 0 ? perturbation : { ...perturbation, offKindValues: offKind };
}

/* ------------------------------ Observation ------------------------------ */

/**
 * One way of reading configuration that the matrix runs: a registered reader,
 * optionally under a context — an overlay that selects the branch a leaf is
 * read in (`active-strategy = keep-majority` before a `keep-majority.role`
 * can be).
 */
export type ConfigProbe = {
  readonly label: string;
  readonly read: (config: Config) => unknown;
  /** Dotted leaf path → value, laid over the reference before every run. */
  readonly overlay?: Readonly<Record<string, ConfigValue>>;
};

export type ReturnedOutcome = { readonly kind: 'returned'; readonly value: unknown };
export type ThrewOutcome = { readonly kind: 'threw'; readonly error: unknown };
export type ProbeOutcome = ReturnedOutcome | ThrewOutcome;

export function runProbe(probe: ConfigProbe, config: Config): ProbeOutcome {
  try {
    return { kind: 'returned', value: probe.read(config) };
  } catch (error) {
    return { kind: 'threw', error };
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Whether `error` is a getter refusing a value as the wrong kind — the
 * `ConfigError` of `Config.getX`, or the duration and size parsers' own —
 * rather than a reader refusing it on its merits.
 */
export function isKindMismatch(error: unknown): boolean {
  const message = messageOf(error);
  if (error instanceof ConfigError) {
    return /^Config at "[^"]*" is not a /.test(message) || /^\S+\[\d+\] is not a string \(got /.test(message);
  }
  return /^Invalid (duration|size): /.test(message) || /^Unknown (duration|size) unit "/.test(message);
}

/**
 * Whether `error` is a getter refusing a block `leaf` sits in rather than
 * `leaf` itself.  Setting a leaf makes the block above it an object, and a
 * reader that takes that block as a word — the string arm of a union, as
 * JetStream's `deliver-policy` is whenever it carries no `kind` — refuses the
 * object whatever key made it one.  That is a refusal of the shape the block
 * takes, on its merits, and says nothing about the leaf's kind; counted as the
 * leaf's kind mismatch, it would fail every key of such a block, and the
 * canary for a key no reader has there.
 */
export function refusesABlockAbove(error: unknown, leaf: string): boolean {
  if (!(error instanceof ConfigError)) return false;
  const path = /^Config at "([^"]*)" is not a /.exec(messageOf(error))?.[1];
  return path !== undefined && leaf.startsWith(`${path}.`);
}

/** A dotted path and a value as the nested object `Config.fromObject` reads. */
export function nestedOverlay(entries: Readonly<Record<string, ConfigValue>>): ConfigObject {
  const root: ConfigObject = {};
  for (const [path, value] of Object.entries(entries)) {
    const segments = path.split('.');
    let node = root;
    for (const segment of segments.slice(0, -1)) {
      const next = node[segment];
      if (next === undefined) node[segment] = {};
      node = node[segment] as ConfigObject;
    }
    node[segments[segments.length - 1]!] = value;
  }
  return root;
}

/** `base` with `entries` laid over it, leaf by leaf. */
export function withOverlay(base: Config, entries: Readonly<Record<string, ConfigValue>>): Config {
  return base.merge(Config.fromObject(nestedOverlay(entries)));
}

/** A probe's baseline: the config it runs over, and its answer there. */
export type ProbeBaseline = {
  readonly probe: ConfigProbe;
  readonly config: Config;
  readonly outcome: ProbeOutcome;
};

export function baselineOf(probe: ConfigProbe, reference: Config): ProbeBaseline {
  const config = probe.overlay ? withOverlay(reference, probe.overlay) : reference;
  return { probe, config, outcome: runProbe(probe, config) };
}

/** What every probe did with one leaf's two values. */
export type LeafVerdict = {
  readonly perturbation: LeafPerturbation;
  /** Probes whose answer changed — the only evidence that counts as a read. */
  readonly observedBy: readonly string[];
  /**
   * Probes that refused the in-kind value — or an unpublished leaf's
   * introduced one — on its merits, with their message.  Not a read on its
   * own: a reader that checks a value and then drops it refuses the values its
   * check rejects just the same.
   */
  readonly refusedBy: readonly string[];
  /** Probes that refused the in-kind or the introduced value as the wrong kind, with the getter's message. */
  readonly kindMismatches: readonly string[];
  /** Probes that took an off-kind value and answered differently, each named once. */
  readonly offKindAcceptedBy: readonly string[];
};

function changed(outcome: ReturnedOutcome, baseline: ReturnedOutcome): boolean {
  return !Bun.deepEquals(outcome.value, baseline.value, true);
}

/** The configs one leaf is observed over, laid over one probe baseline's config. */
type LeafConfigs = {
  /** The baseline with an unpublished leaf introduced; absent for a published leaf. */
  readonly introduced?: Config;
  readonly inKind: Config;
  /** The baseline with an empty leaf's second value; absent for a leaf that does not start empty. */
  readonly second?: Config;
  /** The baseline with each off-kind value; empty for a kind no getter checks. */
  readonly offKind: readonly Config[];
};

function leafConfigsOver(perturbation: LeafPerturbation, config: Config): LeafConfigs {
  const { leaf, introducedAs, value, secondValue, offKindValues } = perturbation;
  const introduced = introducedAs === undefined ? undefined : withOverlay(config, { [leaf]: introducedAs });
  const before = introduced ?? config;
  return {
    ...(introduced === undefined ? {} : { introduced }),
    inKind: withOverlay(before, { [leaf]: value }),
    ...(secondValue === undefined ? {} : { second: withOverlay(before, { [leaf]: secondValue }) }),
    offKind: (offKindValues ?? []).map((offKindValue) => withOverlay(before, { [leaf]: offKindValue })),
  };
}

/**
 * Run every probe over `perturbation`'s values and classify the answers.  A
 * probe whose baseline threw is skipped here; the registry's sanity tests
 * report it.
 *
 * An unpublished leaf's answers are compared with the answer to its
 * introduced value, not with the reference's.  A probe that refuses the
 * introduced value is classified as a refusal of the changed one would be
 * rather than skipped: skipped, a getter refusing the leaf's kind outright
 * would leave the leaf unremarked instead of failing it.
 */
export function observeLeaf(perturbation: LeafPerturbation, baselines: readonly ProbeBaseline[]): LeafVerdict {
  const observedBy: string[] = [];
  const refusedBy: string[] = [];
  const kindMismatches: string[] = [];
  const offKindAcceptedBy: string[] = [];
  const recordRefusal = (label: string, error: unknown): void => {
    const entry = `${label}: ${messageOf(error)}`;
    if (isKindMismatch(error) && !refusesABlockAbove(error, perturbation.leaf)) kindMismatches.push(entry);
    else refusedBy.push(entry);
  };
  const configs = new Map<Config, LeafConfigs>();
  for (const baseline of baselines) {
    if (baseline.outcome.kind !== 'returned') continue;
    let leafConfigs = configs.get(baseline.config);
    if (!leafConfigs) {
      leafConfigs = leafConfigsOver(perturbation, baseline.config);
      configs.set(baseline.config, leafConfigs);
    }
    const label = baseline.probe.label;
    const before = leafConfigs.introduced === undefined ? baseline.outcome : runProbe(baseline.probe, leafConfigs.introduced);
    if (before.kind === 'threw') {
      recordRefusal(label, before.error);
      continue;
    }
    const outcome = runProbe(baseline.probe, leafConfigs.inKind);
    if (outcome.kind === 'threw') {
      recordRefusal(label, outcome.error);
    } else if (leafConfigs.second === undefined) {
      if (changed(outcome, before)) observedBy.push(label);
    } else {
      // An empty leaf: the two non-empty values have to be told apart.
      const second = runProbe(baseline.probe, leafConfigs.second);
      if (second.kind === 'threw') recordRefusal(label, second.error);
      else if (changed(second, outcome)) observedBy.push(label);
    }
    const tookAnOffKindValue = leafConfigs.offKind.some((offKindConfig) => {
      const offKind = runProbe(baseline.probe, offKindConfig);
      return offKind.kind === 'returned' && changed(offKind, before);
    });
    if (tookAnOffKindValue) offKindAcceptedBy.push(label);
  }
  return { perturbation, observedBy, refusedBy, kindMismatches, offKindAcceptedBy };
}
