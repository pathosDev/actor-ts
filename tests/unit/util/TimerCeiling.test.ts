/**
 * A delay that ends up in one host timer is refused past `MAX_TIMER_DELAY_MS`
 * (#1764).
 *
 * `setTimeout` and `setInterval` cannot hold a delay above 2 147 483 647 ms
 * (~24.9 days): Bun and Node arm it as 1 ms behind a warning, Deno wraps it.
 * Each row below is a setting that reached such a timer with nothing in
 * front of it, so a 30-day value meant "at once".  The ceiling itself still
 * passes; one past it is refused, naming the constant.
 */
import { describe, expect, test } from 'bun:test';
import { ClusterOptionsValidator } from '../../../src/cluster/ClusterOptions.js';
import { ClusterReadinessOptionsValidator } from '../../../src/cluster/ClusterReadiness.js';
import { TcpTransportOptionsValidator } from '../../../src/cluster/TcpTransportOptions.js';
import { Config, ConfigError } from '../../../src/config/Config.js';
import { ConfigKeys } from '../../../src/config/ConfigKeys.js';
import { LeaseOptionsValidator } from '../../../src/coordination/LeaseOptions.js';
import { KubernetesLeaseOptionsValidator } from '../../../src/coordination/leases/KubernetesLeaseOptions.js';
import { KubernetesApiSeedProviderOptionsValidator } from '../../../src/discovery/KubernetesApiSeedProviderOptions.js';
import { WebsocketClientOptionsValidator } from '../../../src/http/websocket/WebsocketClientOptions.js';
import { EmailBridgeOptionsValidator } from '../../../src/io/broker/EmailBridgeOptions.js';
import { JetStreamOptionsValidator } from '../../../src/io/broker/JetStreamOptions.js';
import { KafkaOptionsValidator } from '../../../src/io/broker/KafkaOptions.js';
import { validateDeliveryOptions } from '../../../src/logging/DeliveryOptions.js';
import { GelfSinkOptionsValidator } from '../../../src/logging/GelfSinkOptions.js';
import { LokiSinkOptionsValidator } from '../../../src/logging/LokiSinkOptions.js';
import { MultiSinkLoggerOptionsValidator } from '../../../src/logging/MultiSinkLoggerOptions.js';
import { OtlpHttpSinkOptionsValidator } from '../../../src/logging/OtlpHttpSinkOptions.js';
import { ParseableSinkOptionsValidator } from '../../../src/logging/ParseableSinkOptions.js';
import { SeqSinkOptionsValidator } from '../../../src/logging/SeqSinkOptions.js';
import { SplunkSinkOptionsValidator } from '../../../src/logging/SplunkSinkOptions.js';
import { HealthCheckRegistryOptionsValidator } from '../../../src/management/HealthCheckRegistryOptions.js';
import { MAX_TIMER_DELAY_MS } from '../../../src/util/Constants.js';
import { OptionsError } from '../../../src/util/OptionsValidator.js';
import { WorkerClusterOptionsValidator } from '../../../src/worker/WorkerClusterOptions.js';
import { readShutdownDrainTimeoutFromConfig, readLoggerCloseTimeoutFromConfig } from '../../../src/ActorSystem.js';
import { readHttpShutdownGracePeriodFromConfig } from '../../../src/http/HttpExtension.js';

/**
 * One row: a name, what validating `value` for it does, and the largest
 * value it accepts — the ceiling, or one below it where another setting
 * that must be larger cannot pass the ceiling itself.
 */
type Row = readonly [name: string, check: (value: number) => void, accepted?: number];

const URL_ = 'https://collector.example.com/';
const BOOTSTRAP = new URL('file:///worker.js');
/** A handshake must stay below `incompleteFrameIdleMs`, which may be at most the ceiling. */
const BELOW = MAX_TIMER_DELAY_MS - 1;

const validate =
  (validator: { validate(settings: object): void }, settings: (value: number) => object) =>
  (value: number): void =>
    validator.validate(settings(value));

const ROWS: readonly Row[] = [
  ['health-checks.check-timeout', validate(new HealthCheckRegistryOptionsValidator(), (v) => ({ checkTimeoutMs: v }))],
  ['MultiSinkLogger closeTimeoutMs', validate(new MultiSinkLoggerOptionsValidator(), (v) => ({ closeTimeoutMs: v }))],
  ['gelf request-timeout', validate(new GelfSinkOptionsValidator(), (v) => ({ requestTimeoutMs: v }))],
  ['loki request-timeout', validate(new LokiSinkOptionsValidator(), (v) => ({ url: URL_, requestTimeoutMs: v }))],
  ['otlp request-timeout', validate(new OtlpHttpSinkOptionsValidator(), (v) => ({ requestTimeoutMs: v }))],
  ['parseable request-timeout', validate(new ParseableSinkOptionsValidator(), (v) => ({ url: URL_, requestTimeoutMs: v }))],
  ['seq request-timeout', validate(new SeqSinkOptionsValidator(), (v) => ({ url: URL_, requestTimeoutMs: v }))],
  [
    'splunk request-timeout',
    validate(new SplunkSinkOptionsValidator(), (v) => ({ url: URL_, token: 'token', requestTimeoutMs: v })),
  ],
  [
    'remote.handshake-timeout (transport)',
    validate(new TcpTransportOptionsValidator(), (v) => ({
      handshakeTimeoutMs: v,
      connectTimeoutMs: 1_000,
      incompleteFrameIdleMs: MAX_TIMER_DELAY_MS,
    })),
    BELOW,
  ],
  [
    'remote.connect-timeout (transport)',
    validate(new TcpTransportOptionsValidator(), (v) => ({
      connectTimeoutMs: v,
      handshakeTimeoutMs: BELOW,
      incompleteFrameIdleMs: MAX_TIMER_DELAY_MS,
    })),
    BELOW,
  ],
  [
    'remote.incomplete-frame-idle (transport)',
    validate(new TcpTransportOptionsValidator(), (v) => ({ incompleteFrameIdleMs: v })),
  ],
  [
    'remote.handshake-timeout (cluster)',
    validate(new ClusterOptionsValidator(), (v) => ({
      handshakeTimeoutMs: v,
      connectTimeoutMs: 1_000,
      incompleteFrameIdleMs: MAX_TIMER_DELAY_MS,
    })),
    BELOW,
  ],
  [
    'remote.connect-timeout (cluster)',
    validate(new ClusterOptionsValidator(), (v) => ({
      connectTimeoutMs: v,
      handshakeTimeoutMs: BELOW,
      incompleteFrameIdleMs: MAX_TIMER_DELAY_MS,
    })),
    BELOW,
  ],
  ['remote.incomplete-frame-idle (cluster)', validate(new ClusterOptionsValidator(), (v) => ({ incompleteFrameIdleMs: v }))],
  ['websocket ping-interval', validate(new WebsocketClientOptionsValidator(), (v) => ({ pingIntervalMs: v }))],
  ['kubernetes lease operation-timeout', validate(new KubernetesLeaseOptionsValidator(), (v) => ({ operationTimeoutMs: v }))],
  [
    'kubernetes discovery request-timeout',
    validate(new KubernetesApiSeedProviderOptionsValidator(), (v) => ({ requestTimeoutMs: v })),
  ],
  [
    'worker-cluster.ready-timeout',
    validate(new WorkerClusterOptionsValidator(), (v) => ({ bootstrap: BOOTSTRAP, readyTimeoutMs: v })),
  ],
  [
    'worker-cluster.restart-max-backoff',
    validate(new WorkerClusterOptionsValidator(), (v) => ({ bootstrap: BOOTSTRAP, restartMaxBackoffMs: v })),
  ],
  [
    'email-bridge imap.poll-interval',
    validate(new EmailBridgeOptionsValidator(), (v) => ({ target: {}, imap: { host: 'imap.example.com', pollIntervalMs: v } })),
  ],
  [
    'email-bridge imap.acknowledgment-timeout',
    validate(new EmailBridgeOptionsValidator(), (v) => ({
      target: {},
      imap: { host: 'imap.example.com', acknowledgmentTimeoutMs: v },
    })),
  ],
  ['kafka consumer.commit-timeout', validate(new KafkaOptionsValidator(), (v) => ({ consumer: { commitTimeoutMs: v } }))],
  ['jetstream acknowledgment-timeout', validate(new JetStreamOptionsValidator(), (v) => ({ acknowledgmentTimeout: v }))],
  [
    'jetstream consumer.ack-wait',
    validate(new JetStreamOptionsValidator(), (v) => ({ consumer: { durable: 'durable', ackWaitMs: v } })),
  ],
  ['delivery.max-backoff', (v) => validateDeliveryOptions('TestSinkOptions', { maxBackoffMs: v })],
  ['lease renewalIntervalMs', validate(new LeaseOptionsValidator(), (v) => ({ renewalIntervalMs: v }))],
  ['lease acquireRetryDelayMs', validate(new LeaseOptionsValidator(), (v) => ({ acquireRetryDelayMs: v }))],
  ['awaitClusterReady timeoutMs', validate(new ClusterReadinessOptionsValidator(), (v) => ({ timeoutMs: v }))],
];

describe('a delay past what a host timer holds is refused (#1764)', () => {
  test.each(ROWS)('%s: the ceiling passes', (_name, check, accepted = MAX_TIMER_DELAY_MS) => {
    expect(() => check(accepted)).not.toThrow();
  });

  test.each(ROWS)('%s: one past the ceiling is an OptionsError naming MAX_TIMER_DELAY_MS', (_name, check) => {
    let caught: unknown = null;
    try {
      check(MAX_TIMER_DELAY_MS + 1);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(OptionsError);
    expect((caught as Error).message).toContain('MAX_TIMER_DELAY_MS');
  });
});

describe('the keys read with no validator are refused where they are read (#1764)', () => {
  const READERS = [
    [ConfigKeys.system.shutdownDrainTimeout, readShutdownDrainTimeoutFromConfig],
    [ConfigKeys.logger.closeTimeout, readLoggerCloseTimeoutFromConfig],
    [ConfigKeys.http.shutdownGracePeriod, readHttpShutdownGracePeriodFromConfig],
  ] as const;

  test.each(READERS)('%s: the ceiling passes, one past it is a ConfigError naming the key', (key, read) => {
    expect(read(Config.parseString(`${key} = ${MAX_TIMER_DELAY_MS}`))).toBe(MAX_TIMER_DELAY_MS);
    let caught: unknown = null;
    try {
      read(Config.parseString(`${key} = 30d`));
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as Error).message).toContain(`"${key}"`);
    expect((caught as Error).message).toContain('MAX_TIMER_DELAY_MS');
  });
});
