/**
 * Log records carry the node they come from and the trace they belong to (#995).
 *
 * Every pod of a deployment logs the same actor paths, so a record that names
 * no node cannot be told apart from its twin on another pod; and `Tracer.ts`
 * promised that a span's ids reach the log context, which no code did.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Actor } from '../../../src/Actor.js';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { Cluster } from '../../../src/cluster/Cluster.js';
import { ClusterOptions } from '../../../src/cluster/ClusterOptions.js';
import { NodeAddress } from '../../../src/cluster/NodeAddress.js';
import { InMemoryTransport } from '../../../src/cluster/Transport.js';
import { LogContext, type LogContextData } from '../../../src/LogContext.js';
import { LogLevel, type Logger } from '../../../src/Logger.js';
import { RecordingTracer } from '../../../src/tracing/RecordingTracer.js';
import { TracingExtensionId } from '../../../src/tracing/TracingExtension.js';
import { awaitCondition } from '../../util/AwaitCondition.js';
import { ACTOR_TS_VERSION } from '../../../src/util/Constants.js';

type CapturedLine = { readonly message: string; readonly fields: Readonly<Record<string, unknown>> };

/** Keeps each line's static fields merged with the log context in force when it was written. */
class FieldCapturingLogger implements Logger {
  constructor(
    readonly lines: CapturedLine[] = [],
    private readonly fields: LogContextData = {},
  ) {}

  private write(message: string): void {
    this.lines.push({ message, fields: { ...this.fields, ...LogContext.get() } });
  }

  readonly level = LogLevel.Debug;
  debug(message: string): void {
    this.write(message);
  }
  info(message: string): void {
    this.write(message);
  }
  warn(message: string): void {
    this.write(message);
  }
  error(message: string): void {
    this.write(message);
  }
  withSource(_source: string): Logger {
    return new FieldCapturingLogger(this.lines, this.fields);
  }
  withFields(fields: LogContextData): Logger {
    return new FieldCapturingLogger(this.lines, { ...this.fields, ...fields });
  }
}

class Speaker extends Actor<string> {
  override onReceive(message: string): void {
    this.log.info(`said ${message}`);
  }
}

const systems: ActorSystem[] = [];
const clusters: Cluster[] = [];
afterEach(async () => {
  for (const cluster of clusters.splice(0)) await cluster.leave();
  for (const system of systems.splice(0)) await system.terminate();
});

function newSystem(name: string, logger: FieldCapturingLogger): ActorSystem {
  const system = ActorSystem.create(name, ActorSystemOptions.create().withLogger(logger));
  systems.push(system);
  return system;
}

const lineSaying = (logger: FieldCapturingLogger, message: string): CapturedLine | undefined =>
  logger.lines.find((line) => line.message === message);

describe('log identity (#995)', () => {
  test('a clustered node stamps its address on every actor line', async () => {
    const logger = new FieldCapturingLogger();
    const system = newSystem('log-identity-node', logger);
    const port = 57_420;
    const clusterOptions = ClusterOptions.create()
      .withHost('h')
      .withPort(port)
      .withTransport(new InMemoryTransport(new NodeAddress('log-identity-node', 'h', port)));
    clusters.push(await Cluster.join(system, clusterOptions));

    system.spawn(Speaker, 'speaker').tell('hello');
    await awaitCondition(() => lineSaying(logger, 'said hello') !== undefined, { label: 'the actor logged' });
    expect(lineSaying(logger, 'said hello')!.fields.node).toBe(`log-identity-node@h:${port}`);
  });

  test('a system without a cluster carries no node field', async () => {
    const logger = new FieldCapturingLogger();
    const system = newSystem('log-identity-local', logger);
    system.spawn(Speaker, 'speaker').tell('hello');
    await awaitCondition(() => lineSaying(logger, 'said hello') !== undefined, { label: 'the actor logged' });
    expect(lineSaying(logger, 'said hello')!.fields.node).toBeUndefined();
  });

  test('a line logged inside a traced handler carries the span ids', async () => {
    const logger = new FieldCapturingLogger();
    const system = newSystem('log-identity-trace', logger);
    const tracer = new RecordingTracer();
    system.extension(TracingExtensionId).enable(tracer);
    const speaker = system.spawn(Speaker, 'speaker');

    const client = tracer.startSpan('client');
    tracer.withActiveSpan(client, () => speaker.tell('traced'));
    await awaitCondition(() => tracer.recorded().some((span) => span.name === 'actor.receive'), {
      label: 'the receive span was recorded',
    });
    client.end();

    const receive = tracer.recorded().find((span) => span.name === 'actor.receive')!;
    const line = lineSaying(logger, 'said traced')!;
    expect(line.fields.traceId).toBe(receive.context.traceId);
    expect(line.fields.spanId).toBe(receive.context.spanId);
  });

  test('an untraced handler adds no trace fields', async () => {
    const logger = new FieldCapturingLogger();
    const system = newSystem('log-identity-untraced', logger);
    system.spawn(Speaker, 'speaker').tell('plain');
    await awaitCondition(() => lineSaying(logger, 'said plain') !== undefined, { label: 'the actor logged' });
    expect(lineSaying(logger, 'said plain')!.fields.traceId).toBeUndefined();
  });
});

describe('the startup record (#996)', () => {
  test('a starting system says once, at info, what it runs with and which files it read', () => {
    const logger = new FieldCapturingLogger();
    newSystem('startup-record', logger);
    const records = logger.lines.filter((line) =>
      line.message.startsWith(`actor-ts ${ACTOR_TS_VERSION} system 'startup-record' starting`),
    );
    expect(records).toHaveLength(1);
    const message = records[0]!.message;
    expect(message).toContain('dispatcher=');
    expect(message).toContain('logLevel=');
    expect(message).toContain('profile=(none)');
    // No file in the test's working directory: the record says so.
    expect(message).toMatch(/application\.conf=.*application\.conf \(not found\)/);
  });
});
