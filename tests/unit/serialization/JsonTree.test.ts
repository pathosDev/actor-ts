import { describe, expect, spyOn, test } from 'bun:test';
import fc from 'fast-check';
import {
  decodeJsonTree,
  encodeJsonTree,
  fromBase64,
  toBase64,
  type JsonTreeEncodeOptions,
} from '../../../src/serialization/JsonTree.js';
import { SerializationError } from '../../../src/serialization/Serializer.js';
import { BidirectionalMap } from '../../../src/util/BidirectionalMap.js';
import { BidirectionalMultiMap } from '../../../src/util/BidirectionalMultiMap.js';

function rt<T>(value: T, options?: JsonTreeEncodeOptions): unknown {
  return decodeJsonTree(encodeJsonTree(value, options));
}

describe('JsonTree — tagged round-trips', () => {
  test('primitives pass through under both policies', () => {
    for (const options of [undefined, { undefinedValues: 'omit' } as const]) {
      expect(rt(1, options)).toBe(1);
      expect(rt('hi', options)).toBe('hi');
      expect(rt(true, options)).toBe(true);
      expect(rt(null, options)).toBe(null);
    }
  });

  test('Date, Map, Set, bigint, Uint8Array round-trip as instances', () => {
    const at = new Date('2024-03-15T10:20:30.456Z');
    expect(rt(at)).toBeInstanceOf(Date);
    expect((rt(at) as Date).toISOString()).toBe(at.toISOString());

    const map = new Map<unknown, unknown>([
      ['a', 1],
      [2n, new Set(['x'])],
    ]);
    const decodedMap = rt(map) as Map<unknown, unknown>;
    expect(decodedMap).toBeInstanceOf(Map);
    expect(decodedMap.get('a')).toBe(1);
    const nested = Array.from(decodedMap.entries()).find(([k]) => k === 2n)?.[1];
    expect(nested).toBeInstanceOf(Set);
    expect(Array.from(nested as Set<string>)).toEqual(['x']);

    const set = rt(new Set([1, 'two', 3n])) as Set<unknown>;
    expect(set).toBeInstanceOf(Set);
    expect(Array.from(set)).toEqual([1, 'two', 3n]);

    expect(rt(12345678901234567890n)).toBe(12345678901234567890n);

    const bytes = rt(new Uint8Array([1, 2, 3])) as Uint8Array;
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(Array.from(bytes)).toEqual([1, 2, 3]);
  });

  test('rich types survive nested inside objects and arrays', () => {
    const decoded = rt({ deep: [{ when: new Date(0), who: new Set(['a']) }] }) as {
      deep: Array<{ when: Date; who: Set<string> }>;
    };
    expect(decoded.deep[0]!.when).toBeInstanceOf(Date);
    expect(decoded.deep[0]!.who).toBeInstanceOf(Set);
  });
});

describe('JsonTree — undefined policy', () => {
  test("'reject' (default) throws on undefined anywhere", () => {
    expect(() => encodeJsonTree(undefined)).toThrow(SerializationError);
    expect(() => encodeJsonTree({ a: undefined })).toThrow(SerializationError);
    expect(() => encodeJsonTree([undefined])).toThrow(SerializationError);
    expect(() => encodeJsonTree(new Set([undefined]))).toThrow(SerializationError);
  });

  test("'omit' drops undefined object properties, like JSON.stringify", () => {
    const encoded = encodeJsonTree({ a: undefined, b: 1 }, { undefinedValues: 'omit' });
    expect(encoded).toEqual({ b: 1 });
  });

  test("'omit' preserves undefined value positions via the __undefined__ tag (#889)", () => {
    expect(encodeJsonTree([1, undefined, 2], { undefinedValues: 'omit' })).toEqual([1, { __undefined__: true }, 2]);
    expect(rt([1, undefined, 2], { undefinedValues: 'omit' })).toEqual([1, undefined, 2]);
    expect(rt(new Set([undefined]), { undefinedValues: 'omit' })).toEqual(new Set([undefined]));
    const map = rt(new Map([['k', undefined]]), { undefinedValues: 'omit' }) as Map<string, unknown>;
    expect(map.has('k')).toBe(true);
    expect(map.get('k')).toBeUndefined();
    // Sparse-array holes read as undefined and behave the same way.
    // eslint-disable-next-line no-sparse-arrays
    expect(rt([1, , 2], { undefinedValues: 'omit' })).toEqual([1, undefined, 2]);
  });

  test("a root-level undefined throws under 'omit' too", () => {
    expect(() => encodeJsonTree(undefined, { undefinedValues: 'omit' })).toThrow(SerializationError);
  });

  test("'omit' still rejects functions and symbols — those are bugs, not data", () => {
    expect(() => encodeJsonTree({ f: () => 0 }, { undefinedValues: 'omit' })).toThrow(SerializationError);
    expect(() => encodeJsonTree({ s: Symbol('x') }, { undefinedValues: 'omit' })).toThrow(SerializationError);
  });
});

describe('JsonTree — toJSON', () => {
  class Money {
    constructor(readonly cents: number) {}
    toJSON(): { currency: string; cents: number } {
      return { currency: 'EUR', cents: this.cents };
    }
  }

  test('honours toJSON() on class instances, top-level and nested', () => {
    expect(rt(new Money(150))).toEqual({ currency: 'EUR', cents: 150 });
    expect(rt({ price: new Money(99) })).toEqual({ price: { currency: 'EUR', cents: 99 } });
  });

  test('a toJSON() result that looks like a tag is escaped, not misdecoded', () => {
    const sneaky = { toJSON: () => ({ __set__: [1, 2] }) };
    expect(rt(sneaky)).toEqual({ __set__: [1, 2] });
  });

  test('toJSON() returning `this` terminates with an error instead of recursing forever', () => {
    const selfish: { toJSON?: unknown } = {};
    selfish.toJSON = () => selfish;
    // The result is walked without re-consulting toJSON, so the walk meets
    // the own `toJSON` function property and rejects it loudly.
    expect(() => encodeJsonTree(selfish)).toThrow(SerializationError);
  });

  test('toJSON() returning undefined behaves like an undefined value', () => {
    const vanishing = { toJSON: () => undefined };
    expect(encodeJsonTree({ a: vanishing, b: 1 }, { undefinedValues: 'omit' })).toEqual({ b: 1 });
    expect(rt([vanishing], { undefinedValues: 'omit' })).toEqual([undefined]);
    expect(() => encodeJsonTree({ a: vanishing })).toThrow(SerializationError);
  });

  test('Date is tagged before toJSON is consulted — it stays a Date', () => {
    expect(rt({ at: new Date(0) })).toEqual({ at: new Date(0) });
  });
});

describe('JsonTree — cycles and DAGs', () => {
  test('a self-referencing object reports a SerializationError with the path', () => {
    const a: Record<string, unknown> = { name: 'a' };
    a['self'] = { inner: a };
    expect(() => encodeJsonTree(a)).toThrow(/circular reference at \$\.self\.inner/);
  });

  test('cycles through arrays and Map values are caught too', () => {
    const arr: unknown[] = [1];
    arr.push(arr);
    expect(() => encodeJsonTree(arr)).toThrow(SerializationError);

    const map = new Map<string, unknown>();
    map.set('me', map);
    expect(() => encodeJsonTree(map)).toThrow(SerializationError);
  });

  test('a DAG (shared sibling reference) is allowed and duplicated', () => {
    const shared = { v: 1 };
    const encoded = encodeJsonTree({ left: shared, right: shared }) as {
      left: { v: number };
      right: { v: number };
    };
    expect(encoded.left).toEqual({ v: 1 });
    expect(encoded.right).toEqual({ v: 1 });
    expect(encoded.left).not.toBe(encoded.right);
  });
});

describe('JsonTree — literal escape and decode tightening', () => {
  test('user data shaped like a tag round-trips as plain data', () => {
    expect(rt({ __set__: [1, 2] })).toEqual({ __set__: [1, 2] });
    expect(rt({ __date__: 'not a date' })).toEqual({ __date__: 'not a date' });
    expect(rt({ __serialized__: { id: 1 } })).toEqual({ __serialized__: { id: 1 } });
    expect(rt({ __literal__: 'meta' })).toEqual({ __literal__: 'meta' });
  });

  test('the escape wrapper is what actually gets written', () => {
    expect(encodeJsonTree({ __set__: [1] })).toEqual({ __literal__: { __set__: [1] } });
  });

  test('escaped values still decode their inner tree', () => {
    const decoded = rt({ __set__: new Date(0) }) as { __set__: Date };
    expect(decoded.__set__).toBeInstanceOf(Date);
  });

  test('a tag key next to other keys is plain data — no escape, no decode', () => {
    expect(encodeJsonTree({ __set__: [1], other: 2 })).toEqual({ __set__: [1], other: 2 });
    expect(decodeJsonTree({ __date__: '2024-01-01', extra: 1 })).toEqual({ __date__: '2024-01-01', extra: 1 });
  });

  test('an unknown single "__x__"-style key is plain data', () => {
    expect(decodeJsonTree({ __custom__: 1 })).toEqual({ __custom__: 1 });
  });

  test('malformed tag payloads fail loudly instead of producing garbage', () => {
    expect(() => decodeJsonTree({ __map__: 'not-entries' })).toThrow(SerializationError);
    expect(() => decodeJsonTree({ __set__: 42 })).toThrow(SerializationError);
    expect(() => decodeJsonTree({ __date__: 123 })).toThrow(SerializationError);
    expect(() => decodeJsonTree({ __bytes__: [] })).toThrow(SerializationError);
    expect(() => decodeJsonTree({ __bigint__: 7 })).toThrow(SerializationError);
  });

  // Well-typed payloads whose constructor still refuses them.  These used to
  // escape as a raw SyntaxError / TypeError / RangeError naming neither the
  // tag nor the value, which on a replay is the difference between a report
  // and a riddle (#1036).
  test('a well-typed but unbuildable payload is a SerializationError too', () => {
    expect(() => decodeJsonTree({ __regexp__: { source: '(', flags: '' } })).toThrow(SerializationError);
    expect(() => decodeJsonTree({ __regexp__: { source: 'a', flags: 'zz' } })).toThrow(SerializationError);
    expect(() => decodeJsonTree({ __url__: '/relative' })).toThrow(SerializationError);
    // Three bytes cannot be a whole number of Int32Array elements.
    expect(() => decodeJsonTree({ __typedarray__: { kind: 'Int32Array', data: 'AAAA' } })).toThrow(SerializationError);
    expect(() => decodeJsonTree({ __typedarray__: { kind: 'NotAView', data: '' } })).toThrow(SerializationError);
    // A string that is not an integer once made BigInt() throw a raw
    // SyntaxError (#1449); the spelling check refuses it before the parse now.
    expect(() => decodeJsonTree({ __bigint__: 'abc' })).toThrow(SerializationError);
    expect(() => decodeJsonTree({ __bigint__: '1.5' })).toThrow(SerializationError);
  });

  // The message names what the tag expected rather than echoing what it got,
  // and keeps no cause: V8's own message for an unparsable string repeats the
  // whole of it.  The string stays inside the digit bound (see the next
  // block), so what refuses it is the spelling check.
  test('an unparsable __bigint__ names the tag and does not echo the digits', () => {
    const digits = `${'9'.repeat(2_000)}.5`;
    let thrown: unknown;
    try {
      decodeJsonTree({ __bigint__: digits });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(SerializationError);
    const error = thrown as SerializationError;
    expect(error.message).toBe('Malformed __bigint__ tag: expected a decimal integer string');
    expect(error.message).not.toContain('99999');
    expect('cause' in error).toBe(false);
  });
});

/**
 * Parsing a decimal string costs more than linear time in its length, and the
 * walker is reached by request bodies, cluster frames and journal rows alike,
 * so the digit string of a `__bigint__` is bounded before `BigInt()` sees it.
 * The bound is the decimal length of the widest integers the CBOR codec's
 * bignum cap admits — 1024 bytes of magnitude, `-2^8192` up to `2^8192 - 1` —
 * which is 2467 digits at both ends, and the parsed value is then held to that
 * range, so the two codecs accept the same integers (#967).
 */
describe('JsonTree — the __bigint__ digit bound', () => {
  const largest = (1n << 8192n) - 1n;
  const smallest = -(1n << 8192n);
  const LENGTH_REFUSAL = 'Malformed __bigint__ tag: expected at most 2467 digits';

  function thrownBy(action: () => unknown): unknown {
    try {
      action();
    } catch (e) {
      return e;
    }
    return undefined;
  }

  test('both ends of the range carry 2467 digits and round-trip', () => {
    expect(largest.toString()).toHaveLength(2467);
    // A minus sign and 2467 digits: 2^8192 is no longer than 2^8192 - 1.
    expect(smallest.toString()).toHaveLength(1 + 2467);
    for (const value of [largest, smallest]) {
      expect(rt(value)).toBe(value);
      expect(decodeJsonTree(JSON.parse(JSON.stringify(encodeJsonTree(value))))).toBe(value);
    }
  });

  test('one digit more is refused before BigInt() parses anything', () => {
    const spy = spyOn(globalThis, 'BigInt');
    try {
      // The spy does see the decoder's own call — without this, the "never
      // called" below would also hold for a spy that observes nothing.
      expect(decodeJsonTree({ __bigint__: '12345' })).toBe(12345n);
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockClear();

      const tooLong = [
        '1'.repeat(2468),
        `-${'1'.repeat(2468)}`,
        // In range as a value, but the string is what BigInt() pays for.
        `0${largest.toString()}`,
      ];
      for (const digits of tooLong) {
        const error = thrownBy(() => decodeJsonTree({ __bigint__: digits }));
        expect(error).toBeInstanceOf(SerializationError);
        expect((error as Error).message).toBe(LENGTH_REFUSAL);
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('four million digits are refused in well under 50 ms', () => {
    const tag = { __bigint__: '9'.repeat(4_000_000) };
    const started = performance.now();
    const error = thrownBy(() => decodeJsonTree(tag));
    const elapsed = performance.now() - started;
    expect(error).toBeInstanceOf(SerializationError);
    expect(elapsed).toBeLessThan(50);
  });

  // 2467 digits reach up to 10^2467 - 1, about nine times 2^8192.  The digit
  // bound only keeps the parse cheap; the value is then held to the CBOR
  // range itself, whose negative end is one further out than its positive
  // one because a tag 3 carries -1 - n.
  test('a value past either end is refused even when it has no more digits', () => {
    const outside = [largest + 1n, smallest - 1n, 10n ** 2467n - 1n, -(10n ** 2467n - 1n)];
    for (const value of outside) {
      expect(value.toString().replace('-', '').length).toBeLessThanOrEqual(2467);
      const error = thrownBy(() => decodeJsonTree({ __bigint__: value.toString() }));
      expect(error).toBeInstanceOf(SerializationError);
      expect((error as Error).message).toBe('Malformed __bigint__ tag: expected an integer from -2^8192 to 2^8192 - 1');
    }
  });

  test('the refusal names the bound, not the digits, and keeps no cause', () => {
    const error = thrownBy(() => decodeJsonTree({ __bigint__: '9'.repeat(100_000) }));
    expect(error).toBeInstanceOf(SerializationError);
    expect((error as Error).message).toBe(LENGTH_REFUSAL);
    expect('cause' in (error as Error)).toBe(false);
  });

  test('the encoder still writes every bigint the decoder accepts', () => {
    for (const value of [largest, smallest, largest - 1n, smallest + 1n, 0n, -1n]) {
      expect(encodeJsonTree(value)).toEqual({ __bigint__: value.toString() });
      expect(rt(value)).toBe(value);
    }
    fc.assert(
      fc.property(fc.bigInt({ min: smallest, max: largest }), (value) => {
        expect(decodeJsonTree(JSON.parse(JSON.stringify(encodeJsonTree(value))))).toBe(value);
      }),
    );
  });

  // Written, a value past either end is a journal row every recovery fails
  // on, or a frame the receiving peer answers by closing the connection.
  // Refused at encode, the error reaches whoever called persist(), tell or
  // toBinary while they can still act on it.
  test('a bigint past either end is refused when it is written, wherever it sits', () => {
    for (const value of [largest + 1n, smallest - 1n, 10n ** 3000n]) {
      const nested = thrownBy(() => encodeJsonTree({ ledger: [value] }));
      expect(nested).toBeInstanceOf(SerializationError);
      expect((nested as Error).message).toBe('bigint outside -2^8192 to 2^8192 - 1 at $.ledger[0]');
      const root = thrownBy(() => encodeJsonTree(value, { undefinedValues: 'omit' }));
      expect(root).toBeInstanceOf(SerializationError);
      expect((root as Error).message).toBe('bigint outside -2^8192 to 2^8192 - 1 at $');
    }
  });

  // The encoder writes `String(value)`: a minus sign only below zero, then
  // decimal digits with no leading zero, `0` itself aside.  BigInt() reads far
  // more than that, and not the same set on every engine — Bun returns 0n for
  // a lone '-' or '+', where Node throws — so nothing else is parsed at all.
  const refusedSpellings: ReadonlyArray<readonly [string, string]> = [
    ['an empty string', ''],
    ['a lone minus sign', '-'],
    ['a lone plus sign', '+'],
    ['a plus sign', '+5'],
    ['a hex prefix', '0x1f'],
    ['an upper-case hex prefix', '0X1F'],
    ['an octal prefix', '0o17'],
    ['a binary prefix', '0b101'],
    ['leading whitespace', ' 5'],
    ['trailing whitespace', '5 '],
    ['a tab', '\t5'],
    ['a leading newline', '\n5'],
    ['a trailing newline', '5\n'],
    ['a leading zero', '007'],
    ['a doubled zero', '00'],
    ['negative zero', '-0'],
    ['a negative leading zero', '-007'],
    ['a fraction', '1.5'],
    ['an exponent', '1e3'],
    ['a numeric separator', '1_000'],
    ['a bigint literal suffix', '5n'],
    ['digits outside ASCII', '١٢٣'],
  ];

  for (const [what, digits] of refusedSpellings) {
    test(`${what} (${JSON.stringify(digits)}) is refused`, () => {
      const error = thrownBy(() => decodeJsonTree({ __bigint__: digits }));
      expect(error).toBeInstanceOf(SerializationError);
      expect((error as Error).message).toBe('Malformed __bigint__ tag: expected a decimal integer string');
    });
  }

  test('no refused spelling reaches BigInt()', () => {
    const spy = spyOn(globalThis, 'BigInt');
    try {
      expect(decodeJsonTree({ __bigint__: '-12345' })).toBe(-12345n);
      expect(spy).toHaveBeenCalledTimes(1);
      spy.mockClear();
      for (const [, digits] of refusedSpellings) {
        expect(thrownBy(() => decodeJsonTree({ __bigint__: digits }))).toBeInstanceOf(SerializationError);
      }
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  test('every spelling the encoder writes still decodes', () => {
    // There is no negative zero among bigints, so the encoder never writes '-0'.
    expect(String(-0n)).toBe('0');
    for (const value of [0n, -1n, 1n, 10n, -10n, 1234567890123456789n, largest, smallest]) {
      expect(encodeJsonTree(value)).toEqual({ __bigint__: String(value) });
      expect(decodeJsonTree({ __bigint__: String(value) })).toBe(value);
    }
  });
});

describe('JsonTree — backward compatibility with plain JSON', () => {
  test('legacy plain-JSON trees decode unchanged', () => {
    const legacy = JSON.parse('{"n":1,"list":["a",null,3.5],"nested":{"flag":true}}');
    const decoded = decodeJsonTree(legacy);
    expect(decoded).toEqual({ n: 1, list: ['a', null, 3.5], nested: { flag: true } });
    expect(Object.getPrototypeOf(decoded)).toBe(Object.prototype);
  });

  test('JSON-safe values encode to themselves (modulo copying)', () => {
    const value = { n: 1, list: ['a', null], nested: { flag: true } };
    expect(encodeJsonTree(value)).toEqual(value);
  });
});

describe('JsonTree — __proto__ hardening (#9)', () => {
  test('decode keeps a "__proto__" key as own data and the prototype untouched', () => {
    const hostile = JSON.parse('{"__proto__":{"polluted":true},"x":1}');
    const out = decodeJsonTree(hostile) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
    expect(out['x']).toBe(1);
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  test('encode preserves an own "__proto__" data property the same way', () => {
    const withProto = JSON.parse('{"__proto__":{"y":9},"x":1}');
    const encoded = encodeJsonTree(withProto) as Record<string, unknown>;
    expect(Object.getPrototypeOf(encoded)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(encoded, '__proto__')).toBe(true);
    expect(encoded['x']).toBe(1);
    expect(({} as Record<string, unknown>)['y']).toBeUndefined();
  });
});

describe('JsonTree — full type fidelity (#889)', () => {
  test('NaN, Infinity, -Infinity and -0 round-trip exactly', () => {
    expect(Number.isNaN(rt(NaN))).toBe(true);
    expect(rt(Infinity)).toBe(Infinity);
    expect(rt(-Infinity)).toBe(-Infinity);
    expect(Object.is(rt(-0), -0)).toBe(true);
    expect(Object.is(rt(0), 0)).toBe(true);
    const nested = rt({ stats: [NaN, Infinity], limit: -0 }) as { stats: number[]; limit: number };
    expect(Number.isNaN(nested.stats[0]!)).toBe(true);
    expect(nested.stats[1]).toBe(Infinity);
    expect(Object.is(nested.limit, -0)).toBe(true);
  });

  test('finite numbers stay bare — no tag overhead', () => {
    expect(encodeJsonTree(42)).toBe(42);
    expect(encodeJsonTree(3.14)).toBe(3.14);
  });

  test('RegExp round-trips source and flags; lastIndex is not carried', () => {
    const pattern = /order-\d+/gi;
    pattern.lastIndex = 7;
    const decoded = rt(pattern) as RegExp;
    expect(decoded).toBeInstanceOf(RegExp);
    expect(decoded.source).toBe(pattern.source);
    expect(decoded.flags).toBe('gi');
    expect(decoded.lastIndex).toBe(0);
  });

  test('URL round-trips as a URL instance (toJSON must not flatten it)', () => {
    const url = rt(new URL('https://example.com/a?b=1#c')) as URL;
    expect(url).toBeInstanceOf(URL);
    expect(url.href).toBe('https://example.com/a?b=1#c');
  });

  test('Error round-trips name, message and cause — never the stack', () => {
    const cause = new RangeError('too deep');
    const error = new TypeError('bad shape', { cause });
    const encoded = encodeJsonTree(error) as { __error__: Record<string, unknown> };
    expect('stack' in encoded.__error__).toBe(false);

    const decoded = rt(error) as TypeError & { cause: RangeError };
    expect(decoded).toBeInstanceOf(TypeError);
    expect(decoded.message).toBe('bad shape');
    expect(decoded.cause).toBeInstanceOf(RangeError);
    expect(decoded.cause.message).toBe('too deep');
  });

  test('an unknown error name reconstructs as Error with that name', () => {
    const custom = new Error('boom');
    custom.name = 'PaymentDeclinedError';
    const decoded = rt(custom) as Error;
    expect(decoded).toBeInstanceOf(Error);
    expect(decoded.name).toBe('PaymentDeclinedError');
    expect(decoded.message).toBe('boom');
  });

  test('AggregateError round-trips its member errors', () => {
    const aggregate = new AggregateError([new TypeError('a'), new Error('b')], 'several failed');
    const decoded = rt(aggregate) as AggregateError;
    expect(decoded).toBeInstanceOf(AggregateError);
    expect(decoded.message).toBe('several failed');
    expect(decoded.errors.length).toBe(2);
    expect(decoded.errors[0]).toBeInstanceOf(TypeError);
  });

  test('a self-referencing error cause is a circular-reference error, not a hang', () => {
    const selfCaused = new Error('loop');
    (selfCaused as { cause?: unknown }).cause = selfCaused;
    expect(() => encodeJsonTree(selfCaused)).toThrow(/circular reference/);
  });

  test('typed arrays round-trip with exact values, including offset views', () => {
    expect(Array.from(rt(new Int8Array([-1, 2])) as Int8Array)).toEqual([-1, 2]);
    expect(Array.from(rt(new Uint16Array([65535, 7])) as Uint16Array)).toEqual([65535, 7]);
    expect(Array.from(rt(new Float64Array([1.5, NaN])) as Float64Array)[0]).toBe(1.5);
    expect(Number.isNaN(Array.from(rt(new Float64Array([1.5, NaN])) as Float64Array)[1]!)).toBe(true);
    expect(Array.from(rt(new BigInt64Array([-(2n ** 40n)])) as BigInt64Array)).toEqual([-(2n ** 40n)]);
    expect(Array.from(rt(new Uint8ClampedArray([300])) as Uint8ClampedArray)).toEqual([255]);

    const int32 = rt(new Int32Array([1, -2, 3])) as Int32Array;
    expect(int32).toBeInstanceOf(Int32Array);
    expect(Array.from(int32)).toEqual([1, -2, 3]);

    // An offset view carries only its own window, decoded at offset 0.
    const backing = new Int32Array([9, 10, 11, 12]);
    const window = new Int32Array(backing.buffer, 4, 2);
    expect(Array.from(rt(window) as Int32Array)).toEqual([10, 11]);
  });

  test('DataView and ArrayBuffer round-trip byte-exactly', () => {
    const view = new DataView(new ArrayBuffer(4));
    view.setUint16(0, 513);
    view.setUint16(2, 7);
    const decodedView = rt(view) as DataView;
    expect(decodedView).toBeInstanceOf(DataView);
    expect(decodedView.getUint16(0)).toBe(513);
    expect(decodedView.getUint16(2)).toBe(7);

    const buffer = new Uint8Array([5, 6, 7]).buffer;
    const decodedBuffer = rt(buffer) as ArrayBuffer;
    expect(decodedBuffer).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(decodedBuffer))).toEqual([5, 6, 7]);
  });

  test('Uint8Array keeps its dedicated __bytes__ tag (format stability)', () => {
    const encoded = encodeJsonTree(new Uint8Array([1])) as Record<string, unknown>;
    expect(Object.keys(encoded)).toEqual(['__bytes__']);
  });

  test('Number/String/Boolean wrapper objects unwrap like JSON.stringify', () => {
    expect(rt(new Number(5))).toBe(5);
    expect(rt(new String('x'))).toBe('x');
    expect(rt(new Boolean(false))).toBe(false);
  });

  test('Promise, WeakMap and WeakSet throw instead of storing {}', () => {
    expect(() => encodeJsonTree({ pending: Promise.resolve(1) })).toThrow(/Unsupported value of type Promise/);
    expect(() => encodeJsonTree(new WeakMap())).toThrow(/WeakMap/);
    expect(() => encodeJsonTree(new WeakSet())).toThrow(/WeakSet/);
  });

  test('user data shaped like the new tags round-trips as plain data', () => {
    expect(rt({ __number__: 'nan' })).toEqual({ __number__: 'nan' });
    expect(rt({ __regexp__: 'meta' })).toEqual({ __regexp__: 'meta' });
    expect(rt({ __error__: { name: 'x' } })).toEqual({ __error__: { name: 'x' } });
    expect(rt({ __undefined__: true })).toEqual({ __undefined__: true });
  });

  test('malformed new-tag payloads fail loudly', () => {
    expect(() => decodeJsonTree({ __number__: 'seven' })).toThrow(SerializationError);
    expect(() => decodeJsonTree({ __undefined__: false })).toThrow(SerializationError);
    expect(() => decodeJsonTree({ __regexp__: {} })).toThrow(SerializationError);
    expect(() => decodeJsonTree({ __url__: 7 })).toThrow(SerializationError);
    expect(() => decodeJsonTree({ __error__: { name: 'E' } })).toThrow(SerializationError);
    expect(() => decodeJsonTree({ __typedarray__: { kind: 'Nope', data: '' } })).toThrow(SerializationError);
  });
});

describe('JsonTree — BidirectionalMap (#1035)', () => {
  test('round-trips as a real instance, with the reverse direction rebuilt', () => {
    const source = new BidirectionalMap([
      ['a', 1],
      ['b', 2],
    ]);
    const decoded = rt(source) as BidirectionalMap<string, number>;

    expect(decoded).toBeInstanceOf(BidirectionalMap);
    expect([...decoded]).toEqual([...source]);
    // The half that is not written: it has to come back anyway.
    expect(decoded.getKey(2)).toBe('b');
    expect(decoded.hasValue(1)).toBe(true);
  });

  test('only the forward pairs are written', () => {
    expect(encodeJsonTree(new BidirectionalMap([['a', 1]]))).toEqual({
      __bidirectionalmap__: [['a', 1]],
    });
  });

  test('it is not encoded as a plain Map, despite implementing the interface', () => {
    const encoded = encodeJsonTree(new BidirectionalMap([['a', 1]])) as Record<string, unknown>;
    expect(Object.keys(encoded)).toEqual(['__bidirectionalmap__']);
  });

  test('rich types survive on both the key and the value side', () => {
    const when = new Date('2026-01-02T03:04:05.000Z');
    const source = new BidirectionalMap<Date, bigint>([[when, 7n]]);
    const decoded = rt(source) as BidirectionalMap<Date, bigint>;

    const [key, value] = [...decoded][0]!;
    expect(key).toBeInstanceOf(Date);
    expect(key.toISOString()).toBe(when.toISOString());
    expect(value).toBe(7n);
    expect(decoded.getKey(7n)).toBeInstanceOf(Date);
  });

  test('a nested Map stays a Map inside it', () => {
    const source = new BidirectionalMap<string, Map<string, number>>([['inner', new Map([['x', 1]])]]);
    const decoded = rt(source) as BidirectionalMap<string, Map<string, number>>;

    expect(decoded.get('inner')).toBeInstanceOf(Map);
    expect(decoded.get('inner')?.get('x')).toBe(1);
  });

  test('one nested in an actor-state-shaped object survives', () => {
    const state = { index: new BidirectionalMap([['a', 1]]), revision: 3 };
    const decoded = rt(state) as typeof state;

    expect(decoded.index).toBeInstanceOf(BidirectionalMap);
    expect(decoded.index.getKey(1)).toBe('a');
    expect(decoded.revision).toBe(3);
  });

  test('user data that merely looks like the tag is escaped, not misdecoded', () => {
    expect(encodeJsonTree({ __bidirectionalmap__: [['a', 1]] })).toEqual({
      __literal__: { __bidirectionalmap__: [['a', 1]] },
    });
    expect(rt({ __bidirectionalmap__: [['a', 1]] })).toEqual({
      __bidirectionalmap__: [['a', 1]],
    });
  });

  test('a malformed payload fails loudly', () => {
    expect(() => decodeJsonTree({ __bidirectionalmap__: 'nope' })).toThrow(SerializationError);
    expect(() => decodeJsonTree({ __bidirectionalmap__: [['a']] })).toThrow(SerializationError);
  });

  test('a cycle through it is caught, like any other container', () => {
    const map = new BidirectionalMap<string, unknown>();
    map.set('self', map);
    expect(() => encodeJsonTree(map)).toThrow(/circular reference/);
  });
});

describe('JsonTree — BidirectionalMultiMap (#1037)', () => {
  test('round-trips as a real instance, with the reverse direction rebuilt', () => {
    const source = new BidirectionalMultiMap([
      ['news', 'ada'],
      ['news', 'grace'],
      ['sport', 'ada'],
    ]);
    const decoded = rt(source) as BidirectionalMultiMap<string, string>;

    expect(decoded).toBeInstanceOf(BidirectionalMultiMap);
    expect([...decoded]).toEqual([...source]);
    expect(decoded.size).toBe(3);
    // The half that is not written: it has to come back anyway.
    expect([...decoded.getKeys('ada')]).toEqual(['news', 'sport']);
    expect(decoded.hasRight('grace')).toBe(true);
  });

  test('only the forward adjacency list is written', () => {
    expect(
      encodeJsonTree(
        new BidirectionalMultiMap([
          ['news', 'ada'],
          ['news', 'grace'],
        ]),
      ),
    ).toEqual({
      __bidirectionalmultimap__: [['news', ['ada', 'grace']]],
    });
  });

  test('the private fields never reach the row — no counter, no reverse map', () => {
    const encoded = encodeJsonTree(new BidirectionalMultiMap([['news', 'ada']])) as Record<string, unknown>;
    expect(Object.keys(encoded)).toEqual(['__bidirectionalmultimap__']);
  });

  test('rich types survive on both the left and the right side', () => {
    const when = new Date('2026-01-02T03:04:05.000Z');
    const source = new BidirectionalMultiMap<Date, bigint>([
      [when, 7n],
      [when, 8n],
    ]);
    const decoded = rt(source) as BidirectionalMultiMap<Date, bigint>;

    const [left] = [...decoded.lefts()];
    expect(left).toBeInstanceOf(Date);
    expect(left!.toISOString()).toBe(when.toISOString());
    expect([...decoded.get(left!)]).toEqual([7n, 8n]);
    expect([...decoded.getKeys(7n)][0]).toBeInstanceOf(Date);
  });

  test('a nested Map stays a Map inside it', () => {
    const inner = new Map([['x', 1]]);
    const source = new BidirectionalMultiMap<string, Map<string, number>>([['holder', inner]]);
    const decoded = rt(source) as BidirectionalMultiMap<string, Map<string, number>>;

    const [restored] = [...decoded.get('holder')];
    expect(restored).toBeInstanceOf(Map);
    expect(restored?.get('x')).toBe(1);
  });

  test('one nested in an actor-state-shaped object survives', () => {
    const state = { subscriptions: new BidirectionalMultiMap([['news', 'ada']]), revision: 3 };
    const decoded = rt(state) as typeof state;

    expect(decoded.subscriptions).toBeInstanceOf(BidirectionalMultiMap);
    expect([...decoded.subscriptions.getKeys('ada')]).toEqual(['news']);
    expect(decoded.revision).toBe(3);
  });

  test('a participant left with no partners cannot be restored, because none is written', () => {
    const source = new BidirectionalMultiMap([['news', 'ada']]);
    source.delete('news', 'ada');
    expect(encodeJsonTree(source)).toEqual({ __bidirectionalmultimap__: [] });

    const decoded = rt(source) as BidirectionalMultiMap<string, string>;
    expect(decoded.size).toBe(0);
    expect([...decoded.lefts()]).toEqual([]);
    expect([...decoded.rights()]).toEqual([]);
  });

  test('user data that merely looks like the tag is escaped, not misdecoded', () => {
    expect(encodeJsonTree({ __bidirectionalmultimap__: [['news', ['ada']]] })).toEqual({
      __literal__: { __bidirectionalmultimap__: [['news', ['ada']]] },
    });
    expect(rt({ __bidirectionalmultimap__: [['news', ['ada']]] })).toEqual({
      __bidirectionalmultimap__: [['news', ['ada']]],
    });
  });

  test('a malformed payload fails loudly', () => {
    expect(() => decodeJsonTree({ __bidirectionalmultimap__: 'nope' })).toThrow(SerializationError);
    expect(() => decodeJsonTree({ __bidirectionalmultimap__: [['news']] })).toThrow(SerializationError);
    // A row whose second half is not a list of partners.
    expect(() => decodeJsonTree({ __bidirectionalmultimap__: [['news', 'ada']] })).toThrow(SerializationError);
  });

  test('a cycle through it is caught, like any other container', () => {
    const map = new BidirectionalMultiMap<string, unknown>();
    map.add('self', map);
    expect(() => encodeJsonTree(map)).toThrow(/circular reference/);
  });
});

/**
 * Node and Deno decode base64 into a shared `Buffer` pool and hand back a
 * *view* at a non-zero offset (one sample run: offset 1656 of a 65536-byte
 * pool on Node 26.7.0, offset 96 of an 8192-byte pool on Deno 2.6.8).  Bun
 * returns an exact allocation instead, so on this project's own runner the
 * ownership assertions below are green even on the BROKEN code — the trap
 * #619 was originally filed with.
 *
 * Patching `Buffer.from` reproduces the other two runtimes here so the fix is
 * testable under `bun test` at all: `Buffer.from(arrayBuffer, offset, length)`
 * wraps existing memory without copying, so the stub returns a genuine
 * pool-backed `Buffer`, not a look-alike.  The cross-runtime proof against the
 * real allocators is `tests/smoke/cases/19-json-bytes-ownership.mjs`.
 */
const POOLED_BUFFER_BYTES = 8192;

type BufferFromFunction = (...callArguments: unknown[]) => Buffer;

function withPooledBufferAllocator<T>(body: () => T): T {
  const originalFrom = Buffer.from as unknown as BufferFromFunction;
  const pool = new ArrayBuffer(POOLED_BUFFER_BYTES);
  // Where Deno actually placed the first decode of a fresh pool.
  let nextOffset = 96;
  const pooledFrom: BufferFromFunction = (...callArguments) => {
    const decoded = originalFrom(...callArguments);
    if (nextOffset + decoded.byteLength > POOLED_BUFFER_BYTES) return decoded;
    const pooled = originalFrom(pool, nextOffset, decoded.byteLength);
    pooled.set(decoded);
    nextOffset += decoded.byteLength;
    return pooled;
  };
  Buffer.from = pooledFrom as unknown as typeof Buffer.from;
  try {
    return body();
  } finally {
    Buffer.from = originalFrom as unknown as typeof Buffer.from;
  }
}

describe('JsonTree — base64 helpers', () => {
  test('round-trip bytes of every value 0..255', () => {
    const bytes = new Uint8Array(256);
    for (let i = 0; i < 256; i++) bytes[i] = i;
    expect(Array.from(fromBase64(toBase64(bytes)))).toEqual(Array.from(bytes));
  });

  test('a decode owns its whole backing buffer', () => {
    const decoded = fromBase64(toBase64(new Uint8Array([1, 2, 3, 4])));
    expect(decoded.byteOffset).toBe(0);
    expect(decoded.buffer.byteLength).toBe(decoded.byteLength);
    // A `Buffer` escaping here would turn `rebuildBinaryView`'s `slice()`
    // into a `subarray` and put the pooled view straight back.
    expect(decoded.constructor).toBe(Uint8Array);
  });

  test('a pooled decode is copied out, so one payload cannot read another (#619)', () => {
    const secretBase64 = toBase64(new TextEncoder().encode('SECRET-SESSION-TOKEN-abcdefghij'));
    const attackerBase64 = toBase64(new Uint8Array([1, 2, 3, 4]));
    const [secret, attacker] = withPooledBufferAllocator(() => [fromBase64(secretBase64), fromBase64(attackerBase64)] as const);

    expect(attacker.byteOffset).toBe(0);
    expect(attacker.buffer.byteLength).toBe(attacker.byteLength);
    expect(attacker.buffer).not.toBe(secret.buffer);
    expect(new TextDecoder().decode(new Uint8Array(attacker.buffer))).not.toContain('SECRET');
    expect(Array.from(attacker)).toEqual([1, 2, 3, 4]);
  });

  test('the tagged decode paths hand out owned bytes under a pool (#619)', () => {
    const bytesTag = { __bytes__: toBase64(new Uint8Array([9, 8, 7])) };
    const typedArrayTag = {
      __typedarray__: { kind: 'Uint16Array', data: toBase64(new Uint8Array([1, 0, 2, 0])) },
    };
    const [bytes, counts] = withPooledBufferAllocator(
      () => [decodeJsonTree(bytesTag) as Uint8Array, decodeJsonTree(typedArrayTag) as Uint16Array] as const,
    );

    expect(bytes.byteOffset).toBe(0);
    expect(bytes.buffer.byteLength).toBe(bytes.byteLength);
    expect(Array.from(bytes)).toEqual([9, 8, 7]);
    // The `__typedarray__` sibling normalises separately, and only stays
    // correct while `fromBase64` returns a plain `Uint8Array`.
    expect(counts.byteOffset).toBe(0);
    expect(counts.buffer.byteLength).toBe(counts.byteLength);
    expect(Array.from(counts)).toEqual([1, 2]);
  });
});
