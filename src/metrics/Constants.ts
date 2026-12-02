/**
 * Tuned values and fixed exposition vocabulary used by the metrics
 * subsystem.
 *
 * Anything a caller can set belongs in an `XOptions.ts` instead — see
 * `MetricsRegistryOptions.ts` for the registry's cardinality cap.
 *
 * This module imports nothing, so it can never close an import cycle.
 */

/**
 * How often {@link MailboxDepthSampler} walks the actor tree.
 *
 * Sampling rather than eventing: a mailbox's depth changes on every enqueue
 * and dequeue, which is the hottest path in the framework, so an event per
 * change would cost more than the actors being measured.  A depth *at an
 * instant* is also exactly what "which actors are falling behind?" asks.
 *
 * Two seconds is well under a typical 15 s Prometheus scrape, so a scrape
 * never reads a value older than it is, and far above the cost of one tree
 * walk.
 */
export const DEFAULT_MAILBOX_DEPTH_SAMPLE_INTERVAL_MS = 2_000;

/**
 * Queue depth below which no `actor_mailbox_size` series is minted.
 *
 * Not a display filter — a cardinality bound.  The registry mints a child
 * per label tuple, and `path` under sharding is `entity-<id>` where the id
 * comes from whoever addressed the shard region (#745).  A gauge over
 * *every* actor would therefore let a remote party mint a series per entity
 * id for free.
 *
 * `MetricsRegistry.remove` now takes a drained or terminated actor's series
 * back out again, so the floor bounds how many can be live at once rather
 * than how many can ever have existed — but it is still the floor that does
 * the bounding.  Eviction only reclaims what has stopped; without the floor
 * a remote party could hold an arbitrary number of entity ids above it
 * simultaneously, at one queued message each.
 *
 * **This floor is why the gauge keeps its `path` when #658 took it off
 * `actor_mailbox_dropped_total`.**  The rule the removal established is that
 * a stock label's values must be bounded by what the deployment declares,
 * never by traffic or by a remote party — and the two families sit on
 * opposite sides of it.  A bounded mailbox sheds as its *designed* steady
 * state, so a path-labelled drop counter minted a permanent series per actor
 * in a healthy system.  This gauge mints one only for an actor that has let
 * 10 000 messages pile up, so its width counts concurrent incidents, not
 * entities, and on a healthy system it is empty.
 *
 * The label is also constitutive here rather than descriptive: `sample()`
 * walks the tree calling `.set()` once per cell, so collapsing the tuple
 * would leave every actor of a class overwriting its siblings within a
 * single pass and export whichever one the walk reached last.  Dropping
 * `path` would not make this gauge coarser, it would make it wrong — a
 * per-class depth signal has to be a different metric, not this one with a
 * label removed.
 *
 * Set at the high-water mark, so minting a series costs a sustained backlog
 * of that many messages on one actor — the price #745 weighed and rated LOW.
 * `DEFAULT_MAX_SERIES_PER_FAMILY` is the backstop behind it.
 *
 * Kept numerically in step with `internal/Constants.ts`'s
 * `MAILBOX_HIGH_WATER_MARK` rather than importing it: `src/metrics` and
 * `src/internal` are separate top-level subsystems, and a shared constant
 * would have to move to `src/util` and couple them for no gain.  They answer
 * different questions that happen to have the same answer — "when is this
 * worth telling a human" and "when is this worth a metric series".
 */
export const MAILBOX_DEPTH_REPORTING_FLOOR = 10_000;

/**
 * Bucket boundaries for `actor_mailbox_wait_seconds`, in seconds.
 *
 * **Explicitly not `DEFAULT_HISTOGRAM_BUCKETS`.**  Those are the Prometheus
 * client-library defaults and start at 5 ms, which is a reasonable floor for
 * a request latency and a useless one here: a healthy actor dequeues its
 * mail in well under a millisecond, so the default ladder answers every
 * question with "all of it is in the first bucket" and the metric cannot
 * distinguish a system that is keeping up from one that is 5 ms behind.
 * #998 is open about that floor on the handler histogram; reusing the same
 * array here would reproduce it verbatim in a new family.
 *
 * A 1-2-5 ladder from 1 ms to 10 s.  Every boundary is an exact whole number
 * of milliseconds because the observation is `Date.now()` arithmetic and
 * cannot be finer — a 0.5 ms boundary would sort observations by nothing but
 * which side of a rounding step the clock happened to land on.  1 ms is
 * therefore the honest floor rather than a chosen one: everything below it
 * is reported as a zero-millisecond wait and lands in the first bucket,
 * which reads as "dequeued within a millisecond" and is exactly true.
 *
 * The top boundary is 10 s, matching the handler histogram, so the two can
 * be read on one axis; anything slower is a backlog nobody needs a bucket
 * edge to recognise.
 */
export const MAILBOX_WAIT_BUCKETS_SECONDS: ReadonlyArray<number> = Object.freeze([
  0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10,
]);

/**
 * Bucket boundaries for `actor_mailbox_depth`, in queued messages.
 *
 * **The histogram and the gauge answer different questions and meet at one
 * number.**  `actor_mailbox_size` reports *which* actor is behind, and pays
 * for that attribution with a `path` label it can only afford above
 * {@link MAILBOX_DEPTH_REPORTING_FLOOR} — below the floor it mints nothing at
 * all, which is the whole 1-9 999 range.  This family covers exactly that
 * range: label-free, so it costs one series per bucket no matter how many
 * actors or entities exist, and observed per delivery, so a spike between two
 * of the gauge's 2 s ticks still lands somewhere.  The price is that it cannot
 * say *whose* mailbox was deep.
 *
 * The top boundary is therefore the gauge's floor rather than a round number,
 * and it is written as that constant so the two cannot drift: everything in
 * the `+Inf` overflow bucket is, by construction, an actor the gauge is
 * already reporting by path.  Read the histogram to find out that a backlog
 * exists and how deep the tail of it goes; read the gauge to find out who.
 *
 * A 1-2-5 ladder from a single message, because the distribution this is meant
 * to reveal is extremely skewed: a healthy system puts nearly every
 * observation in the first bucket, and the question is entirely about the last
 * few. `1` is the honest floor — the observation counts the message being
 * delivered, so a quiet actor reads exactly 1 and never 0, and a `0` boundary
 * would be a bucket nothing can ever fall into.
 */
export const MAILBOX_DEPTH_BUCKETS_MESSAGES: ReadonlyArray<number> = Object.freeze([
  1,
  2,
  5,
  10,
  20,
  50,
  100,
  200,
  500,
  1_000,
  2_000,
  5_000,
  MAILBOX_DEPTH_REPORTING_FLOOR,
]);

/**
 * Bucket boundaries for `actor_dispatcher_queue_delay_seconds`, in seconds.
 *
 * **This ladder is what a portable saturation signal costs.**  The metric
 * #196 asked for was `dispatcher_saturation_ratio`, a 0-1 busy fraction, and
 * the only primitive that could have produced one is
 * `performance.eventLoopUtilization`: measured on this project's three
 * supported runtimes it is *real* on Node, a *hard-zero stub* on Deno, and on
 * Bun *absent* until something imports `node:perf_hooks`, after which it is the
 * same hard-zero stub.  A ratio that reads 0 everywhere but Node is worse than
 * no ratio, because an alert built on it never fires and nobody finds out.  Scheduling delay needs no runtime primitive — two reads of a
 * clock every runtime has — so it is the same measurement everywhere.
 *
 * A 1-5 ladder from 10 µs to 10 s, six decades in thirteen boundaries.  The
 * floor is set from measurement rather than taste: `performance.now()` resolves
 * to 100 ns on Bun 1.3, Node 26 and Deno 2.6 alike, and an unloaded hand-off
 * takes ~1 µs through `queueMicrotask` and ~3 µs through `setImmediate`.  So
 * 10 µs is a hundred resolution steps above the noise and still below every
 * healthy hop — which makes the first bucket mean "handed off immediately" and
 * the *second* one already mean "something was queued ahead of it".  Starting
 * at 1 ms, as `MAILBOX_WAIT_BUCKETS_SECONDS` does, would have collapsed the
 * entire healthy range plus two decades of early degradation into bucket one:
 * the #998 defect, in a family whose whole purpose is to notice degradation
 * early.
 *
 * Half-decade steps rather than the siblings' 1-2-5, because six decades at
 * 1-2-5 is nineteen boundaries and this family carries a `dispatcher` label —
 * bucket count multiplies by the number of dispatchers here, where the two
 * label-free mailbox families pay it once.  The top boundary is 10 s, matching
 * both siblings, so a turn's whole life — queued for a dispatcher, queued in a
 * mailbox, inside the handler — reads on one axis.
 */
export const DISPATCHER_QUEUE_DELAY_BUCKETS_SECONDS: ReadonlyArray<number> = Object.freeze([
  0.00001, 0.00005, 0.0001, 0.0005, 0.001, 0.005, 0.01, 0.05, 0.1, 0.5, 1, 5, 10,
]);

/**
 * Buckets of `actor_message_handler_seconds` — the same 10 µs to 10 s ladder
 * as {@link DISPATCHER_QUEUE_DELAY_BUCKETS_SECONDS} (#998).
 *
 * The histogram used the library default, which starts at 5 ms.  Handlers run
 * in microseconds — 1.34 µs on average over 10 000 trivial ones, measured — so
 * every observation sat in the first bucket and `histogram_quantile` returned
 * a constant interpolated inside it, about 5 ms at p99, whatever the handlers
 * did, until they were three orders of magnitude slower.  The ladder's
 * reasoning carries over: its floor is a hundred clock-resolution steps above
 * noise and below a healthy turn, and its top matches the two queue families,
 * so a turn's whole life reads on one axis.  Half-decade steps, because the
 * family carries a `class` label (#999) and its bucket count multiplies by the
 * number of actor classes.
 */
export const ACTOR_MESSAGE_HANDLER_BUCKETS_SECONDS: ReadonlyArray<number> = DISPATCHER_QUEUE_DELAY_BUCKETS_SECONDS;

/* ----------------------- Exposition-name grammar ---------------------- */

/**
 * Characters a metric family name may consist of, straight out of the
 * Prometheus exposition grammar (#784).
 *
 * **The pattern is a security boundary, not a style rule.**  The 0.0.4 text
 * format is line-oriented and unquoted in the name position — `# HELP <name>`,
 * `# TYPE <name>` and `<name>{…} <value>` — so a name is the one field the
 * exporter has no way to escape.  A `"`, `{`, `}` or a newline in it does not
 * render as a malformed name, it *ends the current series and starts another*,
 * and the forged series is indistinguishable from a real one to whatever
 * scrapes it.  Rejecting the character class at registration is what keeps the
 * exporter's raw interpolation safe, and is what every mainstream Prometheus
 * client library does at the same point.
 *
 * The `:` is legal here and deliberately kept even though it is reserved for
 * recording rules by convention: it is part of the grammar, exposing a name
 * that contains one is legal, and a validator narrower than the format would
 * reject an exposition Prometheus itself accepts.
 *
 * No `g` flag: a global regex carries `lastIndex` across `test()` calls, so a
 * shared one would answer differently on alternate calls.
 */
export const PROMETHEUS_METRIC_NAME_PATTERN = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;

/**
 * Characters a label key may consist of — the same grammar as
 * {@link PROMETHEUS_METRIC_NAME_PATTERN} **minus the colon**, which
 * Prometheus does not allow in a label name (#784).
 *
 * Same reasoning: `renderLabels` emits `<key>="<value>"`, and only the value
 * side of that is quoted and escaped.  A key carrying a `"` closes the string
 * early and everything after it is read as exposition rather than as data.
 *
 * Note that this constrains the label **key** only.  Values stay unrestricted
 * — they are the field that legitimately carries data, and the exporter
 * escapes them, after {@link STRIPPED_CONTROL_CHARACTERS_PATTERN} has taken
 * out the bytes it has no escape for.
 */
export const PROMETHEUS_LABEL_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/**
 * Characters removed from a label value and from a `# HELP` string: the C0
 * controls, minus the two the exposition has an answer for (#1414).
 *
 * **TAB and LF are the exceptions, for opposite reasons.**  LF is one of the
 * three entries in the 0.0.4 escape table, so it is escaped rather than
 * dropped.  TAB is ordinary data to both Go readers — a quoted value is lexed
 * as `[^\\"]` and a HELP string as `C [^\n]` — so it needs nothing done to
 * it.  Everything else in the range has neither an escape to render it with
 * nor a reader that wants it raw.
 *
 * **It lives here because two layers read it, and they must not diverge.**
 * `PrometheusExporter` applies it when it writes a value, and
 * `Metrics.stripExpositionControlCharacters` applies it when a series is
 * minted, so that two label maps stripping to the same bytes are one series
 * rather than two rows a scrape rejects as a duplicate.  Spelled out twice —
 * which is how it stood while the mint side had no strip at all — the two
 * answers drift, and a strip on the rendering side only is what #1414's first
 * half shipped: a body carrying the same series twice.  One declaration makes
 * "the same strip the exporter applies" a fact the compiler checks rather
 * than a claim a comment makes.
 *
 * The `g` flag is load-bearing: without it only the first control of a run
 * would go.  It is also why this pattern may be read with **`String.replace`
 * and `String.search` only**.  Both are specified to leave `lastIndex` where
 * they found it — `replace` sets it to 0 before it starts, and
 * `RegExp.prototype[Symbol.search]` saves it, zeroes it and restores it — so
 * neither can answer differently on alternate calls.  `.test` advances
 * `lastIndex` past the match and the next call resumes from there, so a shared
 * global pattern read with `.test` reports a control character in every
 * *other* value: measured, three `.test` calls on the same string answer
 * `true, false, true`.
 *
 * **The rule is blanket, and deliberately wider than the hazard.**  A `.test`
 * whose `true` is always followed by a `replace` happens to be safe, because
 * the `replace` zeroes `lastIndex` on the way in and a `.test` that fails
 * zeroes it itself — so that one shape works and the next reader to add a
 * second `.test`, a log line or an early return breaks it silently, with no
 * error and a control character surviving into the exposition on alternate
 * calls.  "Do not read it with `.test`" is a rule a reviewer can apply to one
 * line; "do not read it with `.test` unless a `replace` unconditionally
 * follows" is a rule about a call sequence, which is how the first half of
 * #1414 came about.  The two grammar patterns above dodge the whole question
 * by not carrying the flag, which they can because they are only ever read
 * with `.test`; this one cannot, so the rule is on the reader instead.
 * `tests/unit/metrics/MetricsLabelValueNormalisation.test.ts` demonstrates the
 * alternating answer rather than asserting that it exists.
 */
export const STRIPPED_CONTROL_CHARACTERS_PATTERN = /[\x00-\x08\x0b-\x1f]/g;

/* ---------------------- Exposition-time thread label --------------------- */

/**
 * The one label the exposition adds **at export time** rather than at a call
 * site (#1570).
 *
 * A worker mesh hosts one `ActorSystem` per thread, each with its own
 * registry, and `MetricsExtension.collectAll` merges the workers' snapshots
 * into the main thread's exposition.  Two threads then report the same stock
 * family — `actor_messages_delivered_total` from the main thread and from
 * `worker-0` are the same name with the same labels — and without a label to
 * tell them apart the exporter would emit two rows for one series, which a
 * scraper reads as a duplicate.  So every sample is stamped with which thread
 * produced it: {@link MAIN_THREAD_LABEL_VALUE} for the main thread's own
 * registry, `worker-<slot>` for a worker's (the thread's own name, and the
 * `WorkerHandle.id` it was spawned under).  `sum without (thread)` is the
 * process total, `sum by (thread)` the breakdown.
 *
 * Stamped **only while a relay is active** — a mesh up, its interval above
 * zero, the main registry enabled.  A single-threaded system exports exactly
 * the bytes it did before the label existed, so switching workers on is the
 * one moment every series' label set changes.
 *
 * Reserved, at three points.  `DefaultMetricsRegistry` refuses it as an
 * application label key when a family is minted, on every thread alike, so
 * the collision cannot arise from a registry of ours — the alternative was a
 * label that was legal in a single-threaded deployment and silently
 * overwritten (main) or snapshot-refused (worker) the day the mesh went on.
 * The two export-side rules stay as the trust boundary for samples the
 * registry did not mint: the main side sets it on its own samples whatever
 * they carried, and a worker snapshot that already carries the key is refused
 * whole rather than merged, because a relayed sample claiming to be another
 * thread's is the exposition-level forgery #784 is about, one field over.
 * Vocabulary of the exposition rather than a tuned value, so it lives beside
 * the two grammar patterns above and not in `src/util/Constants.ts`, even
 * though the worker subsystem reads it too.
 */
export const THREAD_LABEL = 'thread';

/** {@link THREAD_LABEL} value of the main thread's own samples. */
export const MAIN_THREAD_LABEL_VALUE = 'main';

/* -------------------- Label keys the server reserves ------------------- */

/**
 * Prefix Prometheus reserves on a **label name** for its own use (#1513).
 *
 * The server drops `__`-prefixed labels after relabeling, so one that reaches
 * it is at best invisible — but `__name__` is not one of the invisible ones:
 * it *is* the series name, and a scrape job configured with
 * `honor_labels: true` keeps the target's value for it.  An application label
 * `__name__="forged_series"` on an honestly-named family is then filed under
 * `forged_series`, which is precisely the forged series
 * {@link PROMETHEUS_METRIC_NAME_PATTERN} exists to prevent (#784) — reached
 * one layer later rather than closed.  `client_golang`
 * (`reservedLabelPrefix`) and `client_python`
 * (`RESERVED_METRIC_LABEL_NAME_RE`) refuse the prefix at the same point, for
 * the same reason.
 *
 * A prefix and not a list of the server's current label names: `__address__`,
 * `__scheme__` and the `__meta_*` family move between Prometheus releases and
 * between service-discovery mechanisms, and the reservation is the part that
 * does not.
 *
 * It constrains the key side only, which is the asymmetry that makes
 * `METRICS_OVERFLOW_LABEL_VALUE` (`__overflow__`) legal and deliberate: a
 * label **value** is unrestricted, survives ingestion untouched, and is
 * exactly where a marker that must stay greppable belongs.
 *
 * Vocabulary of the exposition rather than a tuned value, so it lives here
 * beside {@link THREAD_LABEL} and the two grammars, even though the worker
 * subsystem reads it too.
 */
export const RESERVED_LABEL_PREFIX = '__';
