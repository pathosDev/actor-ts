import { describe, expect, test } from 'bun:test';
import {
  BrokerDeliveryAttemptCounter,
  resolveBrokerPoisonMessagePolicy,
} from '../../../../src/io/broker/BrokerPoisonMessages.js';

describe('resolveBrokerPoisonMessagePolicy (#991)', () => {
  test('no block is no policy — unlimited redelivery', () => {
    expect(resolveBrokerPoisonMessagePolicy({})).toBeNull();
  });

  test('an empty block takes both defaults', () => {
    expect(resolveBrokerPoisonMessagePolicy({ deadLetter: {} })).toEqual({ maxAttempts: 5, action: 'dead-letter' });
  });

  test('a set leaf wins over its default', () => {
    expect(resolveBrokerPoisonMessagePolicy({ deadLetter: { maxAttempts: 2, action: 'drop' } })).toEqual({
      maxAttempts: 2,
      action: 'drop',
    });
  });
});

describe('BrokerDeliveryAttemptCounter (#991)', () => {
  test('numbers a delivery from 1, one more per booked failure, and from 1 again once forgotten', () => {
    const counter = new BrokerDeliveryAttemptCounter();
    expect(counter.attemptOf('a')).toBe(1);
    expect(counter.recordFailure('a')).toBe(1);
    expect(counter.recordFailure('a')).toBe(2);
    expect(counter.attemptOf('a')).toBe(3);
    expect(counter.attemptOf('b')).toBe(1);
    counter.forget('a');
    expect(counter.attemptOf('a')).toBe(1);
    expect(counter.size).toBe(0);
  });

  test('past its capacity it evicts the entry that failed longest ago', () => {
    const counter = new BrokerDeliveryAttemptCounter(2);
    counter.recordFailure('a');
    counter.recordFailure('b');
    // A fresh failure of `a` makes `b` the oldest.
    counter.recordFailure('a');
    counter.recordFailure('c');
    expect(counter.size).toBe(2);
    expect(counter.attemptOf('b')).toBe(1);
    expect(counter.attemptOf('a')).toBe(3);
    expect(counter.attemptOf('c')).toBe(2);
  });
});
