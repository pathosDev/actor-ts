/**
 * RabbitMQ/AMQP broker runner (B.5 / #23).
 *
 * We bypass the AmqpActor `bindings` setup-at-connect surface for
 * tests — the scenarios pre-declare queues via the AMQP API directly
 * (using amqplib's library object) and then exercise the actor's
 * `publish` / `ack` / `nack` paths against the declared queues.
 * Same shape used by the unit-test fakes.
 */
import { Actor } from '../../../../src/Actor.js';
import { ActorSystem } from '../../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../../src/ActorSystemOptions.js';
import { JsonLogger, LogLevel } from '../../../../src/Logger.js';
import { AmqpActor, type AmqpDelivery, type AmqpQueueBinding } from '../../../../src/io/broker/AmqpActor.js';
import { acknowledgeDelivery } from '../../../../src/io/broker/BrokerAcknowledgment.js';
import { AmqpOptions } from '../../../../src/io/broker/AmqpOptions.js';
import { waitForPort } from '../lib/WaitForPort.js';
import { runScenarios, type BrokerScenario, type BrokerScenarioContext } from '../lib/Scenario.js';
import { scenario as pubsubScenario } from './scenarios/01-publish-consume.js';
import { scenario as ackScenario } from './scenarios/02-ack-nack.js';
import { scenario as fanoutScenario } from './scenarios/03-fanout-exchange.js';
import { scenario as onReplyScenario } from './scenarios/04-on-reply-redelivery.js';

export interface AmqpContext extends BrokerScenarioContext {
  readonly url: string;
  readonly system: ActorSystem;
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`runner: missing env var ${name}`);
  return value;
}

/**
 * Inbox actor — acknowledges each delivery, so the default
 * `acknowledgment: 'on-reply'` acks it (#976).  A no-op under
 * `autoAcknowledge: false`, where the delivery carries no `replyTo`.
 */
export class InboxActor extends Actor<AmqpDelivery> {
  readonly received: AmqpDelivery[] = [];
  override onReceive(m: AmqpDelivery): void {
    this.received.push(m);
    acknowledgeDelivery(m);
  }
}

async function main(): Promise<void> {
  const url = requireEnv('AMQP_URL');
  const parsed = new URL(url);
  await waitForPort(parsed.hostname, Number(parsed.port || '5672'), {
    description: 'RabbitMQ AMQP',
    deadlineMs: 60_000,
  });

  const system = ActorSystem.create(
    'amqp-runner',
    ActorSystemOptions.create().withLogger(new JsonLogger()).withLogLevel(LogLevel.Info),
  );
  process.on('SIGTERM', () => {
    void system.terminate();
  });

  const context: AmqpContext = { env: process.env, url, system };

  try {
    const scenarios: BrokerScenario<AmqpContext>[] = [pubsubScenario, ackScenario, fanoutScenario, onReplyScenario];
    await runScenarios(scenarios, context);
  } finally {
    await system.terminate();
  }
}

export function spawnAmqp(
  context: AmqpContext,
  options: {
    bindings?: ReadonlyArray<AmqpQueueBinding>;
    autoAcknowledge?: boolean;
  } = {},
): ReturnType<ActorSystem['spawnAnonymous']> {
  const builder = AmqpOptions.create()
    .withUrl(context.url)
    .withAutoAcknowledge(options.autoAcknowledge ?? true);
  if (options.bindings) builder.withBindings(options.bindings);
  const actor = new AmqpActor(builder);
  return context.system.spawnAnonymous(() => actor);
}

export function spawnInbox(context: AmqpContext): {
  ref: ReturnType<ActorSystem['spawnAnonymous']>;
  inbox: InboxActor;
} {
  const inbox = new InboxActor();
  const ref = context.system.spawnAnonymous(() => inbox);
  return { ref, inbox };
}

main().catch((e) => {
  console.error('[runner] fatal:', e);
  process.exit(2);
});
