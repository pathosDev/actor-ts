/**
 * Serialization round-trip — JSON vs CBOR, on the two built-in serializers
 * every cross-node message, persisted event and snapshot goes through (#528).
 *
 * One op is `fromBinary(toBinary(value))`: what a value costs to leave one
 * node and arrive at another, without the socket.  Three payload shapes,
 * because the two codecs diverge on exactly these axes:
 *
 *   - **small event** — a flat object of a few scalars, the common case for
 *     a domain event or a command; per-call overhead dominates.
 *   - **nested document** — 100 records with nested objects and arrays;
 *     traversal and string handling dominate.
 *   - **binary + rich types** — a 16 KB `Uint8Array`, a `Date`, a `Map` and a
 *     `bigint`.  JSON carries them as tagged JSON trees (base64 for the bytes),
 *     CBOR natively, so this is where the binary codec is meant to earn its
 *     keep.
 *
 * Each row also prints the encoded size once, because a codec that is faster
 * and twice as large has moved the cost to the wire, not removed it.
 *
 *   bun run benchmarks/serialization/round-trip.ts
 */
import { CborSerializer, JsonSerializer, type Serializer } from '../../src/serialization/index.js';
import { formatBytes } from '../lib/stats.js';
import { runGroup } from '../lib/harness.js';

const SMALL_EVENT = { kind: 'deposited', accountId: 'account-4711', amount: 125.5, sequenceNr: 42, confirmed: true };

const NESTED_DOCUMENT = {
  kind: 'catalogue',
  items: Array.from({ length: 100 }, (_unused, index) => ({
    id: `item-${index}`,
    price: index * 1.25,
    tags: ['a', 'b', `tag-${index % 7}`],
    dimensions: { width: index, height: index * 2, depth: 3 },
    inStock: index % 3 !== 0,
  })),
};

const BINARY_AND_RICH = {
  kind: 'attachment',
  bytes: new Uint8Array(16 * 1_024).map((_unused, index) => index % 251),
  createdAt: new Date(1_700_000_000_000),
  headers: new Map<string, string>([
    ['content-type', 'application/octet-stream'],
    ['x-trace', 'abc123'],
  ]),
  size: 2n ** 70n,
};

const PAYLOADS = [
  { name: 'small event', value: SMALL_EVENT, iterations: 20_000 },
  { name: 'nested document', value: NESTED_DOCUMENT, iterations: 2_000 },
  { name: 'binary + rich types', value: BINARY_AND_RICH, iterations: 2_000 },
] as const;

function roundTrip(serializer: Serializer, value: unknown): void {
  const decoded = serializer.fromBinary(serializer.toBinary(value), '');
  // A decoder that returned nothing would be very fast; keep it honest.
  if (decoded === undefined) throw new Error(`${serializer.name} round-trip lost the value`);
}

async function main(): Promise<void> {
  const serializers: ReadonlyArray<Serializer> = [new JsonSerializer(), new CborSerializer()];

  console.log('\n  Encoded size per payload:');
  for (const { name, value } of PAYLOADS) {
    const sizes = serializers.map((serializer) => `${serializer.name} ${formatBytes(serializer.toBinary(value).byteLength)}`);
    console.log(`    ${name.padEnd(22)} ${sizes.join('   ')}`);
  }

  await runGroup(
    'serialization · round-trip (toBinary → fromBinary)',
    PAYLOADS.flatMap(({ name, value, iterations }) =>
      serializers.map((serializer) => ({
        name: `${serializer.name} · ${name}`,
        unit: 'trip',
        iterations,
        run: () => roundTrip(serializer, value),
      })),
    ),
  );
}

void main();
