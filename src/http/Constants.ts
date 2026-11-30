/**
 * Tuned values shared inside the HTTP subsystem that are not the built-in
 * default of a single options field (those live in the matching
 * `XOptions.ts`).
 *
 * This module imports nothing, so it can never close an import cycle.
 */

/**
 * Largest request body every shipped backend accepts before answering 413.
 *
 * It lives here rather than in `ExpressBackendOptions.ts` / `HonoBackendOptions.ts`
 * because it is the default of *three* backends, only two of which have an
 * options family — co-locating it would mean writing the number down three
 * times, which is how the caps drifted apart in the first place (#357): Express
 * and Hono each hardcoded 10 MiB while Fastify was left on its own 1 MiB
 * default, a 10x difference that changed with the backend rather than with
 * anything the application asked for.
 *
 * 1 MiB, i.e. the stricter of the two, because this is the number that applies
 * when nobody chose one: an unconfigured server should refuse a payload it has
 * no reason to expect, and raising the cap where a real upload endpoint needs
 * it is a deliberate, local act (`withMaxBodyBytes`, or Fastify's `bodyLimit`).
 * Raising the default backend to 10 MiB instead would have widened the
 * accept-anything window for every application that never made a choice.
 */
export const DEFAULT_HTTP_MAX_BODY_BYTES = 1024 * 1024;

/**
 * Default cap on a single inbound WebSocket frame — 1 MiB.
 *
 * **Why this exists (security):** a malicious or compromised peer can send
 * arbitrarily-large frames.  Without a cap, a stalled downstream consumer plus
 * one 100-MiB frame exhausts the process.  The cap is enforced on the raw
 * frame *before* the codec decodes it.
 *
 * It lives here rather than in one options file because it is the fallback of
 * *two* separate options families — the server-side route policy
 * (`WebsocketPolicy`) and the client (`WebsocketClientOptions`).  No single
 * `XOptions.ts` owns both readers, and writing the number down per reader is
 * what let the transport side drift open in the first place.
 *
 * What a *server* backend hands its runtime as the transport frame limit is
 * derived from the routes it registered, not from this constant:
 * `transportFrameCapOf` takes the widest cap any of them resolved to, so a
 * route or a HOCON setting that moves `maxFrameBytes` moves the buffering
 * window with it (#373).  This number is where that resolution starts when
 * nothing else says otherwise, and `transportFrameCapOf`'s own fallback for a
 * server with no WebSocket routes.
 *
 * **On the client that second sentence does not hold, and the paragraph above
 * has to be read narrowly there.**  `WebsocketClientActor` dials through the
 * runtime's native `WebSocket`, which on every supported runtime ignores a
 * payload limit passed to its constructor (measured — see
 * `WebsocketConstructor.ts`).  So there is no client transport cap to move:
 * the peer's frame is buffered in full at whatever ceiling the runtime's own
 * receiver imposes, and `maxFrameBytes` decides only what happens next.  What
 * it delivers there is that the decoder and the mailbox never see the payload,
 * and that the connection is closed with 1009 so the peer cannot spend the
 * heap twice on one socket (#750) — not the "exhausts the process" protection
 * the first paragraph promises, which is a server-side property.
 */
export const DEFAULT_WEBSOCKET_MAX_FRAME_BYTES = 1 * 1024 * 1024;

/**
 * Default cap on how many inbound frames the pre-attach buffer holds — 256.
 *
 * **Why this exists (security, #717):** between an upgrade completing and the
 * connection actor attaching its listeners, every arriving frame is held in
 * `bufferWebsocketEvents`' array.  That array is drained by `setListeners` and
 * by nothing else, so a socket whose actor never spawns — a hub that was
 * stopped, one whose queue the accept never survived — turns an attacker's
 * frame stream into heap growth with no ceiling at all.  The per-frame
 * `maxFrameBytes` check lives in the actor that has not spawned yet and cannot
 * bound the aggregate.
 *
 * 256 rather than a handful because the window is two mailbox hops wide, so a
 * legitimate client sends nothing or a greeting into it and the cap has to be
 * generous enough that no ordinary burst ever meets it; and rather than
 * thousands because past a couple of hundred frames the peer is no longer
 * talking to a connection it expects to be listening.
 *
 * It lives here rather than in `WebsocketPolicy.ts` for the same reason
 * {@link DEFAULT_WEBSOCKET_MAX_FRAME_BYTES} does: two readers, and neither is
 * subordinate to the other.  The route policy defaults to it, and
 * `websocketPackageAdapter` falls back to it for an adapter built without a
 * policy at all — a backend or a test that constructs one directly still gets
 * a bounded buffer rather than the unbounded one this replaces.
 */
export const DEFAULT_WEBSOCKET_MAX_PRE_ATTACH_FRAMES = 256;

/**
 * Default cap on the bytes the pre-attach buffer holds — 4 MiB.
 *
 * The byte half of {@link DEFAULT_WEBSOCKET_MAX_PRE_ATTACH_FRAMES}: a count
 * alone bounds nothing when each frame may be a megabyte.
 *
 * 4 MiB is four times the default `maxFrameBytes`, so a route on defaults may
 * buffer several maximum-size frames before the connection is refused, and it
 * matches the outbound `maxBufferedBytes` default so both directions of one
 * connection cost the same worst case.  A route that raises `maxFrameBytes`
 * above this should raise this with it — the *first* frame is admitted
 * whatever its size (a single frame is already bounded by the transport's own
 * payload limit, which is derived from `maxFrameBytes`), so a lone oversized
 * greeting still works, but the second one meets the cap.
 */
export const DEFAULT_WEBSOCKET_MAX_PRE_ATTACH_BYTES = 4 * 1024 * 1024;

/**
 * Bytes a streamed static response reads per `pull` — 64 KiB.
 *
 * Not an option: it is the memory a streamed download costs, and the point of
 * streaming is that the number does not scale with the file.  Two chunks are
 * live at once (the queued one plus the one being read), so this is the whole
 * per-response cost regardless of whether the file is 1 MiB or 100 GiB.
 *
 * 64 KiB rather than something larger because it is already well past the
 * point where syscall overhead matters for sequential reads, and rather than
 * something smaller because a 4 KiB chunk turns a 1 GiB download into 262 144
 * round trips through the stream queue.  It lives here rather than in
 * `StaticFilesOptions.ts` because it is not the default of any options field —
 * `streamThreshold` decides *whether* a body streams; this decides how the
 * bytes are fetched once it does.
 */
export const STATIC_FILE_READ_CHUNK_BYTES = 64 * 1024;

/**
 * Longest constructor name `WebsocketClientActor` puts in the line that reports
 * an inbound payload it could not turn into a frame — 32 characters.
 *
 * The line names the *shape* (`Blob`, `MessageEvent`, `Number`) and never the
 * value, because it is written from a path a peer triggers.  A constructor name
 * is not peer-supplied on any supported runtime, but the socket behind the
 * actor is a replaceable seam, so the length is bounded rather than trusted.
 * 32 clears every name the three runtimes produce with room to spare, and a
 * name longer than that is not a diagnostic anyway.
 */
export const MAXIMUM_INBOUND_SHAPE_LABEL_LENGTH = 32;

/**
 * Longest `Access-Control-Allow-Headers` value a synthesised preflight echoes
 * back when the route configured none of its own — 1024 characters.
 *
 * That value is assembled from client-supplied bytes, so it is bounded as well
 * as filtered: without a cap a preflight carrying a header-sized
 * `Access-Control-Request-Headers` is answered with an equally large response
 * header, which is a small request buying a large one.  1024 is far past any
 * honest preflight — a browser lists the handful of non-simple headers the
 * `fetch` call actually set — while still being a cap rather than a limit
 * nobody hits.
 *
 * The budget is spent in whole header names: a name that does not fit is
 * dropped rather than cut, because half of `authorization` is not a name a
 * browser can do anything with, and truncation is how a length cap turns a
 * well-formed list into a malformed one.
 *
 * It lives here rather than in `CorsOptions.ts` because it is not the default
 * of any options field — `allowedHeaders` decides *whether* the request's own
 * names are echoed; this decides how much of them fits once they are.
 */
export const MAXIMUM_ECHOED_CORS_HEADERS_LENGTH = 1024;

/**
 * The interface `ActorSystem.http(port)` binds when the caller names none —
 * loopback.
 *
 * It was `0.0.0.0` until #1408, which made the shortest form of the shortcut
 * the one that published the server on every interface: a reader who wanted
 * that had no way to tell they were getting it, and a reader who did not want
 * it had to know to ask.  Defaults decide what happens when nobody thought
 * about it, and "reachable from the whole network" is not that answer.
 *
 * Only the *shortcut* defaults.  `newServerAt(host, port)` still takes the
 * host as a required argument, because a call that names the interface is
 * already saying what it means.
 */
export const DEFAULT_HTTP_BIND_HOST = '127.0.0.1';

/**
 * The shortest `max-age`, in seconds, that `actor-ts.http.hsts.max-age` may
 * set: one day.  A pin shorter than that has lapsed before a visitor comes
 * back the next day, so a file that set it would switch HSTS off in all but
 * name — and `0` switches it off outright (RFC 6797 §6.1.1).  A day still
 * leaves every stage of hstspreload.org's ramp-up from one week on to the
 * file; its five-minute first stage, the one meant for backing out quickly,
 * is a decision for code (`withMaxAge(300)`), as is any value below this.
 */
export const MINIMUM_CONFIGURED_HSTS_MAX_AGE_SECONDS = 86_400;

/**
 * The first Deno whose `node:http` applies `keepAliveTimeout` and
 * `requestTimeout` (#1793).  Measured under `idle-timeout = 600ms` and
 * `request-timeout = 2s`: deno 2.6.8, 2.7.0, 2.7.7, 2.7.11 and 2.7.12 held an
 * idle keep-alive connection open past 4 s and a stalled body past 40 s;
 * 2.7.13, 2.7.14, 2.8.0 and 2.9.8 closed the first at 1.6 s and the second at
 * 30 s — Node's sweep, answered `400` on 2.7.13 and `408` from 2.8.0 on.  The
 * same release first builds `node:http2`'s `createSecureServer`, and its
 * HTTP/1.1 fallback holds both too.  Below it both are reported not in effect.
 */
export const DENO_NODE_HTTP_TIMEOUTS_SINCE = '2.7.13';

/**
 * How long `unbind()` lets requests in flight finish before it forces their
 * connections closed, when neither its caller nor
 * `actor-ts.http.shutdown-grace-period` names a window (#997).
 *
 * Sized against the shutdown pipeline it runs in, not against a convention.
 * The drain is a `service-requests-done` task, and that phase's budget is
 * `default-phase-timeout`, 5 s: a window of 4 s ends with a second left in the
 * phase for the forced close, so a drain that has to force does not also time
 * the phase out.  The phase was already counted in the Kubernetes recipe's
 * arithmetic — four 5 s phases and the 10 s terminator make the 30 s
 * `overall-timeout` — so the default adds nothing to a run's worst case.  It
 * was `0` before, which severed every request in flight on a rolling deploy.
 */
export const DEFAULT_HTTP_SHUTDOWN_GRACE_PERIOD_MS = 4_000;

/**
 * How long an HTTP/2 session with no stream open is held before it is closed
 * when `actor-ts.http.server.idle-timeout` is unset (#1757).
 *
 * Fastify's own `http2SessionTimeout`, so Fastify under Node behaves as it
 * always did; what changes is the other pairs.  Fastify under Bun fired that
 * timer at twice its value and let every PING reset it, so a client pinging
 * held a session with no request on it for as long as it liked, and Hono
 * under Node had no bound at all.  Armed as the framework's own timer, which
 * counts open streams and ignores every other frame, it is one bound on every
 * pair a `node:http2` server backs.  HTTP/1.1 keep-alive keeps each backend's
 * own value: a default for the `idle-timeout` leaf itself would move that too.
 */
export const DEFAULT_HTTP2_SESSION_IDLE_TIMEOUT_MS = 72_000;

/**
 * The largest unread remainder of a streamed request body the server still
 * lets the runtime read and discard after the handler answered, so the
 * keep-alive connection survives (#1868).  Anything larger — or a chunked
 * body, whose remainder is unknown — gets `Connection: close` instead.
 *
 * Measured, not assumed: on Node and on Bun, both under `node:http` and under
 * `Bun.serve`, a response written over an unread body leaves the connection
 * open and the runtime reads the *whole* remainder off it — a 50 MiB upload
 * the handler refused after its headers was received in full.  Only Deno
 * closes on its own.  So a remainder of unbounded size is never drained; a
 * small one is, because a short PUT refused for a stale token should not cost
 * the client a new TCP and TLS handshake.  64 KiB is one initial HTTP/2 stream
 * window and a handful of TCP segments.
 */
export const STREAMED_BODY_DRAIN_LIMIT_BYTES = 64 * 1024;

/**
 * How much more of a streamed request's unread body a lingering close reads
 * and drops after the response, before it destroys the socket (#1868) — and
 * {@link STREAMED_BODY_LINGER_MS}, how long it waits at most.
 *
 * A lingering close exists because closing at once loses the response: a
 * client still writing its body gets a TCP reset, which discards the answer
 * from its receive buffer (measured on Node — the 401 never arrived).  Reading
 * on for a moment lets the client see the response and stop.  Both bounds keep
 * that moment from becoming the drain the close is there to avoid: 1 MiB and
 * 2 s, against the 0.4 MiB a 50 MiB upload actually delivered before the client
 * stopped.
 */
export const STREAMED_BODY_LINGER_BYTES = 1024 * 1024;

/** The time bound of a lingering close — see {@link STREAMED_BODY_LINGER_BYTES}. */
export const STREAMED_BODY_LINGER_MS = 2_000;

/** How often a lingering close checks its bounds — fine enough that neither is overshot by much. */
export const STREAMED_BODY_LINGER_POLL_MS = 25;

/**
 * Most validation issues a 400 from a Standard Schema check lists; the rest
 * are counted in `issuesOmitted`.  A schema over an array reports one issue
 * per bad element, so without a cap the request a client sends would decide
 * how large the error response grows — 50 is more than any form shows and
 * keeps that response small whatever the body held.
 */
export const MAX_VALIDATION_ISSUES = 50;

/**
 * Longest line a multipart parser accepts between a boundary and its line
 * break before the body counts as malformed.  RFC 2046 allows only transport
 * padding there — spaces and tabs — so a real client sends none; the bound
 * keeps a body that never breaks that line from being buffered whole.
 */
export const MULTIPART_MAX_DELIMITER_LINE_BYTES = 256;
