/**
 * ManualScheduler: drive timers deterministically from a test — no sleeps.
 *
 *   bun run examples/testkit/manual-scheduler.ts
 */
import { Actor } from '../../src/index.js';
import { TestKit } from '../../src/testkit/index.js';
import type { TestProbe } from '../../src/testkit/index.js';

class Heartbeat extends Actor<'tick'> {
  constructor(private readonly probe: TestProbe) {
    super();
  }
  override preStart(): void {
    this.context.timers.startTimerWithFixedDelay('hb', 'tick', 100, 50);
  }
  override onReceive(_: 'tick'): void {
    this.probe.tell('beat');
  }
}

async function main(): Promise<void> {
  const { kit, scheduler } = TestKit.withManualScheduler('ms-demo');
  const probe = kit.createTestProbe();
  kit.system.spawn(() => new Heartbeat(probe), 'hb');

  // preStart runs on its own dispatcher tick — give it a real micro-sleep.
  await Bun.sleep(5);

  console.log('pending tasks before advance:', scheduler.pendingCount);
  scheduler.advance(50); // initial delay elapsed → first tick
  console.log('after first tick received:', await probe.receiveOne(50));

  scheduler.advance(100); // one interval → second tick
  console.log('after second tick received:', await probe.receiveOne(50));

  // Fixed delay: the next tick is armed once the actor has handled this one,
  // so two intervals in a single step still give one tick — the next interval
  // starts when the actor finished, not when the clock was moved.
  scheduler.advance(200);
  console.log('after 200 ms advance  :', await probe.receiveOne(50));

  scheduler.advance(100); // the interval counted from that tick → the next one
  console.log('after one more interval:', await probe.receiveOne(50));

  await kit.shutdown();
}

void main();
