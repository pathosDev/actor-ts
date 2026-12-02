/**
 * The runtime half of the consuming broker actors' poison-message policy
 * (#991): the resolved policy, and the counter that numbers a delivery's
 * attempts where the broker does not number them itself.
 *
 * The options half — the `deadLetter` block, its reader and its validator
 * rules — is in `BrokerOptions.ts`; what giving up *does* (the warn line, the
 * `DeadLetter`, the metric) is `BrokerActor.giveUpOnPoisonMessage`, because
 * it needs the actor's system and self.
 */
import { BROKER_DELIVERY_ATTEMPT_COUNTER_CAPACITY } from '../Constants.js';
import {
  DEFAULT_BROKER_DEAD_LETTER_ACTION,
  DEFAULT_BROKER_DEAD_LETTER_MAX_ATTEMPTS,
  type BrokerDeadLetterAction,
  type BrokerDeadLetterOptionsType,
} from './BrokerOptions.js';

/** A `deadLetter` block with its defaults filled in. */
export type BrokerPoisonMessagePolicy = {
  readonly maxAttempts: number;
  readonly action: BrokerDeadLetterAction;
};

/**
 * The policy `options` asks for, or `null` when it has no `deadLetter` block —
 * the unlimited redelivery every consuming broker had before #991.
 */
export function resolveBrokerPoisonMessagePolicy(options: BrokerDeadLetterOptionsType): BrokerPoisonMessagePolicy | null {
  const deadLetter = options.deadLetter;
  if (deadLetter === undefined) return null;
  return {
    maxAttempts: deadLetter.maxAttempts ?? DEFAULT_BROKER_DEAD_LETTER_MAX_ATTEMPTS,
    action: deadLetter.action ?? DEFAULT_BROKER_DEAD_LETTER_ACTION,
  };
}

/**
 * Counts the failed deliveries of each message, for the brokers that do not
 * count them — Kafka always, AMQP on a classic queue.  Keyed by whatever names
 * a message across its redeliveries on that broker: `(topic, partition,
 * offset)` on Kafka, the message id or a content digest on AMQP.
 *
 * Bounded by {@link BROKER_DELIVERY_ATTEMPT_COUNTER_CAPACITY}, oldest entry
 * first: a `Map` iterates in insertion order, and a key is re-inserted on
 * every failure so the entry evicted is the one that failed longest ago.  An
 * eviction loses a count, so the message gets its attempts again — later than
 * it should be given up on, never earlier.
 *
 * Actor-local and in memory: a restart, or a rebalance that hands the
 * partition to another member, starts every count again from one.
 */
export class BrokerDeliveryAttemptCounter {
  private readonly failures = new Map<string, number>();

  constructor(private readonly capacity: number = BROKER_DELIVERY_ATTEMPT_COUNTER_CAPACITY) {}

  /** Entries held — exposed for tests. */
  get size(): number {
    return this.failures.size;
  }

  /** The 1-based number of the delivery about to be made of `key`. */
  attemptOf(key: string): number {
    return (this.failures.get(key) ?? 0) + 1;
  }

  /** Book a failed delivery of `key`.  Returns how many have failed now. */
  recordFailure(key: string): number {
    const failed = (this.failures.get(key) ?? 0) + 1;
    this.failures.delete(key);
    this.failures.set(key, failed);
    while (this.failures.size > this.capacity) {
      const oldest = this.failures.keys().next().value as string;
      this.failures.delete(oldest);
    }
    return failed;
  }

  /** `key` was settled — acknowledged, committed, or given up on. */
  forget(key: string): void {
    this.failures.delete(key);
  }

  /** Forget every count — the consumer they were kept for is gone. */
  clear(): void {
    this.failures.clear();
  }
}
