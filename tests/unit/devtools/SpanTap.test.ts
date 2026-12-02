import { afterEach, describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { LogLevel, NoopLogger, type Logger } from '../../../src/Logger.js';
import { NOOP_TRACER } from '../../../src/tracing/NoopTracer.js';
import { RecordingTracer } from '../../../src/tracing/RecordingTracer.js';
import { TracingExtensionId } from '../../../src/tracing/TracingExtension.js';
import { tracerOf } from '../../../src/tracing/TracingExtension.js';
import { SpanTap } from '../../../src/devtools/taps/SpanTap.js';
import { TRACING_BUFFER_MINIMUM } from '../../../src/devtools/protocol/index.js';
import type { DevToolsRequestHandler, DevToolsServer } from '../../../src/devtools/DevToolsServer.js';
import { Actor } from '../../../src/Actor.js';
import type { DevToolsStreamPayload, SpanBatchPayload } from '../../../src/devtools/protocol/index.js';

const systems: ActorSystem[] = [];
afterEach(async () => {
  for (const system of systems.splice(0)) await system.terminate();
});

function newSystem(name: string, logger: Logger = new NoopLogger()): ActorSystem {
  // No `withLogLevel`: it is ignored whenever a logger is passed — the
  // level belongs to the logger, and `NoopLogger`'s is `Off` already.
  const options = ActorSystemOptions.create().withLogger(logger);
  const system = ActorSystem.create(name, options);
  systems.push(system);
  return system;
}

/**
 * Give the tap time to emit whatever the exchange above produced.
 *
 * A fixed delay and not `awaitCondition`, because the two things this file
 * checks are both unpollable.  Several assertions are absences — a filtered tap
 * must emit *nothing* (`expect(emitted).toHaveLength(0)`), and a predicate over
 * an already-empty array is true at t = 0.  The rest are exact:
 * `expect(batch.spans).toHaveLength(3)` beside `expect(batch.dropped).toBe(3)`
 * is the drop accounting, and a poll that stopped at three spans would never see
 * a fourth leak through.
 */
const settle = (ms = 60): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Collect every span across the flushed batches. */
function spansOf(payloads: ReadonlyArray<DevToolsStreamPayload>) {
  return payloads.filter((p): p is SpanBatchPayload => p.kind === 'span-batch').flatMap((p) => p.spans);
}

describe('SpanTap — tracer installation', () => {
  test('enables a tracer when none is installed', () => {
    const system = newSystem('span-enable');
    const tap = new SpanTap(system, 100, 20);
    expect(system.extension(TracingExtensionId).isEnabled()).toBe(false);
    tap.install(() => {});
    try {
      expect(system.extension(TracingExtensionId).isEnabled()).toBe(true);
    } finally {
      tap.uninstall();
    }
  });

  test('restores the previous absence of a tracer on uninstall', () => {
    const system = newSystem('span-restore-none');
    const tap = new SpanTap(system, 100, 20);
    tap.install(() => {});
    tap.uninstall();
    expect(system.extension(TracingExtensionId).isEnabled()).toBe(false);
  });

  test('keeps an existing tracer working instead of replacing it', () => {
    // The whole point of teeing: exporting traces and watching them
    // locally must not be an either/or.
    const system = newSystem('span-tee');
    const existing = new RecordingTracer();
    system.extension(TracingExtensionId).enable(existing);

    const emitted: DevToolsStreamPayload[] = [];
    const tap = new SpanTap(system, 100, 20);
    tap.install((payload) => emitted.push(payload));
    try {
      tap.subscribersChanged(1);
      tracerOf(system).startSpan('work').end();
      expect(existing.recorded().map((span) => span.name)).toEqual(['work']);
    } finally {
      tap.uninstall();
    }
  });

  test('puts the original tracer back on uninstall', () => {
    const system = newSystem('span-restore-existing');
    const existing = new RecordingTracer();
    system.extension(TracingExtensionId).enable(existing);
    const tap = new SpanTap(system, 100, 20);
    tap.install(() => {});
    tap.uninstall();
    expect(tracerOf(system)).toBe(existing);
  });

  test('uninstalling twice is harmless', () => {
    const system = newSystem('span-double-uninstall');
    const tap = new SpanTap(system, 100, 20);
    tap.install(() => {});
    tap.uninstall();
    expect(() => tap.uninstall()).not.toThrow();
  });
});

describe('SpanTap — streaming', () => {
  test('flushes recorded spans in a batch', async () => {
    const system = newSystem('span-flush');
    const emitted: DevToolsStreamPayload[] = [];
    const tap = new SpanTap(system, 100, 20);
    tap.install((payload) => emitted.push(payload));
    try {
      tap.subscribersChanged(1);
      tracerOf(system)
        .startSpan('actor.receive', {
          kind: 'consumer',
          attributes: { 'actor.path': '/user/a', 'actor.message.type': 'Ping' },
        })
        .end();
      await settle();

      const spans = spansOf(emitted);
      expect(spans).toHaveLength(1);
      expect(spans[0]!.name).toBe('actor.receive');
      expect(spans[0]!.spanKind).toBe('consumer');
      // The two attributes the panel groups by are lifted out.
      expect(spans[0]!.actorPath).toBe('/user/a');
      expect(spans[0]!.messageType).toBe('Ping');
    } finally {
      tap.uninstall();
    }
  });

  test('carries the parent link so a flame graph can be built', async () => {
    const system = newSystem('span-parent');
    const emitted: DevToolsStreamPayload[] = [];
    const tap = new SpanTap(system, 100, 20);
    tap.install((payload) => emitted.push(payload));
    try {
      tap.subscribersChanged(1);
      const tracer = tracerOf(system);
      const outer = tracer.startSpan('outer');
      tracer.withActiveSpan(outer, () => tracer.startSpan('inner').end());
      outer.end();
      await settle();

      const spans = spansOf(emitted);
      const inner = spans.find((span) => span.name === 'inner')!;
      const outerSpan = spans.find((span) => span.name === 'outer')!;
      expect(inner.parentSpanId).toBe(outerSpan.spanId);
      expect(outerSpan.parentSpanId).toBeNull();
      expect(inner.traceId).toBe(outerSpan.traceId);
    } finally {
      tap.uninstall();
    }
  });

  test('reports high-resolution timings, since spans finish inside a millisecond', async () => {
    const system = newSystem('span-hires');
    const emitted: DevToolsStreamPayload[] = [];
    const tap = new SpanTap(system, 100, 20);
    tap.install((payload) => emitted.push(payload));
    try {
      tap.subscribersChanged(1);
      tracerOf(system).startSpan('quick').end();
      await settle();

      const span = spansOf(emitted)[0]!;
      expect(span.startHighResolutionMs).not.toBeNull();
      expect(span.endHighResolutionMs).toBeGreaterThanOrEqual(span.startHighResolutionMs!);
    } finally {
      tap.uninstall();
    }
  });

  test('drops the oldest span when the buffer is full and says how many', async () => {
    const system = newSystem('span-overflow');
    const emitted: DevToolsStreamPayload[] = [];
    const tap = new SpanTap(system, 3, 30);
    tap.install((payload) => emitted.push(payload));
    try {
      tap.subscribersChanged(1);
      const tracer = tracerOf(system);
      for (let i = 0; i < 6; i++) tracer.startSpan(`s${i}`).end();
      await settle();

      const batch = emitted.find((p): p is SpanBatchPayload => p.kind === 'span-batch')!;
      expect(batch.spans).toHaveLength(3);
      expect(batch.dropped).toBe(3);
      // The RECENT past survives — that is what the panel shows.
      expect(batch.spans.map((span) => span.name)).toEqual(['s3', 's4', 's5']);
    } finally {
      tap.uninstall();
    }
  });

  test('does not flush while nobody is subscribed', async () => {
    const system = newSystem('span-idle');
    const emitted: DevToolsStreamPayload[] = [];
    const tap = new SpanTap(system, 100, 20);
    tap.install((payload) => emitted.push(payload));
    try {
      tracerOf(system).startSpan('unwatched').end();
      await settle();
      expect(emitted).toHaveLength(0);
    } finally {
      tap.uninstall();
    }
  });

  test('hands a new subscriber the recent past', () => {
    // Recording starts at attach precisely so the messages worth looking
    // at are already there when the panel is opened.  Withholding them
    // would make that pointless.
    const system = newSystem('span-snapshot');
    const tap = new SpanTap(system, 100, 20);
    tap.install(() => {});
    try {
      tracerOf(system).startSpan('before').end();
      expect(spansOf(tap.snapshot()).map((span) => span.name)).toEqual(['before']);
    } finally {
      tap.uninstall();
    }
  });

  test('an error span carries its status and exception', async () => {
    const system = newSystem('span-error');
    const emitted: DevToolsStreamPayload[] = [];
    const tap = new SpanTap(system, 100, 20);
    tap.install((payload) => emitted.push(payload));
    try {
      tap.subscribersChanged(1);
      const span = tracerOf(system).startSpan('failing');
      span.setStatus('error', 'handler threw');
      span.recordException(new Error('boom'));
      span.end();
      await settle();

      const wire = spansOf(emitted)[0]!;
      expect(wire.status).toBe('error');
      expect(wire.statusMessage).toBe('handler threw');
      expect(wire.exceptions).toEqual(['boom']);
    } finally {
      tap.uninstall();
    }
  });
});

describe('SpanTap — recording every message', () => {
  test('an ordinary tell is recorded, with nobody having asked', async () => {
    const system = newSystem('span-record');
    const tap = new SpanTap(system, 100, 20);
    const payloads: DevToolsStreamPayload[] = [];
    tap.install((payload) => payloads.push(payload));
    tap.subscribersChanged(1);
    try {
      const ref = system.spawn(EchoActor, 'echo');
      // The framework is propagate-only — no active span, no trace — so
      // this only produces anything because the tap seeds roots itself.
      ref.tell('hello');
      await settle(80);

      const spans = spansOf(payloads);
      expect(spans.length).toBeGreaterThan(0);
      expect(spans.some((span) => span.actorPath?.endsWith('/echo') === true)).toBe(true);
      // A root span, because nothing upstream had one.
      expect(spans[0]!.parentSpanId).toBeNull();
    } finally {
      tap.uninstall();
    }
  });

  test('closing the last panel does not stop recording', async () => {
    const system = newSystem('span-record-stop');
    const tap = new SpanTap(system, 100, 20);
    tap.install(() => {});
    const tracing = system.extension(TracingExtensionId);
    try {
      expect(tracing.isRecordingRootSpans()).toBe(true);

      tap.subscribersChanged(1);
      tap.subscribersChanged(0);
      // Only the flush ticker idles.  Stopping here would empty the
      // buffer the next panel is supposed to open onto.
      expect(tracing.isRecordingRootSpans()).toBe(true);

      const ref = system.spawn(EchoActor, 'echo');
      ref.tell('unobserved');
      await settle(80);
      expect(spansOf(tap.snapshot()).length).toBeGreaterThan(0);
    } finally {
      tap.uninstall();
    }
  });

  test('detaching stops recording and leaves the tracer as it was', () => {
    // No tracer beforehand, so this is the `disable()` branch, where the
    // switch goes off as a side effect of the tracer coming out.  The
    // branch where the switch is the whole question is covered in
    // "restoring the tracing switches" below (#714).
    const system = newSystem('span-record-detach');
    const tap = new SpanTap(system, 100, 20);
    tap.install(() => {});
    tap.uninstall();

    const tracing = system.extension(TracingExtensionId);
    expect(tracing.isRecordingRootSpans()).toBe(false);
    expect(tracing.isEnabled()).toBe(false);
  });

  test('the retained ring is resizable, and clamped at both ends', async () => {
    const system = newSystem('span-buffer');
    // Ceiling of 20, so a client asking for more cannot have it.
    const tap = new SpanTap(system, 20, 20);
    tap.install(() => {});
    try {
      expect(await bufferMethod(tap)({ capacity: 10 })).toEqual({ capacity: 10, retained: 0 });

      const tracer = tracerOf(system);
      for (let i = 0; i < 12; i++) tracer.startSpan(`s${i}`).end();
      const kept = spansOf(tap.snapshot()).map((span) => span.name);
      expect(kept).toHaveLength(10);
      expect(kept[0]).toBe('s2');

      // Both ends clamp, and the answer says what was settled on rather
      // than erroring at a caller who can do nothing about it.
      expect(((await bufferMethod(tap)({ capacity: 10_000 })) as { capacity: number }).capacity).toBe(20);
      expect(((await bufferMethod(tap)({ capacity: 1 })) as { capacity: number }).capacity).toBe(TRACING_BUFFER_MINIMUM);

      await expect(bufferMethod(tap)({ capacity: 'lots' })).rejects.toThrow('must be a number');
    } finally {
      tap.uninstall();
    }
  });
});

class EchoActor extends Actor<string> {
  override onReceive(): void {}
}

/** Takes the house-style tagged object, so the labels are realistic. */
class OrderActor extends Actor<{ kind: string; id: number }> {
  override onReceive(): void {}
}

/**
 * The handler `installMethods` registers, without standing up a server.
 * Only `registerMethod` is exercised, so a stub of that one call is a
 * truer test subject than a whole `DevToolsServer`.
 */
function bufferMethod(tap: SpanTap): DevToolsRequestHandler {
  const registered = new Map<string, DevToolsRequestHandler>();
  tap.installMethods({
    registerMethod(method: string, handler: DevToolsRequestHandler) {
      registered.set(method, handler);
    },
  } as unknown as DevToolsServer);
  const handler = registered.get('tracing.buffer');
  if (handler === undefined) throw new Error('SpanTap did not register tracing.buffer');
  return handler;
}

describe('SpanTap — sender and payload', () => {
  test('carries who sent it, what it was, and the message itself', async () => {
    const system = newSystem('span-payload');
    const tap = new SpanTap(system, 100, 20);
    const payloads: DevToolsStreamPayload[] = [];
    tap.install((payload) => payloads.push(payload));
    tap.subscribersChanged(1); // also switches payload capture on
    try {
      const ref = system.spawn(OrderActor, 'orders');
      ref.tell({ kind: 'place', id: 7 });
      await settle(80);

      const span = spansOf(payloads).find((s) => s.actorPath?.endsWith('/orders') === true);
      expect(span).toBeDefined();
      // Not "Object" — the discriminant is the name a developer uses.
      expect(span!.messageType).toBe('place');
      expect(span!.messagePayload).toBe('{"kind":"place","id":7}');
      // A bare `tell` has no sender, and the wire says so rather than ''.
      expect(span!.senderPath).toBeNull();
    } finally {
      tap.uninstall();
    }
  });

  test('captures payloads from attach, and stops at detach', () => {
    // Again the no-tracer branch: `disable()` clears the flag on its way
    // out, so this passes without anything restoring it (#714).
    const system = newSystem('span-payload-off');
    const tap = new SpanTap(system, 100, 20);
    const tracing = system.extension(TracingExtensionId);

    tap.install(() => {});
    // Payloads are part of what is recorded, not something the panel
    // switches on — a span kept without one is a row that cannot say
    // which message it was.
    expect(tracing.isCapturingMessagePayloads()).toBe(true);

    tap.subscribersChanged(1);
    tap.subscribersChanged(0);
    expect(tracing.isCapturingMessagePayloads()).toBe(true);

    tap.uninstall();
    expect(tracing.isCapturingMessagePayloads()).toBe(false);
  });
});

/**
 * #714 — detaching restored the tracer and nothing else.
 *
 * The two tests above that look like they cover this — "detaching stops
 * recording and leaves the tracer as it was" and "captures payloads from
 * attach, and stops at detach" — both build a system with no tracer, so
 * `uninstall()` reaches `TracingExtension.disable()`, which clears both
 * switches on its way out.  They pass with the defect present.
 *
 * The branch that matters is the other one: an application already exporting
 * spans to an APM.  There `uninstall()` calls `enable(previousTracer)`, which
 * touches neither switch, so every message after the detach opened a root span
 * carrying its whole serialised body — and the restored exporter kept shipping
 * them, silently, until the process restarted.  Everything below installs a
 * tracer *first*.
 */
describe('SpanTap — restoring the tracing switches', () => {
  test('both switches go back to off when a tracer was already installed', () => {
    const system = newSystem('span-restore-switches');
    const tracing = system.extension(TracingExtensionId);
    const exporter = new RecordingTracer();
    tracing.enable(exporter);
    expect(tracing.isRecordingRootSpans()).toBe(false);
    expect(tracing.isCapturingMessagePayloads()).toBe(false);

    const tap = new SpanTap(system, 100, 20);
    tap.install(() => {});
    expect(tracing.isRecordingRootSpans()).toBe(true);
    expect(tracing.isCapturingMessagePayloads()).toBe(true);

    tap.uninstall();
    // The application's tracer is back — which is exactly why the switches
    // must not be: it goes on exporting, and it would export the bodies.
    expect(tracerOf(system)).toBe(exporter);
    expect(tracing.isRecordingRootSpans()).toBe(false);
    expect(tracing.isCapturingMessagePayloads()).toBe(false);
  });

  test('switches the application set for itself are restored, not cleared', () => {
    // "Restore" and "turn off" are only the same thing when DevTools was
    // what turned them on.  An operator who asked for payload capture
    // still has it after a debugging session.
    const system = newSystem('span-restore-operator-switches');
    const tracing = system.extension(TracingExtensionId);
    tracing.enable(new RecordingTracer());
    tracing.recordRootSpans(true);
    tracing.captureMessagePayloads(true);

    const tap = new SpanTap(system, 100, 20);
    tap.install(() => {});
    tap.uninstall();

    expect(tracing.isRecordingRootSpans()).toBe(true);
    expect(tracing.isCapturingMessagePayloads()).toBe(true);
  });

  test('a capture the application set with no tracer at all survives too', () => {
    // The no-tracer branch, which `disable()` clears wholesale: the flag
    // was the application's before DevTools arrived, so it is still the
    // application's afterwards.
    const system = newSystem('span-restore-payloads-no-tracer');
    const tracing = system.extension(TracingExtensionId);
    tracing.captureMessagePayloads(true);

    const tap = new SpanTap(system, 100, 20);
    tap.install(() => {});
    tap.uninstall();

    expect(tracing.isEnabled()).toBe(false);
    expect(tracing.isCapturingMessagePayloads()).toBe(true);
  });

  /*
   * The state `SpanTap.uninstall` says it cannot be in.
   *
   * Its comment argued that restoring root spans to `true` can only happen on
   * the branch that has just put a tracer back, so `recordRootSpans` — which
   * throws without one — is unreachable there.  The argument rests on an
   * invariant the extension did not have: `enable(NOOP_TRACER)` reported
   * "disabled" through the identity check in `isEnabled()` while leaving both
   * switches on, and `NOOP_TRACER` is a public export, so swapping it in is an
   * ordinary way to write "tracing off in this environment".  A tap installed
   * onto that system saved `previousRootSpans = true` beside
   * `previousTracer = null`, and its own `disable()` on the way out then made
   * the restore impossible to honour (#714).
   */
  test('swapping in the no-op tracer turns the two switches off with it', () => {
    const system = newSystem('span-noop-swap-clears-switches');
    const tracing = system.extension(TracingExtensionId);
    tracing.enable(new RecordingTracer());
    tracing.recordRootSpans(true);
    tracing.captureMessagePayloads(true);

    // The same operation `disable()` performs, spelled the other way round.
    tracing.enable(NOOP_TRACER);

    expect(tracing.isEnabled()).toBe(false);
    // Both are pure cost with no tracer to record them, and `recordRootSpans`
    // refuses to *set* this state — so it must not survive one either.
    expect(tracing.isRecordingRootSpans()).toBe(false);
    expect(tracing.isCapturingMessagePayloads()).toBe(false);
  });

  test('detaching from a system that swapped the no-op in does not throw', () => {
    const system = newSystem('span-restore-after-noop-swap');
    const tracing = system.extension(TracingExtensionId);
    tracing.enable(new RecordingTracer());
    tracing.recordRootSpans(true);
    tracing.captureMessagePayloads(true);
    tracing.enable(NOOP_TRACER);

    const tap = new SpanTap(system, 100, 20);
    tap.install(() => {});
    // `install` found no tracer, so `uninstall` takes the `disable()` branch —
    // and then has to put back whatever it saved.  A saved `true` there is
    // exactly what `recordRootSpans` throws on.
    expect(() => tap.uninstall()).not.toThrow();
    // And what it put back is what the application left behind: tracing off,
    // both switches off, nothing the tap turned on still running.
    expect(tracing.isEnabled()).toBe(false);
    expect(tracing.isRecordingRootSpans()).toBe(false);
    expect(tracing.isCapturingMessagePayloads()).toBe(false);
  });

  test('the pre-existing exporter stops receiving spans at detach', async () => {
    // The flags are the mechanism; this is the consequence, asserted on the
    // tracer the application configured — the one whose spans leave the
    // process.
    const system = newSystem('span-restore-export');
    const exporter = new RecordingTracer();
    system.extension(TracingExtensionId).enable(exporter);
    const withPayload = () => exporter.recorded().filter((span) => span.attributes[PAYLOAD_ATTRIBUTE] !== undefined);

    const tap = new SpanTap(system, 100, 20);
    tap.install(() => {});
    const ref = system.spawn(OrderActor, 'orders');
    ref.tell({ kind: 'place', id: 7 });
    await settle(80);
    // Spans do reach it — which is what makes the check after the detach
    // mean anything — but never a body.  This assertion used to read
    // `withPayload().length > 0`, and that was the #714 end state holding
    // for the duration of the attach rather than past it; the tee now
    // withholds the attribute it was DevTools that switched on (#1420).
    expect(exporter.recorded().length).toBeGreaterThan(0);
    expect(withPayload()).toHaveLength(0);

    tap.uninstall();
    const exported = exporter.recorded().length;
    ref.tell({ kind: 'place', id: 8 });
    await settle(80);

    // Nothing new reaches the exporter at all: without root spans a plain
    // `tell` opens no span, and so no body can ride out on one.
    expect(exporter.recorded()).toHaveLength(exported);
  });

  test('attaching to a system that is already exporting says so, once', () => {
    const logger = new RecordingLogger();
    const system = newSystem('span-warn-exporting', logger);
    system.extension(TracingExtensionId).enable(new RecordingTracer());

    const tap = new SpanTap(system, 100, 20);
    tap.install(() => {});
    try {
      // One line however many switches flipped — two would be two things to
      // read at the moment somebody is trying to attach a debugger.
      expect(logger.warnings).toHaveLength(1);
      const warning = logger.warnings[0]!;
      // Both switches were off, so both halves are named.  What the payload
      // half SAYS changed with #1420: the bodies no longer reach that
      // backend, and the line exists because the tee stopped being
      // transparent to keep them out of it.
      expect(warning).toContain(PAYLOAD_ATTRIBUTE);
      expect(warning).toContain('withholding');
      expect(warning).toContain('do not reach that backend');
      expect(warning).toContain('root span');
    } finally {
      tap.uninstall();
    }
  });

  test('says nothing when the spans go nowhere but the panel', () => {
    // No tracer beforehand means DevTools is the only consumer, and the
    // spans die with the detach.  A warning here would be the one that
    // teaches operators to skip the one that matters.
    const logger = new RecordingLogger();
    const system = newSystem('span-warn-local-only', logger);

    const tap = new SpanTap(system, 100, 20);
    tap.install(() => {});
    try {
      expect(logger.warnings).toHaveLength(0);
    } finally {
      tap.uninstall();
    }
  });

  /*
   * #1512 — the warning's blind spot was the other half.
   *
   * `warnIfPayloadsAreExported` returned early whenever the application had
   * already set `captureMessagePayloads(true)`, whatever `recordRootSpans`
   * said.  So an application exporting sampled traces to a paid ingest, with
   * payload capture on for its own reasons, got no word that the attach had
   * just taken it to one root span per actor message — the cost half of the
   * same attach, and the only half that still reaches a foreign backend now
   * that #1420 withholds the bodies.
   *
   * Asserting on `logger.warnings` rather than `warningsAbout(PAYLOAD)` is
   * load-bearing here: the test this one replaces filtered on the payload
   * attribute, which the root-span half does not mention, so it would have
   * gone on passing over a warning it was written to forbid.
   */
  test('names the volume half when only root-span recording was off', () => {
    const logger = new RecordingLogger();
    const system = newSystem('span-warn-root-spans-only', logger);
    const tracing = system.extension(TracingExtensionId);
    tracing.enable(new RecordingTracer());
    tracing.captureMessagePayloads(true);

    const tap = new SpanTap(system, 100, 20);
    tap.install(() => {});
    try {
      expect(logger.warnings).toHaveLength(1);
      const warning = logger.warnings[0]!;
      expect(warning).toContain('root span');
      // And it does not claim the payload half: that capture was the
      // application's, so the tee forwards it exactly as before and there is
      // nothing about it to report.
      expect(warning).not.toContain(PAYLOAD_ATTRIBUTE);
      expect(warning).not.toContain('withholding');
    } finally {
      tap.uninstall();
    }
  });

  test('says nothing when the application had already switched both on', () => {
    // The suppression that survives: nothing about this system's export
    // changes at the attach, so there is nothing to say, and a line here is
    // the one that teaches operators to skip the ones above.
    const logger = new RecordingLogger();
    const system = newSystem('span-warn-already-capturing', logger);
    const tracing = system.extension(TracingExtensionId);
    tracing.enable(new RecordingTracer());
    tracing.captureMessagePayloads(true);
    tracing.recordRootSpans(true);

    const tap = new SpanTap(system, 100, 20);
    tap.install(() => {});
    try {
      expect(logger.warnings).toHaveLength(0);
    } finally {
      tap.uninstall();
    }
  });
});

/**
 * #1512 — the snapshot/restore above is not re-entrant.
 *
 * Two taps on one system, uninstalled in the order they were installed: the
 * second had snapshotted the first one's recorder as "the tracer that was
 * there before" and both switches as on.  The first uninstall cleared
 * everything; the second then put a dead recorder back and switched root spans
 * and payloads on again — the #714 end state, on a system with no DevTools
 * left on it, and strictly worse than before the restore existed, which never
 * touched the switches.  Only the newest tap's snapshot can be right, so a
 * second live tap is refused at install rather than reasoned about at
 * uninstall.  The public path stopped getting here with the `attach()` guard;
 * two directly constructed taps, or two `DevToolsServer`s, still could.
 */
describe('SpanTap — one live tap per system', () => {
  test('a second install on the same system is refused and leaves the first alone', () => {
    const system = newSystem('span-second-tap');
    const tracing = system.extension(TracingExtensionId);
    const first = new SpanTap(system, 100, 20);
    const second = new SpanTap(system, 100, 20);
    first.install(() => {});
    const installed = tracerOf(system);

    expect(() => second.install(() => {})).toThrow('already installed');
    // The refusal snapshotted and swapped nothing: the first tap's recorder is
    // still the tracer, and both switches are still the first tap's.
    expect(tracerOf(system)).toBe(installed);
    expect(tracing.isRecordingRootSpans()).toBe(true);
    expect(tracing.isCapturingMessagePayloads()).toBe(true);

    // The refused tap has nothing to undo, so uninstalling it is inert —
    // which is what makes uninstalling the pair in either order the same.
    second.uninstall();
    expect(tracerOf(system)).toBe(installed);
    expect(tracing.isRecordingRootSpans()).toBe(true);

    // And the first tap's uninstall puts the system back as it found it: the
    // end state the out-of-order restore used to miss.
    first.uninstall();
    expect(tracing.isEnabled()).toBe(false);
    expect(tracing.isRecordingRootSpans()).toBe(false);
    expect(tracing.isCapturingMessagePayloads()).toBe(false);
  });

  test('with an exporter underneath, the exporter comes back and nothing else', () => {
    // The case the finding is about: the second tap's stale snapshot would
    // have re-enabled the first tap's tee over the exporter with both
    // switches on, so message bodies kept leaving the process.
    const system = newSystem('span-second-tap-exporter');
    const tracing = system.extension(TracingExtensionId);
    const exporter = new RecordingTracer();
    tracing.enable(exporter);
    const first = new SpanTap(system, 100, 20);
    const second = new SpanTap(system, 100, 20);
    first.install(() => {});
    expect(() => second.install(() => {})).toThrow('already installed');

    first.uninstall();
    second.uninstall();
    expect(tracerOf(system)).toBe(exporter);
    expect(tracing.isRecordingRootSpans()).toBe(false);
    expect(tracing.isCapturingMessagePayloads()).toBe(false);
  });

  test('installing the same tap twice is refused too', () => {
    // A re-install would snapshot the tap's own recorder as the tracer to
    // restore — the same corruption with one object.
    const system = newSystem('span-tap-reinstall');
    const tap = new SpanTap(system, 100, 20);
    tap.install(() => {});
    try {
      expect(() => tap.install(() => {})).toThrow('already installed');
    } finally {
      tap.uninstall();
    }
  });

  test('the slot frees at uninstall, so a later tap installs again', () => {
    // attach / detach / attach on one system goes through here.
    const system = newSystem('span-tap-cycle');
    const first = new SpanTap(system, 100, 20);
    first.install(() => {});
    first.uninstall();
    const second = new SpanTap(system, 100, 20);
    expect(() => second.install(() => {})).not.toThrow();
    try {
      expect(system.extension(TracingExtensionId).isRecordingRootSpans()).toBe(true);
    } finally {
      second.uninstall();
    }
  });

  test('taps on different systems do not see each other', () => {
    const one = newSystem('span-tap-system-one');
    const two = newSystem('span-tap-system-two');
    const tapOne = new SpanTap(one, 100, 20);
    const tapTwo = new SpanTap(two, 100, 20);
    tapOne.install(() => {});
    try {
      expect(() => tapTwo.install(() => {})).not.toThrow();
    } finally {
      tapTwo.uninstall();
      tapOne.uninstall();
    }
  });
});

/** The attribute the whole finding is about, spelled once. */
const PAYLOAD_ATTRIBUTE = 'actor.message.payload';

/**
 * Keeps what the system logged, so the attach warning can be asserted on.
 *
 * Only the sink matters, so the loggers `withSource` / `withFields` hand back
 * push into the root's list instead of starting one nobody reads.
 */
class RecordingLogger implements Logger {
  // Declarative only: `warn` records unconditionally, and the tap warns
  // through `system.log`, which is this very object — nothing on that path
  // reads the level, so the assertions below hold with `Off` here as well.
  readonly level = LogLevel.Debug;
  readonly warnings: string[] = [];

  constructor(private readonly root: RecordingLogger | null = null) {}

  private get sink(): RecordingLogger {
    return this.root ?? this;
  }

  /** The warnings mentioning `needle`, so unrelated noise cannot pass. */
  warningsAbout(needle: string): string[] {
    return this.sink.warnings.filter((line) => line.includes(needle));
  }

  debug(): void {}
  info(): void {}
  warn(message: string): void {
    this.sink.warnings.push(message);
  }
  error(): void {}

  withSource(): Logger {
    return new RecordingLogger(this.sink);
  }
  withFields(): Logger {
    return new RecordingLogger(this.sink);
  }
}
