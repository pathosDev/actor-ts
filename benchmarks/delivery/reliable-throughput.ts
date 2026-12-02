/**
 * Reliable-delivery throughput — what at-least-once costs over a plain tell
 * (#528).
 *
 * One op is one message the consumer's handler ran and the producer saw
 * confirmed: a batch is sent through `ReliableDelivery.producer`, and the
 * iteration ends when every confirmation callback has fired.  So each row is
 * completion-verified — a message the window stalled or the consumer dropped
 * would hang the iteration, not shorten it.
 *
 * The `plain tell` row sends the same batch straight to an actor that counts
 * it, and asks for the count at the end.  The ratio between the two is the
 * protocol's price: the sequence numbers, the flow-control window, the
 * acknowledgment per message and the confirmation callback.
 *
 * Two window sizes, because the window is the knob that decides how much of
 * that price is latency: with a small window the producer waits for
 * acknowledgments before it may send more.
 *
 *   bun run benchmarks/delivery/reliable-throughput.ts
 */
import { Actor, ActorSystem, ActorSystemOptions, LogLevel, NoopLogger, type ActorRef } from '../../src/index.js';
import { ProducerControllerOptions, ReliableDelivery } from '../../src/delivery/index.js';
import type { Delivery } from '../../src/delivery/index.js';
import { runGroup } from '../lib/harness.js';

type CountMessage = { readonly kind: 'count' } | { readonly kind: 'get' };

class Counter extends Actor<CountMessage> {
  private received = 0;
  override onReceive(message: CountMessage): void {
    if (message.kind === 'count') this.received++;
    else this.sender.forEach((sender) => sender.tell(this.received));
  }
}

const BATCH = 1_000;

async function plainTell(system: ActorSystem): Promise<void> {
  const ref = system.spawnAnonymous(Counter);
  for (let index = 0; index < BATCH; index++) ref.tell({ kind: 'count' });
  const received = await ref.ask<number>({ kind: 'get' }, 30_000);
  if (received !== BATCH) throw new Error(`plain tell: ${received} of ${BATCH} arrived`);
  ref.stop();
}

async function reliable(system: ActorSystem, windowSize: number): Promise<void> {
  let handled = 0;
  const consumer = ReliableDelivery.consumer<number>(system, {
    handler: () => {
      handled++;
    },
  });
  const producerOptions = ProducerControllerOptions.create<number>()
    .withConsumer(consumer.ref as ActorRef<Delivery<number>>)
    .withWindowSize(windowSize);
  const producer = ReliableDelivery.producer<number>(system, producerOptions);
  await new Promise<void>((resolve, reject) => {
    let confirmed = 0;
    for (let index = 0; index < BATCH; index++) {
      producer.tell(index, (error) => {
        if (error) {
          reject(error);
          return;
        }
        if (++confirmed === BATCH) resolve();
      });
    }
  });
  if (handled !== BATCH) throw new Error(`reliable delivery: handler ran ${handled} of ${BATCH} times`);
  producer.stop();
  consumer.stop();
}

async function main(): Promise<void> {
  const systemOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  const system = ActorSystem.create('bench-delivery', systemOptions);

  await runGroup(`delivery · reliable-throughput (batch=${BATCH.toLocaleString('en-US')})`, [
    { name: 'plain tell (baseline)', unit: 'msg', iterations: 100, opsPerIteration: BATCH, run: () => plainTell(system) },
    { name: 'reliable · window=16', unit: 'msg', iterations: 30, opsPerIteration: BATCH, run: () => reliable(system, 16) },
    { name: 'reliable · window=256', unit: 'msg', iterations: 30, opsPerIteration: BATCH, run: () => reliable(system, 256) },
  ]);

  await system.terminate();
}

void main();
