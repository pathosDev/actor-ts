/**
 * Runtime-neutral TCP transport abstraction consumed by `TcpTransport`.
 *
 * Each of Bun / Node.js / Deno exposes TCP with a slightly different API
 * shape (Bun's callback-based `Bun.listen`, Node's EventEmitter-based
 * `node:net`, Deno's async-iterable-based `Deno.listen`).  `TcpBackend`
 * hides the differences so the cluster transport only deals with
 * `TcpSocketLike` values and a small set of callbacks.
 *
 * **TLS:** the `tls` field on listen/connect carries a runtime-neutral
 * shape; each adapter maps it to the corresponding native configuration.
 * Bun and Node share most field names (`cert`, `key`, `ca`,
 * `requestCert`/`requestClientCert`, `rejectUnauthorized`); Deno wraps
 * everything in its `Deno.listenTls` / `Deno.connectTls` shape.
 *
 * Every certificate field carries **the material itself**, never a path to
 * it — no layer here or below reads from disk, and none of the three runtimes
 * accepts a filename in these fields either.  Load it yourself
 * (`readFileSync(path, 'utf8')`, a mounted secret, a KMS fetch) and pass what
 * you loaded.
 */

export type TlsTransportOptionsType = {
  /**
   * Server certificate — PEM contents or DER bytes, not a file path.
   *
   * On a **listener** this is mandatory whenever `tls` is supplied at all, and
   * so is {@link key}: see {@link assertListenerTlsIsCoherent}.  On an
   * outbound dial it is the client certificate, and omitting it is ordinary —
   * that is one-way TLS, where only the server is authenticated.
   */
  readonly cert?: string | Uint8Array;
  /** Private key matching `cert` — PEM contents or DER bytes, not a file path. */
  readonly key?: string | Uint8Array;
  /** Trusted CA bundle — for client-auth validation and peer-cert validation. */
  readonly ca?: string | Uint8Array;
  /**
   * Require clients to present a valid cert signed by `ca` (server-side).
   *
   * **Defaults to `ca !== undefined`**, not to `false`: supplying a trust
   * bundle to a cluster listener has no other purpose than verifying the peers
   * that connect to it.  See {@link requiresClientCertificate}.
   */
  readonly requestClientCert?: boolean;
  /** Reject outbound connections whose cert isn't signed by `ca`.  Default: true. */
  readonly rejectUnauthorized?: boolean;
  /** Override SNI hostname sent on outbound connects. */
  readonly serverName?: string;
};

/**
 * The names a peer's certificate vouches for, normalised across runtimes.
 *
 * Only the identity fields are carried.  Whether the certificate *chains* to
 * the configured `ca` is the TLS stack's job and has already happened by the
 * time anything can read this — `requestClientCert` plus `rejectUnauthorized`
 * mean an untrusted peer never reaches the application at all.  What is left
 * over, and what this exists for, is *which* trusted peer it is.
 */
export type PeerCertificate = {
  /** Subject CN, when the certificate has one. */
  readonly commonName?: string;
  /** `subjectAltName` entries, rendered as `DNS:x` / `IP Address:x` are stripped to bare values. */
  readonly subjectAlternativeNames: readonly string[];
};

/**
 * Minimal socket shape the transport needs.  Adapters wrap their native
 * socket to present this surface.  Per-connection state is NOT stashed on
 * the socket (Bun's `.data` trick is not portable) — the caller keeps its
 * own `WeakMap<TcpSocketLike, State>`.
 */
export interface TcpSocketLike {
  /**
   * Hand `data` to the socket, whole: every adapter keeps what the runtime
   * cannot take yet and writes it once the runtime can, so no write is ever
   * cut short (#931).
   *
   * The answer is the back-pressure signal: `true` while the socket can take
   * more, `false` once it is holding more than its runtime's high-water mark.
   * A `false` loses nothing — the bytes are queued — but a caller that keeps
   * writing grows that queue without bound, so it should wait for
   * {@link TcpSocketHandlers.onDrain} before it writes again.  A socket that
   * has closed answers `false` and drops the bytes: there is nobody left to
   * write them to.
   *
   * Native Bun sockets used to write what the kernel would take and drop the
   * rest, which cut a framed stream mid-frame; Node's and Deno's queued
   * everything and said nothing.  All three now queue and say so.
   */
  write(data: Uint8Array): boolean;
  end(): void;
  /**
   * Abort the connection instead of half-closing it.
   *
   * `end()` sends a FIN and leaves the peer's half open: a peer that never
   * answers keeps the socket — and its file descriptor — alive indefinitely.
   * That is the right shape for an orderly close, and the wrong one for a
   * refusal, where the whole point is that this process stops paying for the
   * connection immediately (#1096).
   *
   * Optional because not every runtime distinguishes the two: `Deno.Conn
   * .close()` already tears down both halves, so {@link DenoTcpBackend}
   * implements this as the same call `end()` makes.  A caller that finds it
   * absent should fall back to `end()` — a half-close is still better than
   * leaking the socket.
   */
  destroy?(): void;
  readonly remoteAddress?: string;
  /**
   * The peer's TLS certificate, or `undefined` when there is none to read —
   * a plaintext socket, one-way TLS, or a runtime that does not expose it.
   *
   * **Read it lazily, never at `onOpen`.**  On Bun the socket's `open`
   * callback fires *before* the TLS handshake completes: `authorized` is
   * still `false` and `getPeerCertificate()` returns nothing.  Node hands
   * over a socket that is already secure, so it would work there and fail
   * only on Bun — the worst kind of difference.  Calling this while
   * handling inbound data is always safe, because encrypted bytes cannot
   * arrive before the handshake that decrypts them.
   *
   * Optional because {@link DenoTcpBackend} has nothing to implement it
   * with: `Deno.TlsConn` exposes no peer certificate, and `handshake()`
   * returns only the negotiated ALPN protocol.
   */
  peerCertificate?(): PeerCertificate | undefined;
}

/**
 * Normalise a Node-style certificate object — which Bun also implements — to
 * {@link PeerCertificate}.  Exported for the adapters and for tests; not part
 * of the transport's own surface.
 *
 * Both runtimes return `subjectaltname` as one comma-separated string with a
 * type prefix per entry (`DNS:node-a, IP Address:10.0.0.7`).  The prefix is
 * dropped: a caller matching an address against these does not care how the
 * name was typed, and keeping it would push that parsing into every consumer.
 */
export function toPeerCertificate(raw: unknown): PeerCertificate | undefined {
  if (raw === null || typeof raw !== 'object') return undefined;
  const certificate = raw as { subject?: { CN?: unknown }; subjectaltname?: unknown };
  // An empty object is how Node reports "no certificate presented".
  if (Object.keys(certificate).length === 0) return undefined;

  const commonName = typeof certificate.subject?.CN === 'string' ? certificate.subject.CN : undefined;
  const subjectAlternativeNames =
    typeof certificate.subjectaltname === 'string'
      ? certificate.subjectaltname
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0)
          .map((entry) => {
            const separator = entry.indexOf(':');
            return separator < 0 ? entry : entry.slice(separator + 1).trim();
          })
      : [];

  if (commonName === undefined && subjectAlternativeNames.length === 0) return undefined;
  return commonName === undefined ? { subjectAlternativeNames } : { commonName, subjectAlternativeNames };
}

export interface TcpSocketHandlers {
  onOpen(sock: TcpSocketLike): void;
  onData(sock: TcpSocketLike, chunk: Uint8Array): void;
  onClose(sock: TcpSocketLike): void;
  onError(sock: TcpSocketLike, err: Error): void;
  /**
   * The socket can take more again, after a {@link TcpSocketLike.write} that
   * answered `false` (#931).  Fired once per such episode, once the adapter
   * has handed the runtime what it was holding, or brought it back under the
   * high-water mark.  Optional: a caller that never writes enough to see
   * back-pressure has nothing to resume.
   */
  onDrain?(sock: TcpSocketLike): void;
}

export interface TcpListener {
  readonly port: number;
  close(): Promise<void> | void;
  /**
   * Serve new handshakes with other TLS material, keeping the connections
   * already open on their session (#1172).  Present only on a TLS listener.
   *
   * How depends on the runtime: Node swaps the server's secure context in
   * place; Bun's `reload` keeps the certificate it was started with and Deno
   * has no swap at all, so those two stop accepting and listen again on the
   * same port — the sockets already accepted are independent of the
   * listening one and stay open, and a dial in the instant between the two is
   * refused and retried like any other failed dial.
   */
  reloadTls?(tls: TlsTransportOptionsType): Promise<void> | void;
}

/**
 * Whether a TLS listener must demand a certificate from the peer connecting to
 * it — the single place the rule lives, so the runtime adapters cannot drift.
 *
 * The cluster `hello` handshake carries no credential of any kind, so on a TLS
 * cluster mTLS *is* the admission control.  This defaulted to `false`, and
 * nothing in the framework, the examples or the docs ever set it to `true`;
 * `rejectUnauthorized` has no effect on a Node/Bun server unless `requestCert`
 * is on, so the documented `{cert, key, ca, rejectUnauthorized: true}` recipe
 * produced server-authenticated TLS only — any client could complete the
 * handshake with no certificate at all and then claim any identity in its
 * `hello` (#565).
 *
 * Deriving it from `ca` rather than demanding a new flag is what makes the
 * existing documented configuration mean what it says it means.  A listener
 * that deliberately wants one-way TLS sets `requestClientCert: false`
 * explicitly, which still wins.
 */
export function requiresClientCertificate(tls: TlsTransportOptionsType): boolean {
  return tls.requestClientCert ?? tls.ca !== undefined;
}

/**
 * The same options with the server credential proven present — what
 * {@link listenerUsesTls} narrows to, so an adapter that is about to bind TLS
 * reads `cert` / `key` without a non-null assertion.
 */
export type CredentialedTlsTransportOptionsType = TlsTransportOptionsType & {
  readonly cert: string | Uint8Array;
  readonly key: string | Uint8Array;
};

/**
 * Whether a field carries usable certificate material.
 *
 * Empty is treated as absent on purpose: an empty string or a zero-length
 * buffer is what a mis-mounted secret or an unset environment variable looks
 * like by the time it arrives here, and calling that "configured" would push
 * the failure down into the TLS stack, where it surfaces as a PEM parse error
 * that says nothing about which field was wrong.
 */
function carriesMaterial(pem: string | Uint8Array | undefined): boolean {
  return pem !== undefined && pem.length > 0;
}

/**
 * Whether a `ca` value holds a certificate at all — the test a trust anchor
 * has to pass wherever one is set.
 *
 * Stricter than {@link carriesMaterial}, which only asks for a non-zero
 * length: whitespace is not a certificate, and neither is a container holding
 * none.  A blank or empty string, a byte array that is empty or holds only
 * whitespace, an empty array, and `null` all hold nothing, and an array holds
 * a certificate when one of its entries does.  The parameter is `unknown`
 * because the values that matter most are the ones the option type rules out
 * — a JavaScript caller's `null`, or an array where the type names a single
 * bundle; `node:tls` and `Bun.serve` both take an array there.
 *
 * A `ca` that fails it is refused wherever it is set — on a listener here
 * ({@link assertListenerTlsIsCoherent}) and by `HttpServerOptionsValidator` —
 * rather than read as unset.
 */
export function holdsCertificate(ca: unknown): boolean {
  if (typeof ca === 'string') return ca.trim() !== '';
  if (ArrayBuffer.isView(ca)) {
    const bytes = new Uint8Array(ca.buffer, ca.byteOffset, ca.byteLength);
    // Space, or tab through carriage return: what a newline-padded or blank
    // secret is made of once it is read as bytes rather than text.
    return bytes.some((byte) => byte !== 0x20 && (byte < 0x09 || byte > 0x0d));
  }
  if (Array.isArray(ca)) return ca.some((entry) => holdsCertificate(entry));
  return false;
}

/**
 * Reject a TLS listener configuration that reads as secured but cannot be.
 * Called by each adapter before it hands the options to the runtime, because
 * failing closed at bind time is the only way a misconfiguration becomes
 * visible — an under-secured listener behaves exactly like a correct one until
 * someone attacks it.
 *
 * The credential rule below closes a **fail-open** (#144).  Every adapter
 * decided whether to bind TLS by testing `cert && key`, so a listener
 * configured with only one of the two — the shape a rotated-but-half-applied
 * secret produces — quietly bound in **plaintext**.  Nothing announced it: the
 * dialing half of the very same options object treats any `tls` value as TLS,
 * so the operator saw a node that had "TLS configured" and a cluster that
 * formed.  Refusing the bind converts a silent downgrade into a startup
 * failure.
 *
 * A `ca` that is set but holds no certificate ({@link holdsCertificate}) is
 * refused on the same grounds, whatever `requestClientCert` says: it is what a
 * missing secret looks like by the time it arrives, not a choice of one-way
 * TLS — leaving `ca` unset is that — and the HTTP server options read it the
 * same way.
 *
 * This is a **listener-only** rule and deliberately not applied to
 * {@link TcpBackend.connect}.  A dialer given `{ ca }` alone is the ordinary,
 * correct configuration for one-way TLS — authenticate the server, present no
 * client certificate — and `ClusterClient`, which never listens, relies on
 * exactly that.  On a listener the same shape has no reading under which it
 * works: without a certificate there is nothing to present, so there is no
 * handshake to have.
 */
export function assertListenerTlsIsCoherent(tls: TlsTransportOptionsType, runtime: 'Node.js' | 'Bun' | 'Deno'): void {
  const hasCertificate = carriesMaterial(tls.cert);
  const hasKey = carriesMaterial(tls.key);
  if (hasCertificate !== hasKey) {
    const present = hasCertificate ? 'cert' : 'key';
    const absent = hasCertificate ? 'key' : 'cert';
    throw new Error(
      `TLS transport: \`${present}\` is set on this listener but \`${absent}\` is not, so there `
        + 'is no usable server credential and the listener would bind in PLAINTEXT while the same '
        + 'configuration still dials out over TLS. Supply both halves, or omit `tls` entirely for a '
        + 'deliberately plaintext listener. Both fields take the certificate material itself — PEM '
        + 'contents or DER bytes — not a path to a file.',
    );
  }
  if (!hasCertificate) {
    throw new Error(
      'TLS transport: a `tls` option was supplied to this listener but it carries no `cert` and '
        + 'no `key`, so the listener has nothing to present and would bind in PLAINTEXT. A `ca` '
        + 'authenticates the peers this node dials; it cannot serve inbound connections. Supply the '
        + 'server certificate and its key, or omit `tls` entirely for a plaintext listener.',
    );
  }
  if (tls.ca !== undefined && !holdsCertificate(tls.ca)) {
    throw new Error(
      'TLS transport: `ca` is set on this listener but holds no certificate — it is empty, blank or null, '
        + 'which is what an empty secret or an unset variable reads as. Supply the CA bundle that signs your '
        + "peers' certificates, or leave `ca` unset for one-way TLS.",
    );
  }
  if (tls.requestClientCert === true && tls.ca === undefined) {
    throw new Error(
      'TLS transport: requestClientCert is true but no `ca` was supplied, so there is '
        + 'nothing to validate peer certificates against. Provide the CA bundle that signs '
        + "your cluster's peer certificates, or set requestClientCert: false for one-way TLS.",
    );
  }
  if (runtime === 'Deno' && requiresClientCertificate(tls)) {
    throw new Error(
      'TLS transport: this node cannot HOST an mTLS listener on Deno — `Deno.listenTls` takes '
        + 'only a cert and key, with no way to request or verify a client certificate, so the '
        + 'listener would authenticate nobody. A Deno node can still JOIN an mTLS cluster: it '
        + 'presents its own `cert`/`key` when dialling. Host the listener on Node.js or Bun, or '
        + 'set requestClientCert: false to accept one-way TLS with no peer authentication.',
    );
  }
}

/**
 * Refuse half a client credential on a dial (#1085): `cert` without `key`, or
 * `key` without `cert`.  Called by each adapter's `connect` before it dials.
 *
 * Every adapter dropped the half — Node and Bun handed the runtime an
 * undefined `key`, Deno discards both unless both are set — so the dial spoke
 * one-way TLS under a configuration that read as mTLS.  Against a listener
 * without `ca` that connected, and the identity binding that rests on the
 * client's certificate had nothing to bind; against an mTLS listener it failed
 * with a TLS alert that named no field.  `ClusterClient` refuses the shape at
 * construction; this is the net under every other dialer — the log sinks, the
 * cluster transport — and under a caller that builds no options object.
 *
 * Not {@link assertListenerTlsIsCoherent}: `{ ca }` alone is the correct
 * one-way configuration for a dialer.  Half a credential is the one shape that
 * is valid nowhere.  Empty counts as absent, as on the listener.  The values
 * stay out of the message: one of them is a private key.
 */
export function assertDialCredentialIsWhole(tls: TlsTransportOptionsType): void {
  const presentsCertificate = carriesMaterial(tls.cert);
  const presentsKey = carriesMaterial(tls.key);
  if (presentsCertificate === presentsKey) return;
  const present = presentsCertificate ? 'cert' : 'key';
  const absent = presentsCertificate ? 'key' : 'cert';
  throw new Error(
    `TLS transport: \`${present}\` is set on this dial but \`${absent}\` is not — half a client credential `
      + 'is no credential, and the dial would silently fall back to one-way TLS. Supply both, or neither '
      + 'for one-way TLS (`ca` alone authenticates the server).',
  );
}

/**
 * Whether the listener must bind TLS — and the single place that decision is
 * made, for all three runtimes.
 *
 * The check is welded to the decision rather than sitting beside it because
 * that is precisely how #144 survived: each adapter answered "should I bind
 * TLS?" with its own `cert && key` test, and a `false` answer therefore
 * *skipped* validation instead of triggering it.  Anything that can return
 * `false` here has already been through {@link assertListenerTlsIsCoherent},
 * so "plaintext" can now only mean "no `tls` was supplied at all".
 */
export function listenerUsesTls(
  tls: TlsTransportOptionsType | undefined,
  runtime: 'Node.js' | 'Bun' | 'Deno',
): tls is CredentialedTlsTransportOptionsType {
  if (tls === undefined) return false;
  assertListenerTlsIsCoherent(tls, runtime);
  return true;
}

/**
 * The listener's TLS options in the shape Node's `tls.createServer` and Bun's
 * `Bun.listen` both accept — the two share these field names.
 *
 * Built here rather than in each adapter because the duplication is how #565
 * survived review: the same silently-wrong `requestCert` default was spelled
 * out twice, so neither copy looked like an outlier.  Asserts coherence on the
 * way, so a listener that cannot mean what it says never reaches the runtime.
 */
export function listenerTlsOptions(
  tls: TlsTransportOptionsType,
  runtime: 'Node.js' | 'Bun',
): {
  cert?: string | Uint8Array;
  key?: string | Uint8Array;
  ca?: string | Uint8Array;
  requestCert: boolean;
  rejectUnauthorized: boolean;
} {
  assertListenerTlsIsCoherent(tls, runtime);
  return {
    cert: tls.cert,
    key: tls.key,
    ca: tls.ca,
    requestCert: requiresClientCertificate(tls),
    rejectUnauthorized: tls.rejectUnauthorized ?? true,
  };
}

export interface TcpBackend {
  listen(options: {
    host: string;
    port: number;
    tls?: TlsTransportOptionsType;
    handlers: TcpSocketHandlers;
  }): Promise<TcpListener>;

  /**
   * Dial `host:port`, over TLS when `tls` is given.
   *
   * **The promise settles when the dial is decided, and only then.**  It
   * resolves with the socket once the socket is open — over TLS, once the
   * handshake is done — with `onOpen` fired, exactly once, by the time the
   * caller resumes; and it rejects when the connection cannot be established.
   * A dial that fails fires no handler: the rejection is the whole report.  So
   * a refused or unresolvable peer, a certificate the CA does not sign and a
   * close before the open are all rejections, and a caller may write the moment
   * it has the socket.  Node's adapter used to resolve before the TCP connect
   * had even started and report a refusal through `onError` instead, so one
   * refused peer was a failed connect on Bun and Deno and a dead established
   * socket on Node (#1475).
   *
   * Each runtime's own notion of "open" stops short of that over TLS, so each
   * adapter supplies the rest.  `tls.connect` reports `connect` at the TCP
   * connect and `secureConnect` at the handshake, on Node and in Bun's
   * `node:tls`, and the adapter opens on the second.  Native `Bun.connect`
   * resolves at the TCP connect, and a write made before the handshake is
   * dropped — the first batch of the GELF and syslog sinks was, on every fresh
   * connection — so a native Bun dial opens on Bun's handshake report.
   * `Deno.connectTls` resolves at the TCP connect and leaves the handshake to
   * the first read or write, so the Deno adapter runs it before it attaches the
   * connection.
   *
   * **A write under back-pressure is queued and reported, on every path.**
   * `TcpSocketLike.write` answers `false` once the socket holds more than its
   * runtime's high-water mark, and `onDrain` says when it can take more again
   * (#931).  A Node socket, Bun's `node:net` and `node:tls` — every Bun dial
   * that carries a `signal` — and a Deno connection always queued; a native
   * Bun socket, which is every socket `Bun.listen` accepts and every Bun dial
   * without a `signal`, used to drop what the kernel would not take, and now
   * keeps it and writes it on Bun's `drain`.  The adapters bound nothing: the
   * bound is the caller's, who knows what it is writing — `TcpTransport`
   * holds at most `outbound-queue-size` frames per peer behind a `false`.
   *
   * **`signal` gives a dial up.**  Aborting it before the promise settles
   * rejects the promise with the signal's reason, no handler fires afterwards,
   * and whatever native socket the dial has opened — or opens later — is
   * destroyed, never half-closed: `end()` on a socket still connecting does
   * not stop the connect on Node, and a dial given up that way went on for
   * about 21 s.  Once the promise has resolved the socket is the caller's,
   * and aborting changes nothing; how an *open* connection closes is the
   * caller's decision, not the dial's.
   *
   * How far "destroyed" reaches is up to the runtime.  Node cancels the
   * connect itself: `destroy()` on a socket still connecting closes it at once.
   * Bun's adapter dials through Bun's `node:net` / `node:tls` whenever a signal
   * is given, because native `Bun.connect` takes none and cannot be cancelled.
   * Deno cancels a plaintext dial through `Deno.connect({ signal })` and cannot
   * cancel the TCP connect of a TLS one: `Deno.connectTls` takes no signal and
   * `Deno.startTls` no client certificate, so the promise rejects at once and
   * the connection is closed the moment it appears, but the connect underneath
   * runs on until it completes or the OS gives up on it — the one combination
   * in which a dial outlives the deadline that gave it up.  The handshake after
   * that connect does stop when the connection is closed, but Deno 2.6.8 does
   * not end the TCP connection under it: the far side keeps its socket until it
   * closes it itself.
   */
  connect(options: {
    host: string;
    port: number;
    tls?: TlsTransportOptionsType;
    handlers: TcpSocketHandlers;
    signal?: AbortSignal;
  }): Promise<TcpSocketLike>;
}

/**
 * `backend.connect`, given up if the dial has not opened within `timeoutMs`.
 *
 * For a caller with no deadline of its own — the GELF and syslog TCP sinks,
 * whose dial was bounded by nothing but the operating system's connect
 * timeout (#1475).  The deadline rides on the dial's `signal`, so it gives
 * the dial up exactly as {@link TcpBackend.connect} describes: the promise
 * rejects with an error naming the deadline, and the socket under it is
 * destroyed as far as the runtime allows.  The timer is unref'd: a dial
 * nobody is left waiting for must not be what keeps a process alive.
 */
export async function connectWithin(
  backend: Pick<TcpBackend, 'connect'>,
  options: { host: string; port: number; tls?: TlsTransportOptionsType; handlers: TcpSocketHandlers },
  timeoutMs: number,
): Promise<TcpSocketLike> {
  const dial = new AbortController();
  const timer = setTimeout(() => {
    dial.abort(new Error(`no connection within ${timeoutMs} ms`));
  }, timeoutMs);
  (timer as { unref?: () => void }).unref?.();
  try {
    return await backend.connect({ ...options, signal: dial.signal });
  } finally {
    clearTimeout(timer);
  }
}
