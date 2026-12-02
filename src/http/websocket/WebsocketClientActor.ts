/**
 * Typed WebSocket **client** actor.  The counterpart to
 * {@link WebsocketServerActor}: it dials a URL and speaks the same typed,
 * codec-encoded protocol.  Built on {@link BrokerActor}, so it inherits
 * reconnect-with-backoff, an outbound buffer that survives reconnects, a
 * circuit breaker around the connect — off until `circuitBreaker` names one by
 * id — and HOCON options resolution for free.
 *
 *     class FeedClient extends WebsocketClientActor<ClientMessage, ServerMessage> {
 *       constructor() {
 *         super(WebsocketClientOptions.create<ClientMessage, ServerMessage>()
 *           .withUrl('ws://localhost:8080/ws'));
 *       }
 *       override onConnected(): void { this.send({ kind: 'ping', n: 1 }); }
 *       onMessage(message: ServerMessage): void { this.log.info(`pong ${message.n}`); }
 *     }
 *
 * `TOut` (what the client sends) comes first, then `TIn` (decoded server
 * messages).  Lifecycle events (connected / disconnected / inbound) are
 * delivered through the mailbox, so `onMessage` and the hooks always run
 * on the actor thread.  Other actors can push a typed send with
 * `ref.tell(websocketSend(message))`.
 */
import { match } from 'ts-pattern';
import type { Config } from '../../config/Config.js';
import { ConfigKeys } from '../../config/ConfigKeys.js';
import type { RetiredLeaves } from '../../config/RetiredKeys.js';
import { BrokerActor, type OutboundEnvelope } from '../../io/broker/BrokerActor.js';
import { metricsOf } from '../../metrics/MetricsExtension.js';
import { classNameOf } from '../../util/ClassName.js';
import { redactedUrlLabel } from '../../util/RedactUrlCredentials.js';
import { jsonCodec, WebsocketDecodeError, type WebsocketCodec } from './WebsocketCodec.js';
import { DEFAULT_WEBSOCKET_INBOUND_LOW_WATER_MARK_DIVISOR, WebsocketClientOptionsValidator } from './WebsocketClientOptions.js';
import type { WebsocketClientOptions, WebsocketClientOptionsType } from './WebsocketClientOptions.js';
import {
  isWebsocketClientSignal,
  websocketClientConnected,
  websocketClientDisconnected,
  websocketClientInbound,
  websocketClientInvalid,
  type WebsocketClientDisconnected,
  type WebsocketClientInbound,
  type WebsocketClientInvalid,
  type WebsocketClientSend,
  type WebsocketClientMessage,
  type WebsocketClientSignal,
} from './WebsocketMessages.js';
import { websocketClientConstructor, type WebsocketLike } from './WebsocketConstructor.js';
import { DEFAULT_WEBSOCKET_MAX_FRAME_BYTES, MAXIMUM_INBOUND_SHAPE_LABEL_LENGTH } from '../Constants.js';
import { frameByteLength, normalizeInbound, type WebsocketFrame } from './Types.js';

/**
 * A short, log-safe name for an inbound payload that could not be normalised:
 * the constructor's name (`Blob`, `MessageEvent`, `Number`), never the value.
 * Truncated because a hand-rolled socket could in principle hand over an object
 * whose constructor name is peer-influenced, and this line is written from a
 * path a peer triggers.
 */
function inboundShapeLabel(data: unknown): string {
  if (data === null) return 'null';
  if (data === undefined) return 'undefined';
  const name = (data as { constructor?: { name?: unknown } }).constructor?.name;
  const label = typeof name === 'string' && name.length > 0 ? name : typeof data;
  return label.slice(0, MAXIMUM_INBOUND_SHAPE_LABEL_LENGTH);
}

export abstract class WebsocketClientActor<TOut, TIn, TSelf = never> extends BrokerActor<
  WebsocketClientOptionsType<TOut, TIn>,
  WebsocketClientMessage<TOut, TIn, TSelf>,
  WebsocketFrame
> {
  private socket: WebsocketLike | null = null;
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private _codec: WebsocketCodec<TOut, TIn> | null = null;
  /**
   * Rejects the handshake currently in flight, or `null` when none is — see
   * {@link abortConnectAttempt}.
   */
  private connectAbort: ((cause: Error) => void) | null = null;
  /**
   * Whether this connection has already reported a payload it could not
   * normalise — see {@link warnUnrecognisedFrame}.  Per connection, not per
   * actor: a shape that appears after a reconnect is worth one more line.
   */
  private unrecognisedFrameWarned = false;
  /**
   * Whether the "this keepalive cannot send anything" warning has been
   * emitted — see {@link armKeepAlive}.  Per actor, not per connection:
   * neither input to that verdict (the runtime's `WebSocket` and this class's
   * own hook) can change across a reconnect, so a second line would be the
   * same sentence again once per reconnect, forever.
   */
  private keepAliveWarned = false;
  /**
   * Decoded inbound frames handed to the mailbox and not yet handed to
   * `onMessage` — the backlog the inbound high-water mark is measured
   * against (#1523).  Reset on every connect and clamped at zero on the way
   * down: frames left over from a previous connection still drain through
   * the mailbox and would otherwise count against the next one.  The skew
   * that leaves is bounded by that leftover and errs towards pausing later,
   * never earlier.
   */
  private inboundPending = 0;
  /** Whether `pause()` has been called on the current socket and not yet undone. */
  private inboundPaused = false;
  /** `performance.now()` at the last `pause()`, for the paused-seconds counter. */
  private inboundPausedSince = 0;
  /**
   * Whether the "this runtime cannot pause" warning has been emitted — see
   * {@link armInboundFlowControl}.  Per actor, like {@link keepAliveWarned}:
   * the runtime's `WebSocket` does not change across a reconnect.
   */
  private inboundFlowControlWarned = false;

  constructor(options: WebsocketClientOptions<TOut, TIn> = {}) {
    super(options);
  }

  /* ----------------------- user overrides ------------------------ */

  /** Handle one decoded server message. */
  abstract onMessage(message: TIn): void | Promise<void>;

  /** The connection (re)opened.  A good place to send an initial handshake. */
  protected onConnected(): void | Promise<void> {}
  /** The connection dropped; a reconnect cycle may follow (per options). */
  protected onDisconnected(_cause?: Error): void | Promise<void> {}
  /** An inbound frame failed to decode.  Only called when onInvalidMessage is 'hook'. */
  protected onInvalidMessage(_error: WebsocketDecodeError): void | Promise<void> {}
  /**
   * The frame the keepalive timer puts on the wire every `pingIntervalMs`, or
   * `null` to send nothing on this tick.  Default: `null`.
   *
   * Override it when the connection has to stay warm through a middlebox that
   * inspects **payload rather than frames** — which is the whole of what an
   * application-level keepalive does that a protocol-level ping cannot.  The
   * framework supplies no default frame on purpose: any bytes it invented
   * would be an unannounced message in *your* protocol, and a peer that closes
   * on an unknown message would be severed by its own keepalive.
   *
   * The frame bypasses the codec — encode it yourself if the protocol has a
   * heartbeat message of its own:
   *
   *     protected override keepAliveFrame(): WebsocketFrame {
   *       return { kind: 'text', data: JSON.stringify({ kind: 'heartbeat' }) };
   *     }
   *
   * It is written **straight to the live socket**, not through
   * {@link sendRaw}: a keepalive is never buffered while disconnected and
   * never replayed after a reconnect, and a tick that finds no live
   * connection sends nothing at all rather than queueing behind the
   * application's own messages (see {@link sendKeepAlive}).  A frame you
   * want resent belongs in `sendRaw`, which is a different promise.
   *
   * Overriding this method is also what tells the connect-time check that a
   * keepalive is possible at all (see {@link armKeepAlive}).  A tick on which
   * it returns `null` falls back to the runtime's native `ping()` where there
   * is one — so a subclass that overrides it and then always returns `null`
   * gets a timer that may send nothing, by its own choice and without the
   * warning an un-overridden hook earns.
   */
  protected keepAliveFrame(): WebsocketFrame | null {
    return null;
  }
  /**
   * App-level message told to this actor's ref — your `TSelf` — or anything
   * else none of the client's own kinds matched, which includes a body a
   * remote node addressed to this path, even one that spells a signal's
   * `kind`: a signal also needs the mark only its constructor sets
   * (`isWebsocketClientSignal`).
   *
   * A `Terminated` from a `context.watch` of your own no longer arrives here —
   * `BrokerActor` intercepts it and offers `onTerminated` instead (#709).
   *
   * The default declines it: a warn naming the message's *class*, then
   * `this.unhandled(message)`, which dead-letters it with this actor as the
   * recipient and counts it in `actor_unhandled_total{class}` (#1442).  It
   * used to warn with `String(message)` and stop there, which printed the
   * payload into the log, left the decline invisible to anything but that
   * line, and threw on a body whose `toString` is not callable — restarting
   * the actor, which for a client is a disconnect and a reconnect, on one
   * peer frame.  The warn stays because it says what the dead-letter record
   * cannot: that this hook was not overridden.
   */
  protected onSelfMessage(message: TSelf): void | Promise<void> {
    this.log.warn(`WebsocketClientActor: unhandled self message: ${classNameOf(message)}`);
    this.unhandled(message);
  }

  /* ----------------------- helpers ------------------------------- */

  /**
   * Encode + enqueue an outbound message.  Buffered while disconnected and
   * resent after reconnect (BrokerActor machinery).  Returns false if the
   * message was dropped (encode failure or buffer overflow).
   */
  protected send(message: TOut): boolean {
    let frame: WebsocketFrame;
    try {
      frame = this.codec().encode(message);
    } catch (err) {
      this.log.error(`WebsocketClientActor: encode failed, dropping message: ${(err as Error).message}`);
      return false;
    }
    return this.enqueueOutbound(frame);
  }

  /** Send a raw frame, bypassing the codec. */
  protected sendRaw(frame: WebsocketFrame): boolean {
    return this.enqueueOutbound(frame);
  }

  private codec(): WebsocketCodec<TOut, TIn> {
    return (this._codec ??= this.options.codec ?? jsonCodec<TOut, TIn>());
  }

  /* ----------------------- sealed dispatch ----------------------- */

  /** @internal Sealed — override onMessage + hooks instead. */
  protected override onCommand(command: WebsocketClientMessage<TOut, TIn, TSelf>): void | Promise<void> {
    // Matched against the envelope union rather than the mailbox type: `TSelf`
    // is an open type parameter, and ts-pattern cannot build a `Pattern<>` for
    // a union that still contains one.  `.otherwise` is reached exactly when
    // none of our kinds hit, i.e. for an app-level `TSelf` message.
    //
    // A signal arm also requires the mark only the signal constructors set
    // (`isWebsocketClientSignal`), so a body that merely spells a signal's
    // kind — what a remote node's message to this path decodes to — is not one
    // of our kinds and lands in `.otherwise` too.  `websocket-client-send`
    // needs no mark: it is the documented command `websocketSend` builds for
    // anyone who holds the ref.
    const envelope = command as WebsocketClientSend<TOut> | WebsocketClientSignal<TIn>;
    return match(envelope)
      .with({ kind: 'websocket-client-send' }, (c) => this.onWebsocketClientSend(c))
      .with(
        { kind: 'websocket-client-inbound' },
        (c) => isWebsocketClientSignal(c),
        (c) => this.onWebsocketClientInbound(c),
      )
      .with(
        { kind: 'websocket-client-invalid' },
        (c) => isWebsocketClientSignal(c),
        (c) => this.onWebsocketClientInvalid(c),
      )
      .with(
        { kind: 'websocket-client-connected' },
        (c) => isWebsocketClientSignal(c),
        () => this.onWebsocketClientConnected(),
      )
      .with(
        { kind: 'websocket-client-disconnected' },
        (c) => isWebsocketClientSignal(c),
        (c) => this.onWebsocketClientDisconnected(c),
      )
      .otherwise(() => this.onSelfMessage(command as TSelf));
  }

  /* --------------------- dispatch arm handlers -------------------- */
  /* Each unwraps one envelope onto the matching user-facing hook. */

  private onWebsocketClientSend(command: WebsocketClientSend<TOut>): void {
    this.send(command.message);
  }

  private onWebsocketClientInbound(signal: WebsocketClientInbound<TIn>): void | Promise<void> {
    // Leaving the mailbox is the event, not finishing `onMessage`: the
    // backlog the high-water mark bounds is what is *queued*, and a slow
    // handler holds the next frame in the queue exactly as long either way.
    this.noteInboundDrained();
    return this.onMessage(signal.message);
  }

  private onWebsocketClientInvalid(signal: WebsocketClientInvalid): void | Promise<void> {
    return this.onInvalidMessage(signal.error);
  }

  private onWebsocketClientConnected(): void | Promise<void> {
    return this.onConnected();
  }

  private onWebsocketClientDisconnected(signal: WebsocketClientDisconnected): void | Promise<void> {
    return this.onDisconnected(signal.cause);
  }

  /* ----------------------- BrokerActor plumbing ------------------ */

  protected configKey(): string {
    return ConfigKeys.io.broker.websocket.root;
  }
  protected builtInDefaultOptions(): Partial<WebsocketClientOptionsType<TOut, TIn>> {
    return {};
  }
  protected requiredOptions(): ReadonlyArray<keyof WebsocketClientOptionsType<TOut, TIn>> {
    return ['url'];
  }
  protected override optionsValidator(): WebsocketClientOptionsValidator<TOut, TIn> {
    return new WebsocketClientOptionsValidator<TOut, TIn>();
  }
  protected endpointLabel(): string {
    return this.options.url ?? '<unknown>';
  }

  protected readOptionsFromConfig(config: Config): Partial<WebsocketClientOptionsType<TOut, TIn>> {
    // The reader never touches `codec`, the one field the type parameters
    // shape, so its answer fits whatever this client sends and receives.
    return readWebsocketClientOptionsFromConfig(config) as Partial<WebsocketClientOptionsType<TOut, TIn>>;
  }

  protected override retiredLeaves(): RetiredLeaves {
    return RETIRED_WEBSOCKET_CLIENT_LEAVES;
  }

  protected override idleTimeoutMs(): number | undefined {
    return this.options.idleTimeoutMs;
  }
  protected override connectTimeoutMs(): number | undefined {
    return this.options.connectTimeoutMs;
  }

  /**
   * Route an elapsed read-idle deadline through the same door a `close` event
   * uses, so `onDisconnected` fires and the keepalive timer stops whether
   * the drop was observed or merely deduced.  The explicit `close()` is the difference
   * between the two: after a `close` event the socket is already gone, while
   * an idle timeout fires on one that is still nominally open — and on the
   * connection this feature exists for, still holding a TCP socket to a peer
   * that is not there.
   */
  protected override handleIdleTimeout(cause: Error): void {
    // Captured before the close, because a runtime that answers it
    // synchronously runs the `close` listener — and that nulls the field.
    const socket = this.socket;
    if (socket) {
      try {
        socket.close();
      } catch {
        /* ignore */
      }
    }
    this.onSocketDown(cause, socket);
  }

  /**
   * Fail the in-flight handshake the base class has given up on.
   *
   * `close()` on a socket that never opened does not reliably raise `error`
   * on every runtime, so the pending promise is rejected directly and the
   * socket closed alongside it — otherwise the deadline would fire, the
   * handshake would stay pending, and the reconnect cycle would never start.
   */
  protected override abortConnectAttempt(cause: Error): void {
    this.connectAbort?.(cause);
  }

  /**
   * Ask the socket for `ArrayBuffer` binary payloads instead of taking the
   * runtime's default.
   *
   * The defaults disagree, and the disagreement was silently losing traffic:
   * measured over a real connection, Bun 1.4.0 hands the `message` listener a
   * `Buffer`, while Node 26.7.0 and Deno 2.6.8 hand it a **`Blob`**.  A `Blob`
   * carries `size`, not `byteLength`, and is neither `ArrayBuffer` nor
   * `Uint8Array` nor an array, so it matched no branch of
   * {@link normalizeInbound} — every binary frame was dropped as
   * "unrecognised" on those two runtimes, at any size, and `maxFrameBytes`
   * never saw it either, which quietly reopened #750 for binary frames.
   *
   * The alternative fix — teaching `normalizeInbound` about `Blob` — was
   * rejected, and the reason is the `await` it needs.  `Blob` yields its bytes
   * only through `arrayBuffer()`, so `handleInbound` would have to resume on a
   * later microtask, and two things break there.  Frame **order** stops being
   * guaranteed: `handleInbound` is called straight from the socket's event
   * listener, and today the `self.tell` per frame happens in arrival order by
   * construction; behind a promise it happens in resolution order, which is
   * not specified to match.  And the `maxFrameBytes` check moves behind that
   * microtask, so a peer's *next* oversize frame is already in flight before
   * the close for the first is issued — the precise property #750 exists to
   * provide.  (`Blob.size` would keep the size check synchronous, but the
   * decode still could not be, so the ordering problem stands.)  Setting
   * `binaryType` costs one assignment at dial time and keeps the whole inbound
   * path synchronous, so that is the mechanism, and `normalizeInbound` stays
   * `Blob`-free on purpose.
   *
   * Set here rather than in {@link websocketClientConstructor} because this is
   * the code whose correctness depends on it: `WebsocketClientConstructor` is
   * an exported seam, and a custom one — or the test override — would
   * otherwise reintroduce the defect from outside this file.  Guarded, since a
   * hand-rolled `WebsocketLike` may define the property as read-only or not at
   * all; the value is advisory and a socket that ignores it lands on the
   * unrecognised-frame path, which now says so once and names the shape.
   */
  private requestArrayBufferPayloads(ws: WebsocketLike): void {
    try {
      ws.binaryType = 'arraybuffer';
    } catch {
      /* socket does not offer it */
    }
  }

  /**
   * Start the keepalive timer for a freshly opened socket — or, when the
   * configured interval has nothing it could send, say so once and start
   * nothing.
   *
   * `pingIntervalMs` used to arm `setInterval(() => ws.ping?.())`
   * unconditionally, and `ping()` is not part of the WHATWG `WebSocket`
   * interface.  Measured on this repository's supported runtimes it exists on
   * Bun and on neither Node nor Deno, so on two of the three the optional call
   * plus the empty `catch` made the timer a guaranteed no-op: a documented
   * mitigation putting zero bytes on the wire and saying nothing about it,
   * while a blackholed connection stayed `connected` and every send went
   * nowhere (#751).  **A timer that provably cannot send is worse than no
   * timer**, because it is the thing that persuades an operator the connection
   * is being kept warm — hence the refusal to arm one, and the warning in its
   * place.
   *
   * Whether {@link keepAliveFrame} is overridden is read off the prototype
   * rather than probed by calling it.  A probe cannot tell "this class has no
   * keepalive" from "the application has nothing to say right now", and those
   * want opposite answers here; the identity comparison asks the question that
   * is actually being asked, with no side effect and no speculative frame.
   */
  private armKeepAlive(ws: WebsocketLike): void {
    const intervalMs = this.options.pingIntervalMs;
    if (!intervalMs || intervalMs <= 0) return;
    const hasApplicationFrame = this.keepAliveFrame !== WebsocketClientActor.prototype.keepAliveFrame;
    const hasNativePing = typeof ws.ping === 'function';
    if (!hasApplicationFrame && !hasNativePing) {
      this.warnKeepAliveUnsendable(intervalMs);
      return;
    }
    this.keepAliveTimer = setInterval(() => this.sendKeepAlive(ws), intervalMs);
  }

  /**
   * One keepalive tick: the application's frame when there is one, otherwise
   * the runtime's native control frame — on the socket it was armed for, and
   * only while that socket is the live one.
   *
   * The order is the point.  An application frame is the only kind a proxy
   * that inspects payload can see, and the only kind a peer's own
   * application-level read deadline counts; `ping()` emits a protocol control
   * frame, which is a different thing and is not delivered to the peer's
   * `message` listener on any supported runtime.  It stays as the fallback
   * rather than being dropped, so a tick on which the hook has nothing to say
   * does not silently become no traffic at all on the one runtime that can
   * still send something.
   *
   * **The frame goes straight to `ws.send`, never through {@link sendRaw}**,
   * and the guard above it is the other half of the same decision (#1514).
   * `sendRaw` is `enqueueOutbound`, which is the *application's* resend
   * buffer: a bounded, FIFO-evicting queue of messages to replay on the next
   * connection.  A heartbeat fails both of that buffer's premises.  It is
   * addressed to one socket, so replaying it onto the next one sends a
   * keepalive for a connection that no longer exists, against a period that
   * already elapsed; and it competes for a bounded slot, so on a full buffer
   * it evicts an application message to make room for itself.
   *
   * The window where that happens is narrow but real, and nothing else
   * closes it.  Every teardown path clears this timer — except
   * `handleConnectionLost`, which `BrokerActor` reaches when a
   * `dispatchOutgoing` throws: it flips the state to `disconnected` and
   * schedules a reconnect *without* running `disconnectImplementation`, so
   * for the length of the backoff the actor is offline while still holding a
   * live socket handle and a live keepalive timer.  Measured with
   * `outboundBuffer: 1`: four evictions in one backoff window, the
   * application's own message lost, and a stale `heartbeat` as the first
   * frame on the replacement socket.  With `reconnect: false` there is no
   * backoff to end it and the timer buffers forever.
   *
   * A refused send is swallowed rather than reported, for the same reason a
   * refused `ping()` is: a keepalive stops a proxy *closing* an idle
   * connection, and it is `idleTimeoutMs` — not this timer — that concludes
   * a connection is gone.  Routing the failure into `handleConnectionLost`
   * instead would hand a keepalive the power to tear down a connection that
   * the application is still using successfully.
   */
  private sendKeepAlive(ws: WebsocketLike): void {
    if (this.connectionState !== 'connected' || ws !== this.socket) return;
    const frame = this.keepAliveFrame();
    if (frame !== null) {
      try {
        ws.send(frame.data);
      } catch {
        /* ignore — see above */
      }
      return;
    }
    // A socket that refuses a ping is not a reason to drop a connection that
    // is otherwise working — but unlike before, this catch can no longer be
    // hiding a method that was never there: `armKeepAlive` checked.
    try {
      ws.ping?.();
    } catch {
      /* ignore */
    }
  }

  /**
   * Report a configured `pingIntervalMs` that cannot put anything on the wire.
   *
   * Written as an instruction rather than a diagnosis: the operator who set
   * the interval wanted a keepalive, and both ways to actually get one belong
   * in the line that tells them they have not.  {@link idleTimeoutMs} is named
   * alongside because it answers the failure the keepalive was reached for —
   * a keepalive stops a proxy *closing* an idle connection, and only the read
   * deadline notices one that was dropped anyway.
   */
  private warnKeepAliveUnsendable(intervalMs: number): void {
    if (this.keepAliveWarned) return;
    this.keepAliveWarned = true;
    this.log.warn(
      `WebsocketClientActor: pingIntervalMs is set (${intervalMs} ms) on `
        + `${this.redactedEndpointLabel()}, but nothing can be sent — this runtime's WebSocket has `
        + 'no ping() and keepAliveFrame() is not overridden, so no keepalive timer was started. '
        + 'Override keepAliveFrame() to supply an application-level frame, and set idleTimeoutMs so '
        + 'a connection dropped anyway is still detected.',
    );
  }

  protected async connectImplementation(): Promise<void> {
    const ctor = await websocketClientConstructor.get();
    const ws = ctor.create(this.options.url!, {
      protocols: this.options.protocols,
    });
    this.requestArrayBufferPayloads(ws);
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      this.connectAbort = (cause: Error): void => {
        if (settled) return;
        settled = true;
        this.connectAbort = null;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(cause);
      };
      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        this.connectAbort = null;
        this.socket = ws;
        this.unrecognisedFrameWarned = false;
        ws.addEventListener('message', (ev: { data: unknown }) => this.handleInbound(ev.data, ws));
        // Both listeners name the socket they speak for: a runtime is free
        // to deliver either one after this socket has been replaced.
        ws.addEventListener('close', () => this.onSocketDown(new Error('websocket closed'), ws));
        ws.addEventListener('error', () => this.onSocketDown(new Error('websocket error'), ws));
        this.armKeepAlive(ws);
        this.armInboundFlowControl(ws);
        this.self.tell(websocketClientConnected());
        resolve();
      });
      ws.addEventListener('error', () => {
        if (settled) return;
        settled = true;
        this.connectAbort = null;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new Error('websocket connect error'));
      });
    });
  }

  protected async disconnectImplementation(): Promise<void> {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    const sock = this.socket;
    this.socket = null;
    if (sock) {
      try {
        sock.close();
      } catch {
        /* ignore */
      }
    }
  }

  protected async dispatchOutgoing(env: OutboundEnvelope<WebsocketFrame>): Promise<void> {
    if (!this.socket) throw new Error('WebsocketClientActor: not open');
    this.socket.send(env.payload.data);
  }

  /* ----------------------- inbound ------------------------------- */

  /**
   * One connection went down — from an observed `close`/`error`, from an
   * elapsed read deadline, or from our own oversize close.
   *
   * `ws` is the socket the report is *about*, and it is the whole of the
   * guard.  `this.socket !== null` alone answers "is some connection up",
   * which is a different question and gave the wrong answer for a late event
   * from a **superseded** socket (#1514).  Against a blackholed peer — the
   * deployment `idleTimeoutMs` was built for (#753) — the client's own
   * `close()` cannot complete its handshake, so the runtime's close/error
   * arrives whenever TCP gives up, which can be after the reconnect has
   * already succeeded.  The same window opens without any deadline, because
   * a real `WebSocket` fires `error` *and then* `close` for one drop and a
   * short backoff fits between them.  Either way the old guard read the
   * stale event as the current connection dropping: a second
   * `onDisconnected` for a healthy connection, the working socket closed,
   * and a third dial.
   *
   * A `null` `ws` is therefore not "unknown, proceed anyway" but "the
   * connection this call was about is already gone", which is the same
   * early return — `handleIdleTimeout` reaches it when its own `close()`
   * fired the listener synchronously.
   */
  private onSocketDown(cause: Error, ws: WebsocketLike | null): void {
    if (!this.socket) return; // already handled this connection's drop
    if (ws !== this.socket) return; // a superseded socket's event, not ours
    this.socket = null;
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    this.settleInboundPause();
    this.self.tell(websocketClientDisconnected(cause));
    // Trigger BrokerActor's reconnect cycle.
    this.handleConnectionLost(cause);
  }

  /**
   * An inbound frame breached `maxFrameBytes`: close with 1009 and enter the
   * reconnect cycle.
   *
   * Closing rather than dropping is the *whole* of the protection available
   * here, and it is worth being precise about what it does and does not buy.
   * It buys nothing against the first frame — by the time this runs the
   * runtime has already reassembled the payload on the heap, and no supported
   * runtime's native `WebSocket` accepts a payload limit that would have
   * stopped it (measured; see {@link websocketClientConstructor}).  What it
   * buys is that the allocation is not *repeatable* on this connection: the
   * previous bare `return` left the socket open, so a hostile peer could spend
   * the same heap again, once per frame, for as long as it cared to — and
   * emit one warning line per attempt with it (#750).  A peer that wants
   * another round now has to accept a full reconnect first — and only that: a
   * connect that succeeds resets the reconnect backoff and counts as a success
   * for a circuit breaker, so neither slows a peer that accepts every connect
   * and then sends an oversize frame: the client is back on it every
   * `initialDelayMs` or so.  Throttling that connect-then-drop pattern is a
   * separate question from either mechanism.
   *
   * Routed through {@link onSocketDown} rather than `handleConnectionLost`
   * directly because the close is *ours*: the peer need not answer it, so
   * nothing else would clear `keepAliveTimer`, null `this.socket`, or emit
   * `websocketClientDisconnected`.  Calling `handleConnectionLost` bare would
   * start a reconnect while the old handle and its keepalive timer were
   * still live.
   */
  private rejectOversizeFrame(cap: number): void {
    // A label, not the configured URL: whatever the URL carries would
    // otherwise be replayed into the log at a peer's prompting.  The close
    // below bounds that to one line per dial rather than one per frame, which
    // is why #592's latch clause was never needed — but the redaction still
    // stands, because the peer still chooses how many dials it provokes.
    // `redactedUrlLabel` drops the query string as well as the userinfo — a
    // WebSocket endpoint is commonly authenticated with a `?token=…` — while
    // keeping the path, which is what tells two connections to the same host
    // apart (#592).
    const endpoint = redactedUrlLabel(this.options.url ?? '<unknown>');
    this.log.warn(`WebsocketClientActor: oversize inbound frame (> ${cap} bytes) from ${endpoint} — closing with 1009`);
    // 1009 is RFC 6455 "Message Too Big".  Order matters, and not the way it
    // first looks: `onSocketDown` ignores every call after the first (it nulls
    // `this.socket` as its guard), and `close()` makes the runtime fire our own
    // `close` listener, which calls it with the generic 'websocket closed'.
    // Closing first therefore left the cause a race the runtime decides —
    // measured on the `engines` floor, Bun 1.3.0 delivered 'websocket closed'
    // where 1.4.0 delivered this one, so an operator on the floor lost the
    // sentence saying *why* the connection went. Recording the specific cause
    // before the close settles it everywhere; the socket is captured first
    // because `onSocketDown` clears the field.
    const socket = this.socket;
    this.onSocketDown(new Error('oversize inbound frame'), socket);
    try {
      socket?.close(1009, 'message too big');
    } catch {
      /* ignore */
    }
  }

  /**
   * Report a payload {@link normalizeInbound} could not turn into a frame —
   * once per connection, naming the shape.
   *
   * Both halves are the lesson of the `Blob` regression this method was
   * written for.  **Naming the shape**, because the old line said only
   * "unrecognised inbound frame type" and that is unactionable: it is the same
   * sentence whether the socket handed us a `Blob`, a `MessageEvent` nobody
   * unwrapped, or a number, and the answer differs in each case.  **Latching**,
   * because the volume is the peer's to choose: a frame per line is the
   * unbounded, remote-driven log #750 closed for the oversize path, and the
   * reason a `Blob` survived unnoticed is that it looked like ordinary noise
   * repeated forever.  Unlike an oversize frame this does not close the
   * connection: an unrecognised shape is far more often our own end
   * misconfigured — it was, here — and the payload is released immediately, so
   * it is not the repeatable allocation that made closing right in #750.
   *
   * The label is a constructor name, not the payload, and it is length-capped:
   * nothing about the value itself reaches the log.
   */
  private warnUnrecognisedFrame(data: unknown): void {
    if (this.unrecognisedFrameWarned) return;
    this.unrecognisedFrameWarned = true;
    this.log.warn(
      `WebsocketClientActor: unrecognised inbound frame type (${inboundShapeLabel(data)}) — dropped; `
        + 'further occurrences on this connection are not logged',
    );
  }

  /**
   * One inbound payload from `ws`, or nothing at all when `ws` is no longer
   * the connection.
   *
   * The third listener on a socket needs the same guard the `close` and
   * `error` ones got (#1514), and here every consequence of missing it lands
   * on a *different* connection.  Nothing removes a superseded socket's
   * listeners, so a frame the runtime had already buffered still arrives —
   * after the actor has told the application that connection is gone.
   * Acting on it would deliver a message out of order with its own
   * `onDisconnected`, refresh the *live* connection's read deadline with
   * traffic that is not its own — the one thing `idleTimeoutMs` must never
   * do (#753) — and, for an oversize frame, close whichever socket
   * `this.socket` currently is.  Measured before the guard: a 2 MiB frame on
   * a superseded socket closed the healthy connection and dialled a third.
   */
  private handleInbound(data: unknown, ws: WebsocketLike): void {
    if (ws !== this.socket) return; // a superseded socket's frame, not ours
    // First, before every reason this frame might be rejected: an
    // unrecognised, oversize or undecodable frame is still the peer speaking,
    // and the read-idle deadline asks whether it is there, not whether it is
    // behaving (#753).
    this.noteInboundActivity();
    const frame = normalizeInbound(data);
    if (!frame) {
      this.warnUnrecognisedFrame(data);
      return;
    }
    const cap = this.options.maxFrameBytes ?? DEFAULT_WEBSOCKET_MAX_FRAME_BYTES;
    if (frameByteLength(frame) > cap) {
      this.rejectOversizeFrame(cap);
      return;
    }
    let decoded: TIn;
    try {
      decoded = this.codec().decode(frame);
    } catch (err) {
      const decodeError = err instanceof WebsocketDecodeError ? err : new WebsocketDecodeError(String(err), frame);
      const policy = this.options.onInvalidMessage ?? 'drop';
      if (policy === 'hook') {
        this.self.tell(websocketClientInvalid(decodeError));
      } else if (policy === 'disconnect') {
        this.log.warn(`WebsocketClientActor: invalid inbound message — disconnecting: ${decodeError.message}`);
        try {
          this.socket?.close(1003, 'unsupported data');
        } catch {
          /* ignore */
        }
      } else {
        this.log.warn(`WebsocketClientActor: invalid inbound message — dropped: ${decodeError.message}`);
      }
      return;
    }
    this.self.tell(websocketClientInbound(decoded));
    this.noteInboundQueued();
  }

  /* ----------------------- inbound flow control ------------------ */

  /**
   * Decide, once per connection, whether the high-water mark can be
   * enforced on this socket — and say so when it cannot.
   *
   * The probe is on the socket rather than on the runtime name, the same
   * way {@link armKeepAlive} asks for `ping`: a hand-rolled `WebsocketLike`
   * may offer the pair on any runtime, and a future Node may grow it.
   * Measured today: Bun 1.4.2 has `pause`/`resume`/`isPaused`, Node 26.7
   * and Deno 2.6.8 have none.  A mark that cannot be enforced is worse
   * than none, because it is the thing that persuades an operator the
   * inbound side is bounded — hence the warning rather than silence.
   */
  private armInboundFlowControl(ws: WebsocketLike): void {
    this.inboundPending = 0;
    this.inboundPaused = false;
    if (this.options.inboundHighWaterMark === undefined) return;
    if (typeof ws.pause === 'function' && typeof ws.resume === 'function') return;
    if (this.inboundFlowControlWarned) return;
    this.inboundFlowControlWarned = true;
    this.log.warn(
      `WebsocketClientActor: inboundHighWaterMark is set (${this.options.inboundHighWaterMark}) on `
        + `${this.redactedEndpointLabel()}, but this runtime's WebSocket has no pause()/resume() — the `
        + 'socket cannot be paused, so inbound frames are handed on as they arrive, as before. '
        + 'Bun 1.4.1+ supports it; Node and Deno do not.',
    );
  }

  /** A decoded frame entered the mailbox; pause the socket at the high-water mark. */
  private noteInboundQueued(): void {
    this.inboundPending += 1;
    const high = this.options.inboundHighWaterMark;
    if (high === undefined || this.inboundPaused || this.inboundPending < high) return;
    const socket = this.socket;
    if (socket === null || typeof socket.pause !== 'function') return;
    try {
      socket.pause();
    } catch {
      return;
    }
    this.inboundPaused = true;
    this.inboundPausedSince = performance.now();
  }

  /** A decoded frame left the mailbox; resume a paused socket at the low-water mark. */
  private noteInboundDrained(): void {
    if (this.inboundPending > 0) this.inboundPending -= 1;
    if (!this.inboundPaused) return;
    const high = this.options.inboundHighWaterMark ?? 0;
    const low = this.options.inboundLowWaterMark ?? Math.floor(high / DEFAULT_WEBSOCKET_INBOUND_LOW_WATER_MARK_DIVISOR);
    if (this.inboundPending > low) return;
    const socket = this.socket;
    if (socket !== null && typeof socket.resume === 'function') {
      try {
        socket.resume();
      } catch {
        /* the connection is going; settle below anyway */
      }
    }
    this.settleInboundPause();
  }

  /**
   * Close out a pause: book the time it lasted and clear the flag.  Called
   * on resume and when the connection goes while paused, so a socket that
   * dropped mid-pause is not counted as paused forever.
   */
  private settleInboundPause(): void {
    if (!this.inboundPaused) return;
    this.inboundPaused = false;
    const pausedSeconds = (performance.now() - this.inboundPausedSince) / 1000;
    metricsOf(this.system)
      .counter(
        'websocket_client_inbound_paused_seconds_total',
        {},
        { help: 'Cumulative seconds a WebSocket client socket spent paused by its inbound high-water mark.' },
      )
      .inc(pausedSeconds);
  }
}

/* ----------------------------- HOCON reader ----------------------------- */

/**
 * The camelCase spellings the WebSocket client's own leaves had before #1443,
 * mapped to the leaves that replaced them — see `BrokerActor.retiredLeaves`.
 * `maxFrameBytes` is the inbound frame cap the docs tell a semi-trusted
 * deployment to lower; its old spelling, ignored, would have restored the
 * default with nothing said.
 */
const RETIRED_WEBSOCKET_CLIENT_LEAVES: RetiredLeaves = {
  pingIntervalMs: 'ping-interval',
  maxFrameBytes: 'max-frame-bytes',
  idleTimeoutMs: 'idle-timeout',
  connectTimeoutMs: 'connect-timeout',
};

/**
 * Read the `actor-ts.io.broker.websocket` block off the system config, at the
 * full paths `keys` holds; the reconnect / breaker / buffer leaves are
 * `BrokerActor`'s.  An unset leaf is omitted.  The three intervals are
 * durations and `max-frame-bytes` a size.
 *
 * The *server* side spells its own policy `actor-ts.http.websocket
 * .on-invalid-message` and offers `close | drop | hook`; this is the client's,
 * and its third arm is `disconnect`.  The value lists are not interchangeable —
 * `WebsocketClientOptionsValidator` is what says so.  `codec` is a pair of
 * functions and has no leaf.
 */
export function readWebsocketClientOptionsFromConfig(
  config: Config,
  keys: typeof ConfigKeys.io.broker.websocket = ConfigKeys.io.broker.websocket,
): Partial<WebsocketClientOptionsType> {
  const out: { -readonly [K in keyof WebsocketClientOptionsType]?: WebsocketClientOptionsType[K] } = {};
  if (config.hasPath(keys.url)) out.url = config.getString(keys.url);
  if (config.hasPath(keys.protocols)) out.protocols = config.getStringList(keys.protocols);
  if (config.hasPath(keys.pingInterval)) out.pingIntervalMs = config.getDuration(keys.pingInterval);
  if (config.hasPath(keys.maxFrameBytes)) out.maxFrameBytes = config.getBytes(keys.maxFrameBytes);
  if (config.hasPath(keys.onInvalidMessage)) {
    out.onInvalidMessage = config.getString(keys.onInvalidMessage) as WebsocketClientOptionsType['onInvalidMessage'];
  }
  if (config.hasPath(keys.idleTimeout)) out.idleTimeoutMs = config.getDuration(keys.idleTimeout);
  if (config.hasPath(keys.connectTimeout)) out.connectTimeoutMs = config.getDuration(keys.connectTimeout);
  if (config.hasPath(keys.inboundHighWaterMark)) out.inboundHighWaterMark = config.getInt(keys.inboundHighWaterMark);
  if (config.hasPath(keys.inboundLowWaterMark)) out.inboundLowWaterMark = config.getInt(keys.inboundLowWaterMark);
  return out;
}
