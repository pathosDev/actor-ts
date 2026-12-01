import { describe, expect, test } from 'bun:test';
import { Config, ConfigError } from '../../../src/config/Config.js';

describe('Config.empty', () => {
  test('has no paths', () => {
    const config = Config.empty();
    expect(config.hasPath('anything')).toBe(false);
    expect(config.toJSON()).toEqual({});
  });
});

describe('Config.fromObject', () => {
  test('builds a Config from a nested JS object', () => {
    const config = Config.fromObject({ a: { b: 1 }, x: 'hi' });
    expect(config.getInt('a.b')).toBe(1);
    expect(config.getString('x')).toBe('hi');
  });

  test('null / undefined → empty', () => {
    expect(Config.fromObject(undefined).toJSON()).toEqual({});
    expect(Config.fromObject(null).toJSON()).toEqual({});
  });

  test('rejects non-object input', () => {
    expect(() => Config.fromObject(42)).toThrow(ConfigError);
    expect(() => Config.fromObject('foo')).toThrow(ConfigError);
  });
});

describe('Config.parseString', () => {
  test('parses HOCON', () => {
    const config = Config.parseString(`
      cluster {
        gossip-interval = 500ms
        seeds = ["10.0.0.1:2552", "10.0.0.2:2552"]
      }
    `);
    expect(config.getDuration('cluster.gossip-interval')).toBe(500);
    expect(config.getStringList('cluster.seeds')).toEqual(['10.0.0.1:2552', '10.0.0.2:2552']);
  });

  test('resolves substitutions inline', () => {
    const config = Config.parseString(`
      host = example.com
      addr = \${host}
    `);
    expect(config.getString('addr')).toBe('example.com');
  });
});

describe('Config accessors — type coercion & errors', () => {
  const config = Config.parseString(`
    s = "text"
    n = 42
    f = 3.14
    b = true
    d = 2 seconds
    sz = 1 KiB
    xs = [a, b, c]
    obj { key = "value" }
  `);

  test('getString', () => {
    expect(config.getString('s')).toBe('text');
    expect(config.getString('n')).toBe('42');     // number coerces
    expect(config.getString('b')).toBe('true');   // boolean coerces
  });

  test('getInt / getNumber', () => {
    expect(config.getInt('n')).toBe(42);
    expect(config.getNumber('f')).toBeCloseTo(3.14);
    expect(() => config.getInt('f')).toThrow(/integer/);
  });

  test('getBoolean accepts common synonyms', () => {
    expect(config.getBoolean('b')).toBe(true);
    const c2 = Config.parseString('x = "yes"\ny = "off"');
    expect(c2.getBoolean('x')).toBe(true);
    expect(c2.getBoolean('y')).toBe(false);
  });

  test('getDuration returns milliseconds', () => {
    expect(config.getDuration('d')).toBe(2_000);
  });

  test('getBytes returns byte count', () => {
    expect(config.getBytes('sz')).toBe(1024);
  });

  test('getStringList coerces scalars', () => {
    expect(config.getStringList('xs')).toEqual(['a', 'b', 'c']);
  });

  test('getList returns raw values', () => {
    expect(config.getList('xs').length).toBe(3);
  });

  test('getObject + getConfig pull subtrees', () => {
    expect(config.getObject('obj')).toEqual({ key: 'value' });
    expect(config.getConfig('obj').getString('key')).toBe('value');
  });

  test('hasPath returns true / false correctly', () => {
    expect(config.hasPath('s')).toBe(true);
    expect(config.hasPath('obj.key')).toBe(true);
    expect(config.hasPath('missing')).toBe(false);
  });

  test('missing path raises ConfigError', () => {
    expect(() => config.getString('missing')).toThrow(ConfigError);
    expect(() => config.getConfig('missing')).toThrow(ConfigError);
  });
});

describe('Config — layering', () => {
  test('withFallback: current config wins, fallback fills gaps', () => {
    const primary = Config.fromObject({ a: 1, nested: { x: 1 } });
    const fallback = Config.fromObject({ a: 99, b: 2, nested: { y: 2 } });
    const merged = primary.withFallback(fallback);
    expect(merged.toJSON()).toEqual({ a: 1, b: 2, nested: { x: 1, y: 2 } });
  });

  test('merge: overlay wins', () => {
    const base = Config.fromObject({ a: 1, b: 2 });
    const overlay = Config.fromObject({ b: 20, config: 30 });
    expect(base.merge(overlay).toJSON()).toEqual({ a: 1, b: 20, config: 30 });
  });

  test('atPath wraps the tree under the given path', () => {
    const config = Config.fromObject({ x: 1 }).atPath('foo.bar');
    expect(config.toJSON()).toEqual({ foo: { bar: { x: 1 } } });
  });
});

describe('Config.loadReference', () => {
  test('contains the bundled defaults', () => {
    const ref = Config.loadReference();
    expect(ref.getString('actor-ts.system.name')).toBe('default');
    expect(ref.getDuration('actor-ts.cluster.gossip-interval')).toBe(1_000);
    expect(ref.getDuration('actor-ts.cluster.failure-detector.heartbeat-interval')).toBe(500);
    expect(ref.getInt('actor-ts.sharding.number-of-shards')).toBe(64);
    expect(ref.getString('actor-ts.http.backend')).toBe('fastify');
  });
});

describe('Config.load', () => {
  test('combines reference + code overrides with code winning', () => {
    const overrides = Config.fromObject({
      'actor-ts': { cluster: { 'gossip-interval': '100ms' } },
    });
    const config = Config.load({ overrides });
    expect(config.getDuration('actor-ts.cluster.gossip-interval')).toBe(100);
    // Not overridden — still reference value.
    expect(config.getInt('actor-ts.sharding.number-of-shards')).toBe(64);
  });

  test('ignores missing application.conf silently', () => {
    const config = Config.load({ appConfPath: '/no/such/file.conf' });
    expect(config.getInt('actor-ts.sharding.number-of-shards')).toBe(64);
  });

  test('ignores a missing secrets file silently (#1546)', () => {
    const config = Config.load({ appConfPath: '/no/such/file.conf', secretsConfPath: '/no/such/secrets.conf' });
    expect(config.getInt('actor-ts.sharding.number-of-shards')).toBe(64);
    expect(config._sources()!.secretsFound).toBe(false);
  });

  test('a parse keeps a profiles block as an ordinary key — only load reads it as profiles (#1546)', () => {
    // `parseString` and `parseFile` are the raw parser, and a `Config` built
    // from them has no layers to lay a profile over.
    const config = Config.parseString('profiles.production.my-app.x = 1');
    expect(config.getInt('profiles.production.my-app.x')).toBe(1);
  });
});

describe('Config._hasPathSegments — a path already cut into its keys (#1546)', () => {
  // A quoted HOCON key may hold a dot.  A dotted path cannot name it — `hasPath`
  // cuts at every dot — so the config dump asks by segments instead.
  const config = Config.parseString('my-app { "stripe.live" = "x", region { name = "eu" } }');

  test('a quoted key holding a dot is one segment', () => {
    expect(config._hasPathSegments(['my-app', 'stripe.live'])).toBe(true);
    expect(config._hasPathSegments(['my-app', 'stripe', 'live'])).toBe(false);
    expect(config.hasPath('my-app.stripe.live')).toBe(false);
  });

  test('it answers what hasPath answers for the same keys', () => {
    expect(config._hasPathSegments(['my-app', 'region', 'name'])).toBe(true);
    expect(config._hasPathSegments(['my-app', 'region'])).toBe(true);
    expect(config._hasPathSegments(['my-app', 'region.name'])).toBe(false);
    expect(config._hasPathSegments(['my-app', 'region', 'name', 'deeper'])).toBe(false);
  });

  test('it reads own properties only, as hasPath does', () => {
    for (const member of ['toString', 'constructor', '__proto__']) {
      expect(config._hasPathSegments([member])).toBe(false);
      expect(config._hasPathSegments(['my-app', member])).toBe(false);
    }
  });
});

describe('Config reads own properties only (#589)', () => {
  const config = Config.parseString('a = 1\nobj { key = "value" }');
  // Every member of Object.prototype used to answer a path lookup, so the
  // guarded three were never the whole list.
  const inherited = ['toString', 'valueOf', 'hasOwnProperty', 'isPrototypeOf', 'constructor', '__proto__'];

  test('hasPath is false for every inherited member', () => {
    for (const member of inherited) expect(config.hasPath(member)).toBe(false);
  });

  test('hasPath is false for an inherited member at any depth', () => {
    for (const member of inherited) expect(config.hasPath(`obj.${member}`)).toBe(false);
  });

  test('a typed getter reports a missing path, not a type error on a function', () => {
    // The old failure was `Config at "toString" is not a string (got function)`,
    // which reads as a broken value rather than the bad path it is.
    expect(() => config.getString('toString')).toThrow(ConfigError);
    expect(() => config.getString('toString')).toThrow(/Missing config value at path "toString"/);
  });

  test('a key that happens to be named like a prototype member still works', () => {
    const shadowing = Config.parseString('toString = "mine"\nvalueOf = 7');
    expect(shadowing.hasPath('toString')).toBe(true);
    expect(shadowing.getString('toString')).toBe('mine');
    expect(shadowing.getInt('valueOf')).toBe(7);
  });

  test('fromObject drops an own __proto__ instead of re-parenting the tree', () => {
    // JSON.parse yields an *own* __proto__ that Object.entries reports; the
    // clone used to assign it straight through, hitting the inherited setter.
    const config = Config.fromObject(JSON.parse('{"__proto__":{"clonePwned":1},"a":1}'));
    expect(config.toJSON()).toEqual({ a: 1 });
    expect(Object.getPrototypeOf(config.toJSON())).toBe(Object.prototype);
    expect(config.hasPath('clonePwned')).toBe(false);
    expect(({} as Record<string, unknown>).clonePwned).toBeUndefined();
  });

  test('a nested own __proto__ is dropped as well', () => {
    const config = Config.fromObject(JSON.parse('{"outer":{"__proto__":{"nestedPwned":1},"b":2}}'));
    expect(config.toJSON()).toEqual({ outer: { b: 2 } });
    expect(({} as Record<string, unknown>).nestedPwned).toBeUndefined();
  });
});

// #589 hardened the config *key* path; this is the *value* path it left open.
// The two keys below are the reason it matters rather than being caught
// downstream: neither has an options validator between the parse and the
// runtime effect, so the NaN used to arrive intact at a timer.
describe('Config reads durations and sizes own-property-only (#785)', () => {
  test('a poisoned unit on shutdown-drain-timeout throws instead of yielding NaN', () => {
    const config = Config.parseString('actor-ts { system { shutdown-drain-timeout = 1constructor } }');
    expect(() => config.getDuration('actor-ts.system.shutdown-drain-timeout')).toThrow(
      /Unknown duration unit "constructor"/,
    );
  });

  test('a poisoned unit on default-phase-timeout throws instead of yielding NaN', () => {
    const config = Config.parseString(
      'actor-ts { coordinated-shutdown { default-phase-timeout = 1constructor } }',
    );
    expect(() => config.getDuration('actor-ts.coordinated-shutdown.default-phase-timeout')).toThrow(
      /Unknown duration unit "constructor"/,
    );
  });

  test('a poisoned unit on a byte bound throws instead of disabling the cap', () => {
    // `limit > NaN` is false, so a NaN cap compares false against everything.
    const config = Config.parseString('actor-ts { cluster { remote { max-frame-bytes = 1constructor } } }');
    expect(() => config.getBytes('actor-ts.cluster.remote.max-frame-bytes')).toThrow(
      /Unknown size unit "constructor"/,
    );
  });

  test('a legitimate duration and size are unaffected', () => {
    const config = Config.parseString('d = 2s\nsz = 4 KiB');
    expect(config.getDuration('d')).toBe(2_000);
    expect(config.getBytes('sz')).toBe(4096);
  });
});

// #785 hardened `parseDuration` / `parseSize`, which is only half the path.
// `getDuration` and `getBytes` short-circuit on `typeof value === 'number'` and
// hand the value back without ever calling a parser, so the postcondition those
// two functions now promise was simply not on the numeric branch — and `NaN` and
// `Infinity` are both `'number'` to `typeof`.
//
// The two branches are reachable from different places, which is why both are
// pinned below.  A *numeric* non-finite value needs a code-supplied overrides
// object (`ActorSystemOptions.withConfig`, `Config.fromObject`) — HOCON text
// cannot carry one, because `HoconParser` tests `Number.isFinite` on a numeric
// literal and falls back to a string.  That fallback is exactly what leaves
// `getNumber` open on its *string* branch: the overflowing literal arrives as a
// string, `getNumber`'s own numeric regex matches it, and `Number(...)` returns
// the `Infinity` the parser refused to produce.  So `getNumber` is reachable
// from an `application.conf` a user wrote, not only from code.
describe('Config refuses a non-finite number, duration or size (#1513)', () => {
  test('a NaN drain budget is refused, and the error names the key', () => {
    // `Number(process.env.DRAIN_MS)` with the variable unset is the realistic
    // origin, and it is nowhere near the key it lands on — so naming the path
    // is the whole value of failing here rather than at the timer.
    const config = Config.fromObject({
      'actor-ts': { system: { 'shutdown-drain-timeout': Number.NaN } },
    });
    expect(() => config.getDuration('actor-ts.system.shutdown-drain-timeout')).toThrow(ConfigError);
    expect(() => config.getDuration('actor-ts.system.shutdown-drain-timeout')).toThrow(
      /Config at "actor-ts\.system\.shutdown-drain-timeout" is not a finite duration \(got NaN\)/,
    );
  });

  test('an infinite duration is refused in both signs', () => {
    const positive = Config.fromObject({ d: Number.POSITIVE_INFINITY });
    expect(() => positive.getDuration('d')).toThrow(/is not a finite duration \(got Infinity\)/);
    const negative = Config.fromObject({ d: Number.NEGATIVE_INFINITY });
    expect(() => negative.getDuration('d')).toThrow(/is not a finite duration \(got -Infinity\)/);
  });

  test('a non-finite byte bound is refused instead of disabling the cap', () => {
    // `limit > NaN` and `limit > Infinity` are both false, so either one turns
    // a frame cap into no cap at all.
    const notANumber = Config.fromObject({
      'actor-ts': { cluster: { remote: { 'max-frame-bytes': Number.NaN } } },
    });
    expect(() => notANumber.getBytes('actor-ts.cluster.remote.max-frame-bytes')).toThrow(
      /Config at "actor-ts\.cluster\.remote\.max-frame-bytes" is not a finite size \(got NaN\)/,
    );
    const infinite = Config.fromObject({
      'actor-ts': { cluster: { remote: { 'max-frame-bytes': Number.POSITIVE_INFINITY } } },
    });
    expect(() => infinite.getBytes('actor-ts.cluster.remote.max-frame-bytes')).toThrow(
      /is not a finite size \(got Infinity\)/,
    );
  });

  test('getNumber refuses a non-finite numeric override', () => {
    // The same class one branch over: `getInt` was already safe by accident,
    // because `Number.isInteger` is false for both, but `getNumber` feeds
    // thresholds that are compared with `>` — `unreachable-threshold`,
    // `down-threshold` — where an Infinity never trips and downing stops.
    expect(() => Config.fromObject({ n: Number.NaN }).getNumber('n')).toThrow(
      /Config at "n" is not a finite number \(got NaN\)/,
    );
    expect(() => Config.fromObject({ n: Number.POSITIVE_INFINITY }).getNumber('n')).toThrow(
      /is not a finite number \(got Infinity\)/,
    );
  });

  test('getNumber refuses an overflowing literal written in HOCON text', () => {
    // Not a code override: the parser keeps a literal this long as a *string*
    // precisely because it is not finite, and `getNumber`'s string branch then
    // `Number()`s it back into the Infinity the parser declined to build.
    const config = Config.parseString(`n = ${'9'.repeat(400)}`);
    expect(() => config.getNumber('n')).toThrow(/is not a finite number \(got Infinity\)/);
    expect(() => config.getInt('n')).toThrow(ConfigError);
  });

  // The other direction, and the one that catches an over-broad fix: routing
  // the numeric branch through `parseDuration` / `parseSize` instead of
  // checking it would change what comes back.  Every finite duration and
  // number has to come back exactly as it went in, fractions included, and so
  // does every size that is a whole number of bytes.
  test('a finite numeric value is returned unchanged, a fraction included wherever it is no size', () => {
    const config = Config.fromObject({ whole: 1_500, fraction: 1.7, negative: -500, zero: 0 });
    expect(config.getDuration('whole')).toBe(1_500);
    expect(config.getDuration('fraction')).toBe(1.7);
    expect(config.getDuration('negative')).toBe(-500);
    expect(config.getBytes('whole')).toBe(1_500);
    expect(config.getBytes('zero')).toBe(0);
    expect(config.getNumber('fraction')).toBe(1.7);
    expect(config.getNumber('zero')).toBe(0);
  });

  // A size is a whole number of bytes (#1728), and a bare number never reaches
  // `parseSize`, so `getBytes` checks it itself — where, unlike the parser, it
  // knows the key.  It used to hand a bare fraction back as it was.
  test('getBytes refuses a bare fraction, from code and from HOCON alike, naming the key', () => {
    const fromCode = Config.fromObject({ fraction: 1.7 });
    expect(() => fromCode.getBytes('fraction')).toThrow(ConfigError);
    expect(() => fromCode.getBytes('fraction')).toThrow('Config at "fraction" is not a whole number of bytes (got 1.7)');
    const fromHocon = Config.parseString('a.max-bytes = 10.5');
    expect(() => fromHocon.getBytes('a.max-bytes')).toThrow(
      'Config at "a.max-bytes" is not a whole number of bytes (got 10.5)',
    );
    // A whole number written with a decimal point is a whole number of bytes.
    expect(Config.parseString('a = 1420.0').getBytes('a')).toBe(1_420);
  });

  test('a string that does not parse is a ConfigError naming its key, and keeps the text of the parser (#1761)', () => {
    const config = Config.parseString(['a.duration = 5x', 'a.size = 1.1K'].join('\n'));
    let duration: unknown = null;
    try { config.getDuration('a.duration'); } catch (e) { duration = e; }
    expect(duration).toBeInstanceOf(ConfigError);
    expect((duration as Error).message).toBe('Config at "a.duration" is not a valid duration: Unknown duration unit "x" in 5x');
    expect((duration as Error).cause).toBeInstanceOf(Error);
    expect(() => config.getBytes('a.size')).toThrow(
      'Config at "a.size" is not a valid size: Invalid size: 1.1K is not a whole number of bytes',
    );
  });

  test('the string branches keep the messages #785 gave them', () => {
    // A fix applied to the wrong layer — hardening `requireValue`, say — would
    // change what a bad *string* reports, and these two messages are what
    // `Duration.test.ts` and `Size.test.ts` pin the parsers on.
    const config = Config.parseString('d = 1constructor\nsz = 1constructor');
    expect(() => config.getDuration('d')).toThrow(/Unknown duration unit "constructor"/);
    expect(() => config.getBytes('sz')).toThrow(/Unknown size unit "constructor"/);
  });
});
