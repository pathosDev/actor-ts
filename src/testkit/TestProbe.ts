import type { Scheduler } from '../Scheduler.js';
import { ActorPath } from '../ActorPath.js';
import { ActorRef } from '../ActorRef.js';
import type { ActorSystem } from '../ActorSystem.js';
import { describeTimeFactor, scaledMs } from './TimeFactor.js';
import { TestProbeOptionsValidator } from './TestProbeOptions.js';
import type { TestProbeOptions, TestProbeOptionsType } from './TestProbeOptions.js';

type Pending = {
  readonly message: unknown;
  readonly sender: ActorRef | null;
};

let probeCounter = 0;

/** What a waiting call was waiting for — the context of its timeout (#1011). */
type TimeoutContext = {
  /** The public method that waited, so the error reads as that method's. */
  readonly operation: string;
  readonly waitingFor: string;
  /** The window to report where it is not this wait's own (`fishForMessage` waits in pieces). */
  readonly windowMs?: number;
};

/**
 * A lightweight ActorRef that captures every `tell` for inspection by tests.
 * Unlike an ordinary actor it is synchronous and not driven by the dispatcher —
 * messages sit in an internal queue until a test asserts on them.
 *
 * **Deliberately not generic**, and the decision is recorded here because 28
 * call sites had drifted into writing `kit.createTestProbe<string>()` — a
 * form that never compiled, and that only surfaced once `typecheck:dev`
 * became a gate (#540).  Three reasons it stays this way:
 *
 *  - `ActorRef<unknown>` is the point.  A probe's job is to stand in for a
 *    recipient whose message type is *not* the probe's — the cluster and
 *    singleton suites hand the same probe to actors with unrelated protocols.
 *    A `TestProbe<string>` would have to be widened back at every such site.
 *  - The methods that return a message are already generic one at a time
 *    (`expectMessage<T>`, `expectMessageType<T>`, `fishForMessage<T>`), so a
 *    class parameter would either shadow them or force all three to narrow —
 *    a breaking change to callers that pass their own `<T>`.
 *  - Every documentation sample uses the bare form.
 */
export class TestProbe extends ActorRef<unknown> {
  readonly path: ActorPath;

  private readonly queue: Pending[] = [];
  /** Parked resolvers when a caller is waiting for the next message. */
  private readonly waiters: Array<{
    resolve(env: Pending): void;
    reject(err: Error): void;
    timer: ReturnType<typeof setTimeout> | null;
  }> = [];

  private readonly defaultTimeoutMs: number;
  private _lastSender: ActorRef | null = null;

  constructor(
    private readonly system: ActorSystem,
    options: TestProbeOptions = {},
  ) {
    super();
    const resolvedOptions = options as Partial<TestProbeOptionsType>;
    new TestProbeOptionsValidator().validate(resolvedOptions);
    const name = resolvedOptions.name ?? `test-probe-${++probeCounter}`;
    this.path = new ActorPath('', null, system.name).child(name);
    // Scaled once, here, so every `receiveOne`/`expectMessage` that omits a
    // timeout inherits the machine's factor without each call site knowing.
    this.defaultTimeoutMs = scaledMs(resolvedOptions.defaultTimeoutMs ?? 3_000);
  }

  tell(message: unknown, sender: ActorRef | null = null): void {
    const env: Pending = { message, sender };
    // Hand off to a parked waiter if one is present — otherwise buffer.
    const waiter = this.waiters.shift();
    if (waiter) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(env);
    } else {
      this.queue.push(env);
    }
  }

  /**
   * @internal `actor-ts.actor.ask-timeout` from the system under test (#863).
   *
   * Distinct from `defaultTimeoutMs` above, which bounds how long an
   * `expect*` waits for a message to *arrive*.  This one is the deadline an
   * `ask` **on** the probe arms — so a suite that shortens the key to keep its
   * run fast gets the shorter deadline here too, rather than one path honouring
   * the configuration and the other not.
   */
  override _defaultAskTimeoutMs(): number {
    return this.system._defaultAskTimeoutMs;
  }

  override _virtualScheduler(): Scheduler | null {
    return this.system._virtualScheduler;
  }

  /** Number of messages currently buffered. */
  get messageCount(): number {
    return this.queue.length;
  }

  /** True when there is at least one buffered message waiting to be consumed. */
  hasMessage(): boolean {
    return this.queue.length > 0;
  }

  /** The sender of the LAST message consumed via expect* / receive*. */
  get sender(): ActorRef | null {
    return this._lastSender;
  }

  /** Convenience: reply to the last sender (throws if there is none). */
  reply(message: unknown): void {
    if (!this._lastSender) throw new Error('TestProbe.reply(): no sender recorded');
    this._lastSender.tell(message as never, this);
  }

  /** Clear all buffered messages — handy between test phases. */
  clearInbox(): void {
    this.queue.length = 0;
  }

  /* ----------------------------- Expectations ---------------------------- */

  /** Wait for the next message and return it.  Throws on timeout. */
  async receiveOne(timeoutMs?: number): Promise<unknown> {
    return (await this._next(timeoutMs, { operation: 'receiveOne', waitingFor: 'a message' })).message;
  }

  /** Receive the next `n` messages.  A timeout names which of the `n` it was waiting for. */
  async receiveN(count: number, timeoutMs?: number): Promise<unknown[]> {
    const out: unknown[] = [];
    for (let i = 0; i < count; i++) {
      const waiting: TimeoutContext = { operation: 'receiveN', waitingFor: `message ${i + 1} of ${count}` };
      out.push((await this._next(timeoutMs, waiting)).message);
    }
    return out;
  }

  /** Assert the next message deep-equals `expected`. */
  async expectMessage<T>(expected: T, timeoutMs?: number): Promise<T> {
    const waiting: TimeoutContext = { operation: 'expectMessage', waitingFor: stringify(expected) };
    const got = (await this._next(timeoutMs, waiting)).message;
    if (!deepEqual(got, expected)) {
      throw new Error(`expectMessage: expected ${stringify(expected)} but got ${stringify(got)}`);
    }
    return got as T;
  }

  /** Assert the next message is an instance of `Class`. */
  async expectMessageType<T>(Class: new (...args: any[]) => T, timeoutMs?: number): Promise<T> {
    const waiting: TimeoutContext = { operation: 'expectMessageType', waitingFor: `an instance of ${Class.name}` };
    const got = (await this._next(timeoutMs, waiting)).message;
    if (!(got instanceof Class)) {
      throw new Error(`expectMessageType: expected instance of ${Class.name} but got ${stringify(got)}`);
    }
    return got;
  }

  /** Assert NO message arrives within the timeout. */
  async expectNoMessage(timeoutMs: number = scaledMs(300)): Promise<void> {
    if (this.queue.length > 0) {
      throw new Error(`expectNoMessage: queue contains ${stringify(this.queue[0]!.message)}`);
    }
    // Wait silently — if something arrives, the next `receiveOne` call would
    // pick it up. We implement by parking a waiter that we cancel after the
    // window elapses.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        // Remove our entry from waiters before resolving.
        const index = this.waiters.indexOf(entry);
        if (index >= 0) this.waiters.splice(index, 1);
        resolve();
      }, timeoutMs);
      const entry = {
        resolve: (env: Pending) => {
          clearTimeout(timer);
          reject(new Error(`expectNoMessage: received ${stringify(env.message)}`));
        },
        reject: (err: Error) => {
          clearTimeout(timer);
          reject(err);
        },
        timer: null as unknown as ReturnType<typeof setTimeout>,
      };
      this.waiters.push(entry);
    });
  }

  /** Receive messages until `pred` returns true.  Other messages are discarded. */
  async fishForMessage<T>(predicate: (m: unknown) => boolean, timeoutMs: number = this.defaultTimeoutMs): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    // Counted, so a timeout says whether nothing arrived or nothing matched —
    // the two failures look alike and have opposite causes.
    let discarded = 0;
    while (true) {
      const remaining = Math.max(0, deadline - Date.now());
      const waiting: TimeoutContext = {
        operation: 'fishForMessage',
        waitingFor: `a message matching the predicate (${discarded} received and discarded so far)`,
        windowMs: timeoutMs,
      };
      const message = (await this._next(remaining || 1, waiting)).message;
      if (predicate(message)) return message as T;
      discarded++;
    }
  }

  /* ------------------------------ Internal ------------------------------- */

  /**
   * The next message, buffered or arriving.  `waiting` is what the caller was
   * waiting for, so a timeout says it (#1011): a timed-out `expectMessage`
   * reported only `TestProbe timeout after 3000ms` — not the value it
   * expected, not which of several probes it was, and not what that probe had
   * seen — although the wrong-message path of the same call named both sides.
   */
  private _next(timeoutMs: number | undefined, waiting: TimeoutContext): Promise<Pending> {
    const timeout = timeoutMs ?? this.defaultTimeoutMs;
    // Use already-buffered message if any.
    const buffered = this.queue.shift();
    if (buffered) {
      this._lastSender = buffered.sender;
      return Promise.resolve(buffered);
    }

    return new Promise<Pending>((resolve, reject) => {
      const entry = {
        resolve: (env: Pending) => {
          this._lastSender = env.sender;
          resolve(env);
        },
        reject,
        timer: null as ReturnType<typeof setTimeout> | null,
      };
      if (timeout > 0 && Number.isFinite(timeout)) {
        entry.timer = setTimeout(() => {
          const index = this.waiters.indexOf(entry);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new Error(this.describeTimeout(waiting, waiting.windowMs ?? timeout)));
        }, timeout);
      }
      this.waiters.push(entry);
    });
  }

  /**
   * `expectMessage: TestProbe(test-probe-3) timeout after 3000ms waiting for
   * {"kind":"pong"}; last sender <none>` — the operation first, so it reads
   * as the same family as that operation's wrong-message error.
   */
  private describeTimeout(waiting: TimeoutContext, timeoutMs: number): string {
    const lastSender = this._lastSender === null ? '<none>' : this._lastSender.path.toString();
    return (
      `${waiting.operation}: TestProbe(${this.path.name}) timeout after ${timeoutMs}ms`
      + `${describeTimeFactor()} waiting for ${waiting.waitingFor}; last sender ${lastSender}`
    );
  }

  /** @internal — used by TestKit for diagnostics. */
  _snapshot(): ReadonlyArray<Pending> {
    return this.queue.slice();
  }
}

/* ------------------------------- Utilities ------------------------------- */

function stringify(v: unknown): string {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const ar = a as unknown[],
      br = b as unknown[];
    if (ar.length !== br.length) return false;
    for (let i = 0; i < ar.length; i++) if (!deepEqual(ar[i], br[i])) return false;
    return true;
  }
  const ao = a as Record<string, unknown>,
    bo = b as Record<string, unknown>;
  const keysA = Object.keys(ao),
    keysB = Object.keys(bo);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) if (!deepEqual(ao[key], bo[key])) return false;
  return true;
}
