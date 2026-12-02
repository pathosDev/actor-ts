/**
 * Configured `actor-ts.*` keys that nothing in the framework knows (#996).
 *
 * `Config.hasPath` cannot tell a misspelled key from one left unset on
 * purpose, so `actor-ts.cluster.gossip-intervall = 200ms` loaded clean and the
 * node ran on the default for the rest of its life.  This compares what the
 * operator's own files and code configured against every key the framework
 * reads or publishes, and names the strangers, with the nearest known sibling
 * where one is close.
 *
 * Reported, not refused: the known set is assembled from three places —
 * the bundled `reference.conf`, every path `ConfigKeys` declares, and the
 * leaves every broker shares under its root — and a key an out-of-tree
 * extension reads under `actor-ts.` is in none of them.  A warning costs such
 * an extension a log line; a refusal would cost it the start.
 *
 * Open maps — blocks whose keys the operator names (dispatchers, caches,
 * breaker ids, …) — need no list: a declared key with no declared key below it
 * is a value, and whatever the operator nests under it is that value's
 * business.  Only a block the framework spells out key by key is checked key
 * by key.  The few blocks that are spelled out *and* open are named in
 * {@link OPEN_BLOCKS}.
 */
import type { Config } from '../config/Config.js';
import type { ConfigObject, ConfigValue } from '../config/HoconParser.js';
import { ConfigKeys } from '../config/ConfigKeys.js';
import { brokerCommonKeysUnder } from '../io/broker/BrokerOptions.js';

/** One configured key nothing knows, and the known sibling it most likely meant. */
export type UnknownConfigKey = {
  readonly path: string;
  readonly suggestion?: string;
};

/**
 * Blocks `reference.conf` fills with defaults that the operator may still add
 * to under names of their own choosing.  Everything nested under one of these
 * is accepted as configured.
 */
const OPEN_BLOCKS: ReadonlyArray<string> = [
  // Phases are a graph the operator extends with phases of their own.
  'actor-ts.coordinated-shutdown.phases',
  // Caches are named by the operator; the four the framework uses ship with
  // defaults, and each holds a block per plugin.
  'actor-ts.cache',
  // Breakers are named by id, layered over `default` (#874, #1478).
  'actor-ts.circuit-breaker',
];

const isPlainObject = (value: ConfigValue | undefined): value is ConfigObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Every leaf under `tree`, as a dotted path. A key holding a dot names an opaque entry, and ends the walk there. */
function* leafPaths(tree: ConfigObject, prefix: string): Generator<string> {
  for (const [key, value] of Object.entries(tree)) {
    const path = prefix === '' ? key : `${prefix}.${key}`;
    if (isPlainObject(value)) {
      // An empty block configures nothing; a quoted key holding a dot is an
      // opaque entry of an open map, and ends the walk.
      if (!key.includes('.') && Object.keys(value).length > 0) yield* leafPaths(value, path);
      else if (key.includes('.')) yield path;
      continue;
    }
    yield path;
  }
}

/** Every string under a `ConfigKeys`-shaped object. */
function* declaredPaths(node: unknown): Generator<string> {
  if (typeof node === 'string') {
    yield node;
    return;
  }
  if (typeof node === 'object' && node !== null) {
    for (const value of Object.values(node as Record<string, unknown>)) yield* declaredPaths(value);
  }
}

const BROKER_ROOT = /^(actor-ts\.io\.broker\.[a-z0-9-]+)\./;

/** Every key the framework reads or publishes under `actor-ts.`. */
export function knownConfigPaths(reference: Config): ReadonlySet<string> {
  const known = new Set<string>();
  for (const path of leafPaths(reference.toJSON(), '')) if (path.startsWith('actor-ts.')) known.add(path);
  const brokerRoots = new Set<string>();
  for (const path of declaredPaths(ConfigKeys)) {
    if (!path.startsWith('actor-ts.')) continue;
    known.add(path);
    const broker = BROKER_ROOT.exec(path);
    if (broker !== null) brokerRoots.add(broker[1]!);
  }
  for (const root of brokerRoots) for (const path of declaredPaths(brokerCommonKeysUnder(root))) known.add(path);
  return known;
}

/**
 * The keys under `actor-ts.` that `configured` sets and `known` does not
 * cover.  A key is covered when it is known, when it sits under a known key
 * that has no known key below it (an open map, or a value that is an object),
 * or under one of {@link OPEN_BLOCKS}.
 */
export function unknownConfigKeys(configured: ConfigObject, known: ReadonlySet<string>): UnknownConfigKey[] {
  const blocks = new Set<string>();
  for (const path of known) {
    const parts = path.split('.');
    for (let index = 1; index < parts.length; index++) blocks.add(parts.slice(0, index).join('.'));
  }
  const out: UnknownConfigKey[] = [];
  for (const path of leafPaths(configured, '')) {
    if (!path.startsWith('actor-ts.') || known.has(path)) continue;
    if (OPEN_BLOCKS.some((block) => path.startsWith(`${block}.`))) continue;
    const parts = path.split('.');
    let covered = false;
    for (let index = parts.length - 1; index >= 1; index--) {
      const ancestor = parts.slice(0, index).join('.');
      if (known.has(ancestor) && !blocks.has(ancestor)) {
        covered = true;
        break;
      }
      // A known leaf that is also a block (a root with keys below it) still
      // covers nothing: its keys are spelled out.
      if (blocks.has(ancestor)) break;
    }
    if (covered) continue;
    const suggestion = nearestSibling(path, known);
    out.push(suggestion === undefined ? { path } : { path, suggestion });
  }
  return out;
}

/** The known key under the same parent closest to `path` by edit distance, when it is close. */
function nearestSibling(path: string, known: ReadonlySet<string>): string | undefined {
  const cut = path.lastIndexOf('.');
  const parent = path.slice(0, cut + 1);
  const leaf = path.slice(cut + 1);
  let best: string | undefined;
  let bestDistance = Math.max(2, Math.floor(leaf.length / 3)) + 1;
  for (const candidate of known) {
    if (!candidate.startsWith(parent) || candidate.indexOf('.', parent.length) !== -1) continue;
    const distance = editDistance(leaf, candidate.slice(parent.length));
    if (distance < bestDistance) {
      bestDistance = distance;
      best = candidate;
    }
  }
  return best;
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    previous = current;
  }
  return previous[b.length]!;
}

/**
 * The known set per bundled reference.  Every `Config.load` hands back the
 * same parsed reference, so this is built once per process rather than once
 * per system — a test run starts thousands.
 */
const KNOWN_BY_REFERENCE = new WeakMap<Config, ReadonlySet<string>>();

/** How many unknown keys one startup warns about by name before it summarises the rest. */
const MAX_NAMED_UNKNOWN_KEYS = 20;

/**
 * The warning lines for the keys `config`'s own layers set and nothing knows —
 * the application and secrets files with their profiles, and the code
 * overrides.  The bundled and project `reference.conf` are left out: neither
 * is the operator's typo.  Empty for a config that was not loaded through
 * `Config.load`, which has no layers to tell the operator's keys apart by.
 */
export function unknownConfigKeyWarnings(config: Config): string[] {
  const layers = config._sources();
  if (layers === null) return [];
  let known = KNOWN_BY_REFERENCE.get(layers.reference);
  if (known === undefined) {
    known = knownConfigPaths(layers.reference);
    KNOWN_BY_REFERENCE.set(layers.reference, known);
  }
  const configured = [layers.application, layers.applicationProfile, layers.secrets, layers.secretsProfile, layers.overrides];
  const seen = new Set<string>();
  const unknown: UnknownConfigKey[] = [];
  for (const layer of configured) {
    for (const entry of unknownConfigKeys(layer.toJSON(), known)) {
      if (seen.has(entry.path)) continue;
      seen.add(entry.path);
      unknown.push(entry);
    }
  }
  const lines = unknown
    .slice(0, MAX_NAMED_UNKNOWN_KEYS)
    .map(
      (entry) =>
        `unknown config key ${entry.path} — nothing in actor-ts reads it`
        + (entry.suggestion === undefined ? '' : `; did you mean ${entry.suggestion}?`),
    );
  if (unknown.length > MAX_NAMED_UNKNOWN_KEYS) {
    lines.push(`${unknown.length - MAX_NAMED_UNKNOWN_KEYS} more unknown actor-ts.* config keys not named here`);
  }
  return lines;
}
