/**
 * Tuned values shared across the IO subsystem.
 *
 * A constant lives here when it is a tuned value — a cap, bound, timeout,
 * retry limit or buffer size — that is *not* the built-in default of one
 * options type (that belongs in the matching `XOptions.ts`, e.g. the framing
 * defaults in `TcpFraming.ts`, which are part of the framing vocabulary
 * defined beside the extractors) and *not* vocabulary whose meaning is the
 * codec or algorithm sitting beside it.  Being read by only one IO file is
 * not a reason to leave it there: what makes a value belong here is that it
 * is tuned rather than derived, so re-tuning it is a visible edit to a file
 * that holds nothing else.
 *
 * This module imports nothing, so it can never close an import cycle — the
 * same property `XOptions.ts` has by construction.
 */

/**
 * Where a TCP connection's inbound frame buffer starts, and the largest one it
 * keeps once it has nothing left to frame (#610).
 *
 * The buffer accumulates into a slab it grows by doubling, so the initial size
 * only decides how many growths an ordinary connection performs before it
 * settles — a few kilobytes covers any line-oriented or length-prefixed frame
 * a normal peer sends, so in practice that is one allocation for the life of
 * the connection.
 *
 * The retention bound is the other half: a slab is sized by the largest frame
 * it has ever had to hold, so one peer that once filled a 16 MiB
 * `maxFrameBytes` would otherwise pin 16 MiB per connection until it hangs up.
 * Above this size the slab is released the moment the buffer drains, which
 * costs one allocation on the next chunk — worth paying for a frame size that,
 * by definition, is rare.
 *
 * Deliberately *not* shared with the cluster transport's identically-tuned
 * `INITIAL_FRAME_BUFFER_BYTES` / `RETAINED_FRAME_BUFFER_BYTES`
 * (`src/cluster/Constants.ts`): the two subsystems buffer different wire
 * formats for different peers, and a common helper would couple them so that
 * re-tuning one silently re-tunes the other.
 */
export const TCP_INITIAL_INBOUND_BUFFER_BYTES = 8 * 1_024;
export const TCP_RETAINED_INBOUND_BUFFER_BYTES = 64 * 1_024;

/**
 * How long the Redis-Streams consumer loop waits before re-issuing an
 * `XREADGROUP` that failed for a reason a new connection would not fix (#742).
 *
 * This is the *command-level* retry only.  A connection-level rejection now
 * leaves the loop entirely and hands the outage to the base class's
 * `reconnect` backoff and circuit breaker, so the delay no longer has to
 * double as an outage policy the operator cannot configure — which is what it
 * silently was while every failure landed here.
 *
 * Kept short deliberately: what reaches this path is a command Redis itself
 * refused (a bad argument, a `WRONGTYPE`, a busy script) on a connection that
 * is still healthy, and the loop is a consumer whose latency budget is the
 * `blockMs` it would otherwise be sitting in anyway.  The log volume that
 * shape used to produce is bounded by
 * {@link REDIS_STREAMS_WARN_DEDUPLICATION_WINDOW_MS} rather than by stretching
 * this number, so raising it would only add consume latency.
 */
export const REDIS_STREAMS_COMMAND_RETRY_DELAY_MS = 500;

/**
 * How long a JetStream pull `fetch` waits for its batch to fill before the
 * iterator completes on its own (#62).
 *
 * A fetch is a request for *up to* `batch` messages, so this is the latency
 * an empty stream costs the caller, not a deadline anything fails against —
 * an expired fetch that yielded nothing is a normal end condition. Five
 * seconds keeps an idle consumer's request rate low while staying well inside
 * the acknowledgment window a caller is likely to have configured.
 */
export const JETSTREAM_FETCH_DEFAULT_EXPIRES_MS = 5_000;

/**
 * The floor nats.js enforces on a pull `fetch`'s `expires`.
 *
 * Not a preference: the client rejects anything below it *before* the request
 * reaches the server ("'expires' must be at least 1000ms"), so a caller
 * asking for 500 ms would get a thrown fetch rather than a short one. The
 * actor clamps to this instead, because the caller's intent — do not wait
 * long — is served by the floor while an exception is not. It moves only if
 * the driver's own limit moves.
 */
export const JETSTREAM_FETCH_MINIMUM_EXPIRES_MS = 1_000;

/**
 * How long an identical Redis-Streams consumer-loop failure stays suppressed
 * before it is logged again, with the count of what it stood in for (#742).
 *
 * A persistent command-level failure retries every
 * {@link REDIS_STREAMS_COMMAND_RETRY_DELAY_MS}, so without a window a single
 * stuck consumer writes thousands of identical WARN records per hour and N of
 * them multiply it by N.  The window is on *identical* messages only — a
 * failure whose text changed is new information and is logged immediately,
 * because the failure mode this dampens is repetition, not volume.
 *
 * Half a minute is short enough that the record still reads as "ongoing" to an
 * operator watching a log stream, and long enough that the suppressed count
 * carries the rate instead of the log doing it one line at a time.
 */
export const REDIS_STREAMS_WARN_DEDUPLICATION_WINDOW_MS = 30_000;

/**
 * How much of one externally-influenced field is rendered into the advisory an
 * external MQTT `subscribe` writes when it introduces a new broker-level
 * filter (#783) — the topic filter, and a fan-out target's actor path.
 *
 * The filter has to be printed at all: an unexpected `#` is the whole thing
 * the record exists to make visible, and a redacted one leaves an operator
 * with a line saying only that *something* subscribed.  What is bounded is
 * how much of it a **sender** can put in the log — the `topic` on a subscribe
 * command is arbitrary text from whoever holds the actor's ref, and that
 * record is the first success path putting it in a log line on demand, so an
 * unbounded filter would be an unbounded line written as often as the sender
 * likes.  A target's path gets the same bound because a remote ref's path
 * arrives off the wire rather than from this process.
 *
 * 128 shows any realistic filter whole — MQTT permits a 65535-byte topic, but
 * a deployed filter is a handful of short segments — so the cap only fires on
 * something already worth a second look, and the truncation marker says so
 * rather than quietly presenting a prefix as if it were the whole value.
 */
export const MQTT_LOGGED_SUBSCRIBE_FIELD_MAX_CHARACTERS = 128;

/**
 * How long `AmqpActor` waits for amqplib's `drain` after a `publish` that
 * reported a full channel buffer, before it gives up on the channel (#981).
 *
 * The wait also ends on the channel's `close` or `error`, which is the usual
 * way it ends badly — amqplib does not emit `drain` on a dying channel.  The
 * timeout covers the rest: a broker that has stopped reading without closing
 * anything.  Without a bound one such episode parked the outbound buffer
 * forever, and every later publish was evicted from it while the actor still
 * read `connected`.  Thirty seconds is long enough that a broker merely slow
 * under load is not abandoned, and short enough that a wedged one is noticed
 * well inside any outbound buffer's useful life.
 */
export const AMQP_DRAIN_TIMEOUT_MS = 30_000;

/**
 * How many deliveries a consuming broker actor's poison-message policy counts
 * at once when the broker does not count them itself (#991) — Kafka always,
 * AMQP on a classic queue.  The oldest entry is evicted past it.
 *
 * A counter that grew with every distinct failing delivery would be a leak
 * driven by traffic.  Ten thousand is far above any realistic set of messages
 * failing *at the same time* — a prefetch window or a partition's in-flight
 * records — so an eviction means a flood of distinct failures, and the cost
 * of one is a delivery that gets its attempts again from one, never a
 * delivery given up on early.
 */
export const BROKER_DELIVERY_ATTEMPT_COUNTER_CAPACITY = 10_000;
