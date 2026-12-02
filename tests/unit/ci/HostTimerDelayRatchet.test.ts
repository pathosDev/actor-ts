/**
 * **A ratchet over host timers whose delay nothing at the call site bounds
 * (#1764).**
 *
 * `setTimeout` and `setInterval` take a signed 32-bit delay.  Past
 * `MAX_TIMER_DELAY_MS` (2^31 - 1 ms, about 24.9 days) every runtime this
 * project supports fires the timer after one millisecond — Node with only a
 * `TimeoutOverflowWarning`, Bun and Deno silently.  #1764 put a ceiling on the
 * options and HOCON keys that reach such delays, but the ceiling lives in a
 * validator, far from the call: a reader of `setTimeout(fire, delayMs)`
 * cannot tell whether `delayMs` came through one.
 *
 * So a call counts when its delay is neither a numeric literal nor an
 * expression that names `MAX_TIMER_DELAY_MS` where it is passed — the shape
 * `Math.min(delay, MAX_TIMER_DELAY_MS)` takes, and the shape a chained timer's
 * slices take.  **A file may hold fewer such calls than the ledger records,
 * never more, and a file the ledger does not name may hold none.**
 *
 * ## Lowering an entry
 *
 * Route the delay through `armChainedTimeout` (`src/Scheduler.ts`) when it can
 * legitimately exceed the ceiling, or clamp it at the call with
 * `MAX_TIMER_DELAY_MS` when it cannot, and drop the count.
 *
 * ## Raising one
 *
 * Needs a reason beside the entry: where the delay is bounded, and why the
 * bound cannot be stated at the call.
 *
 * Like the wall-clock ratchet it is a pattern over text, not a proof: a delay
 * hidden behind a wrapper the scan does not know is invisible to it.  The
 * point is that the ordinary way to write an unbounded timer stops being free.
 */
import { describe, expect, test } from 'bun:test';
import { scanSourceTree, unclampedTimerDelaysIn } from './HostTimerDelayScan.js';

/** The revision the ledger was measured at. */
const LEDGER_REVISION = '1989f72f';

/**
 * Host-timer calls per file whose delay is computed and not clamped at the
 * call, as measured at {@link LEDGER_REVISION}.  Regenerate a row with the
 * scanner in `HostTimerDelayScan.ts`.
 */
const LEGACY_UNCLAMPED_TIMER_DELAYS: Readonly<Record<string, number>> = {
  'src/ActorRef.ts': 1,
  'src/ActorSystem.ts': 3,
  'src/Scheduler.ts': 11,
  'src/cache/InMemoryCache.ts': 1,
  'src/cluster/ClusterReadiness.ts': 1,
  'src/cluster/Transport.ts': 3,
  'src/cluster/bootstrap/StableObservation.ts': 1,
  'src/coordination/leases/InMemoryLease.ts': 2,
  'src/coordination/leases/K8sApi.ts': 1,
  'src/coordination/leases/KubernetesLease.ts': 2,
  'src/discovery/KubernetesApiSeedProvider.ts': 1,
  'src/http/HttpClient.ts': 1,
  'src/http/backend/ExpressBackend.ts': 1,
  'src/http/backend/FastifyBackend.ts': 1,
  'src/http/backend/HonoBackend.ts': 1,
  'src/http/backend/HttpServerBackend.ts': 2,
  'src/http/backend/RequestBodyStream.ts': 3,
  'src/http/middleware/Timeout.ts': 1,
  'src/http/websocket/WebsocketClientActor.ts': 1,
  'src/io/broker/AmqpActor.ts': 1,
  'src/io/broker/EmailBridgeActor.ts': 2,
  'src/io/broker/JetStreamActor.ts': 1,
  'src/io/broker/KafkaActor.ts': 2,
  'src/io/broker/RedisStreamsActor.ts': 1,
  'src/logging/AppendOnlyFile.ts': 1,
  'src/logging/BatchingSink.ts': 2,
  'src/logging/HttpDelivery.ts': 1,
  'src/logging/MultiSinkLogger.ts': 1,
  'src/logging/StreamDrain.ts': 1,
  'src/management/HealthCheck.ts': 1,
  'src/parallelism/ParallelismExtension.ts': 1,
  'src/pattern/After.ts': 1,
  'src/pattern/GracefulStop.ts': 1,
  'src/pattern/Retry.ts': 1,
  'src/persistence/PersistentActor.ts': 1,
  'src/persistence/ReplicatedEventSourcedActor.ts': 1,
  'src/persistence/journals/DynamoDbJournal.ts': 1,
  'src/persistence/object-storage/FilesystemObjectStorageBackend.ts': 1,
  'src/persistence/snapshot-stores/DynamoDbSnapshotStore.ts': 1,
  'src/runtime/http/NodeHonoRunner.ts': 1,
  'src/runtime/tcp/TcpBackend.ts': 1,
  'src/runtime/worker/WebWorkerBackend.ts': 1,
  'src/testkit/AwaitCondition.ts': 1,
  'src/testkit/MultiNodeSpec.ts': 1,
  'src/testkit/ParallelMultiNodeSpec.ts': 2,
  'src/testkit/TestProbe.ts': 2,
  'src/worker/WorkerCluster.ts': 2,
};

/**
 * A floor under the scanner: every ratchet assertion is satisfied by finding
 * nothing, so a scanner that stopped reading the tree would pass them all.
 */
const SCANNER_SANITY_FLOOR = 30;

const scanned = scanSourceTree();

describe('host timers with an unbounded delay do not multiply', () => {
  test('the scanner reads the tree it claims to', () => {
    expect(scanned.reduce((sum, entry) => sum + entry.unclamped, 0)).toBeGreaterThan(SCANNER_SANITY_FLOOR);
  });

  test('the scanner tells a bounded delay from an unbounded one', () => {
    expect(unclampedTimerDelaysIn('setTimeout(fire, 1_000);')).toBe(0);
    expect(unclampedTimerDelaysIn('setTimeout(fire);')).toBe(0);
    expect(unclampedTimerDelaysIn('setTimeout(fire, Math.min(delayMs, MAX_TIMER_DELAY_MS));')).toBe(0);
    expect(unclampedTimerDelaysIn('// setTimeout(fire, delayMs)')).toBe(0);
    expect(unclampedTimerDelaysIn('setTimeout(() => fire(a, b), delayMs);')).toBe(1);
    expect(unclampedTimerDelaysIn('globalThis.setInterval(tick, options.intervalMs);')).toBe(1);
  });

  test.each(scanned.filter((entry) => entry.unclamped > 0))(
    '$file arms no more unbounded host timers than the ledger records',
    ({ file, unclamped }) => {
      const allowed = LEGACY_UNCLAMPED_TIMER_DELAYS[file] ?? 0;
      expect(
        unclamped,
        `${file} passes a computed, unclamped delay to setTimeout/setInterval ${unclamped} time(s); `
          + `the ledger measured ${allowed} at ${LEDGER_REVISION}. A delay past MAX_TIMER_DELAY_MS `
          + '(about 24.9 days) fires after 1 ms. Use armChainedTimeout when it can exceed that, or clamp it '
          + 'with MAX_TIMER_DELAY_MS at the call; if neither fits, raise the entry with the reason beside it.',
      ).toBeLessThanOrEqual(allowed);
    },
  );

  test('the ledger names no file that has since gone, or reached zero', () => {
    const byFile = new Map(scanned.map((entry) => [entry.file, entry.unclamped]));
    expect(
      Object.keys(LEGACY_UNCLAMPED_TIMER_DELAYS).filter((file) => (byFile.get(file) ?? 0) === 0),
      'These entries are spare budget a later change could spend unnoticed. Delete them.',
    ).toEqual([]);
  });
});
