import { assertDialCredentialIsWhole, listenerUsesTls } from './TcpBackend.js';
import type { TcpBackend, TcpListener, TcpSocketHandlers, TcpSocketLike, TlsTransportOptionsType } from './TcpBackend.js';

/**
 * Deno implementation of `TcpBackend` — wraps `Deno.listen` / `Deno.connect`
 * (plain TCP) and `Deno.listenTls` / `Deno.connectTls` (TLS).  Deno's
 * connection API is async-iterable; the adapter fans that out into the
 * familiar callback shape (`onOpen` / `onData` / `onClose` / `onError`)
 * that matches the Bun and Node adapters.
 *
 * Requires the process to be started with `--allow-net`; TLS config that
 * reads cert files additionally needs `--allow-read`.  The adapter itself
 * never reads from disk — callers pass cert/key as in-memory strings or
 * bytes.
 */
export class DenoTcpBackend implements TcpBackend {
  async listen(options: {
    host: string;
    port: number;
    tls?: TlsTransportOptionsType;
    handlers: TcpSocketHandlers;
  }): Promise<TcpListener> {
    const deno = (globalThis as { Deno?: DenoGlobal }).Deno;
    if (!deno) throw new Error('DenoTcpBackend: globalThis.Deno is not defined');

    // `listenerUsesTls` both decides and validates — a half-configured `tls`
    // throws here instead of falling through to a plaintext bind (#144).
    const tls = options.tls;
    const usesTls = listenerUsesTls(tls, 'Deno');
    let listener: DenoListener = usesTls
      ? deno.listenTls({
          hostname: options.host,
          port: options.port,
          cert: asString(tls!.cert),
          key: asString(tls!.key),
        })
      : deno.listen({ hostname: options.host, port: options.port, transport: 'tcp' });

    // An accept loop per listener — not awaited from `listen()`, since it runs
    // for the lifetime of that listener.
    const accept = (current: DenoListener): Promise<void> =>
      (async (): Promise<void> => {
        try {
          for await (const connection of current) {
            this.attach(connection, options.handlers);
          }
        } catch (err) {
          // Listener closed.  The sockets it accepted are not its to close:
          // `options.handlers` hears about each one when it ends.
          if (!isClosedListener(err)) throw err;
        }
      })();
    let accepting = accept(listener);

    const handle: TcpListener = {
      get port(): number {
        return listener.addr.port ?? options.port;
      },
      close(): void {
        try {
          listener.close();
        } catch {
          /* ignore */
        }
      },
    };
    if (usesTls) {
      handle.reloadTls = async (next: TlsTransportOptionsType): Promise<void> => {
        // Deno has no way to swap a TLS listener's certificate, so the listener
        // is replaced on the same port; closing it leaves the accepted
        // connections open (#1172).  Coherence is asserted before anything
        // closes, so a bad bundle leaves the old listener serving.
        if (!listenerUsesTls(next, 'Deno')) throw new Error('DenoTcpBackend: a TLS listener cannot be reloaded to plaintext');
        const port = handle.port;
        listener.close();
        // The port is free only once the pending accept has been cancelled:
        // listening again in the same tick fails with "address in use" on
        // Windows.  The loop ends exactly then.
        await accepting;
        try {
          listener = deno.listenTls({ hostname: options.host, port, cert: asString(next.cert), key: asString(next.key) });
        } catch (error) {
          listener = deno.listenTls({ hostname: options.host, port, cert: asString(tls!.cert), key: asString(tls!.key) });
          accepting = accept(listener);
          throw error;
        }
        accepting = accept(listener);
      };
    }
    return handle;
  }

  /**
   * Dial, and give the dial up on `signal` as far as Deno lets it be given up.
   *
   * Over plaintext that is all the way: `Deno.connect` takes the signal and
   * cancels the connect itself.  Over TLS it is not — `Deno.connectTls` takes
   * no signal, and `Deno.startTls`, the only other way in, takes no client
   * certificate, which would cost a Deno node its place in an mTLS cluster.
   * So a TLS dial aborted in its TCP connect rejects at once and its
   * connection is closed on arrival, while the connect underneath runs on
   * until it completes or the OS gives up on it.  Deno's `node:tls` is no way
   * out either: its `destroy()` reports the socket closed and leaves the same
   * native connect running.  The TLS handshake after it can be given up, and
   * is — see {@link completeHandshake}.
   */
  async connect(options: {
    host: string;
    port: number;
    tls?: TlsTransportOptionsType;
    handlers: TcpSocketHandlers;
    signal?: AbortSignal;
  }): Promise<TcpSocketLike> {
    if (options.tls !== undefined) assertDialCredentialIsWhole(options.tls);
    const deno = (globalThis as { Deno?: DenoGlobal }).Deno;
    if (!deno) throw new Error('DenoTcpBackend: globalThis.Deno is not defined');
    const { signal } = options;
    signal?.throwIfAborted();

    const connection: DenoConnection =
      options.tls === undefined
        ? await deno.connect({
            hostname: options.host,
            port: options.port,
            transport: 'tcp',
            ...(signal === undefined ? {} : { signal }),
          })
        : await completeHandshake(
            await abandonable(deno.connectTls(this.denoConnectTlsOptions(options.host, options.port, options.tls)), signal),
            signal,
          );
    // The connect can complete in the same turn the abort lands in, and then
    // its connection arrives anyway.  It is closed, not attached: attaching
    // would run `onOpen` for a dial the caller has already given up.
    if (signal?.aborted) {
      closeQuietly(connection);
      throw signal.reason;
    }

    const sock = this.attach(connection, options.handlers);
    return sock;
  }

  /**
   * Map the runtime-neutral TLS options onto `Deno.connectTls`.
   *
   * Two things were wrong here before (#576).  The client certificate was
   * never passed, although Deno does support it — `connectTls` accepts
   * `key` + `cert` — so a Deno node could not present a credential to a
   * listener that (correctly, since #565) demands one, and therefore could not
   * join an mTLS cluster at all.  And the SNI override was written as
   * `hostname_`, which is not a Deno option: `ConnectTlsOptions` has no
   * `serverName` either, because on Deno the SNI name *is* `hostname`.  The
   * hand-written `DenoGlobal` interface declared the typo, so the compiler
   * could not see it and the value was silently dropped.
   *
   * `rejectUnauthorized` has no Deno equivalent and is deliberately not mapped:
   * Deno always validates the chain, and its only related knob
   * (`unsafelyDisableHostnameVerification`) is the inverse and covers hostname
   * checking alone.  Setting `rejectUnauthorized: false` to reach a
   * self-signed peer therefore does nothing on Deno — supply the signing CA in
   * `ca` instead, which is the shape the docs already recommend.
   */
  private denoConnectTlsOptions(host: string, port: number, tls: TlsTransportOptionsType): DenoConnectTlsOptions {
    const options: DenoConnectTlsOptions = {
      // SNI: Deno takes the name to present from `hostname`, so an override
      // replaces the dial target's name rather than riding alongside it.
      hostname: tls.serverName ?? host,
      port,
    };
    if (tls.ca !== undefined) options.caCerts = [asString(tls.ca)];
    // Both halves or neither — a key without its certificate is not a
    // credential, and Deno's own type pairs them for the same reason.  Half
    // of one never gets this far: `connect` refuses it first (#1085).
    if (tls.cert !== undefined && tls.key !== undefined) {
      options.cert = asString(tls.cert);
      options.key = asString(tls.key);
    }
    return options;
  }

  /** Wrap a Deno.Conn as a TcpSocketLike and drive its async-iterable reads. */
  private attach(connection: DenoConnection, handlers: TcpSocketHandlers): TcpSocketLike {
    const writer = connection.writable.getWriter();
    let closed = false;
    // Bytes handed to the writer and not yet written, and whether a write has
    // answered `false` since the queue last fell under the mark (#931).  The
    // writer queues every write whatever its `desiredSize` says, so this is the
    // only place the queue's size is known — and `desiredSize` counts writes,
    // not bytes, so it could not have answered in bytes anyway.
    let queuedBytes = 0;
    let backPressured = false;

    const sock: TcpSocketLike = {
      write(data: Uint8Array): boolean {
        if (closed) return false;
        queuedBytes += data.byteLength;
        void writer.write(data).then(
          () => {
            queuedBytes -= data.byteLength;
            if (backPressured && queuedBytes < DENO_WRITE_HIGH_WATER_MARK_BYTES && !closed) {
              backPressured = false;
              handlers.onDrain?.(sock);
            }
          },
          (err) => {
            if (!closed) handlers.onError(sock, err as Error);
          },
        );
        if (queuedBytes < DENO_WRITE_HIGH_WATER_MARK_BYTES) return true;
        backPressured = true;
        return false;
      },
      end(): void {
        if (closed) return;
        closed = true;
        void writer.close().catch(() => {
          /* ignore */
        });
        try {
          connection.close();
        } catch {
          /* ignore */
        }
        handlers.onClose(sock);
      },
      // Deno draws no distinction: `Deno.Conn.close()` already tears down
      // both halves, so `end()` is not the half-close it is on Node and Bun
      // and there is nothing stronger to reach for.  Present anyway, so a
      // caller that means "abort" does not have to ask which runtime it is
      // on (#1096).
      destroy(): void {
        sock.end();
      },
      get remoteAddress(): string | undefined {
        // Deno.NetAddr on TCP carries { hostname, port, transport }.  Return
        // `hostname:port` for parity with Bun/Node's `socket.remoteAddress`.
        const address = connection.remoteAddr;
        if (address && 'hostname' in address && 'port' in address) return `${address.hostname}:${address.port}`;
        return undefined;
      },
      // No `peerCertificate()`: Deno exposes none.  `Deno.TlsConn` has no
      // accessor for it and `handshake()` resolves to `{ alpnProtocol }`
      // alone, so there is nothing to normalise.  Leaving the optional
      // method off is the honest signal — the transport then skips the
      // certificate-identity check rather than believing an empty answer
      // means "no certificate was presented".  This is the same Deno gap
      // that makes hosting an mTLS *listener* impossible (see
      // `assertListenerTlsIsCoherent`), so a Deno node can join an mTLS
      // cluster as a client but cannot enforce peer identity itself.
    };

    handlers.onOpen(sock);
    // Fire-and-forget: the read loop runs for the connection's lifetime and
    // routes its own failures to `onError` / `onClose`, so there is no caller
    // to hand a rejection to.
    void (async (): Promise<void> => {
      // `ReadableStream` has `[Symbol.asyncIterator]()` on Bun/Node/Deno
      // but the vanilla DOM typings don't expose it, so we use the
      // explicit reader API for cross-runtime typing compatibility.
      const reader = connection.readable.getReader();
      try {
        while (!closed) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value) handlers.onData(sock, value);
        }
      } catch (err) {
        if (!closed) handlers.onError(sock, err as Error);
      } finally {
        try {
          reader.releaseLock();
        } catch {
          /* ignore */
        }
        if (!closed) {
          closed = true;
          handlers.onClose(sock);
        }
      }
    })();

    return sock;
  }
}

/* ----------------------------- internals --------------------------------- */

/**
 * How many bytes a Deno socket queues before its `write` answers `false`
 * (#931) — the high-water mark Node's own sockets use since Node 22, so a
 * caller sees back-pressure at the same depth on every runtime; `Deno.Conn`'s
 * writable has no byte-sized mark of its own to defer to.  The only tuned value
 * under `src/runtime/` and read here alone, so it stays beside its queue.
 */
const DENO_WRITE_HIGH_WATER_MARK_BYTES = 64 * 1024;

/**
 * `pending`, unless `signal` gives it up first — then a promise rejected with
 * the signal's reason, while `pending` is left to finish on its own: the
 * connection it produces is closed on arrival and a failure it reports goes
 * nowhere.  For `Deno.connectTls`, the one dial on Deno nothing can cancel.
 */
function abandonable<Connection extends DenoConnection>(
  pending: Promise<Connection>,
  signal: AbortSignal | undefined,
): Promise<Connection> {
  if (signal === undefined) return pending;
  return new Promise<Connection>((resolve, reject) => {
    const onAbort = (): void => {
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (connection) => {
        signal.removeEventListener('abort', onAbort);
        if (signal.aborted) closeQuietly(connection);
        else resolve(connection);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        // A no-op once the abort has rejected; handled either way, so a
        // connect that fails after it was given up is never unhandled.
        reject(error);
      },
    );
  });
}

/**
 * Run the TLS handshake of a connection `Deno.connectTls` has just handed over,
 * so that a TLS dial is open when TLS is — the moment the other two adapters
 * call open.
 *
 * `connectTls` resolves once the TCP connect has landed and leaves the
 * handshake to the first read or write.  Attached at that point, a dial was
 * "open" before any certificate had been looked at: on Deno 2.6.8 a peer the
 * CA does not sign resolved the dial and then ran `onOpen`, `onError`
 * (`InvalidData: invalid peer certificate`) and `onClose`, so the transport
 * logged an error on an established connection instead of a dial that could
 * not connect — and a peer that stalled the handshake was past the connect
 * deadline's reach, reported only by the handshake deadline after it (#1475).
 *
 * A failed handshake rejects the dial with Deno's error and closes the
 * connection.  The handshake is also the part of a TLS dial on Deno that can
 * be given up: closing the connection fails a pending handshake at once, so an
 * abort closes it and the dial rejects with the signal's reason.  Only as far
 * as Deno goes, though — on Deno 2.6.8 a connection closed while its handshake
 * waits never ends the TCP connection under it, and the far side saw no end of
 * it within 20 s, where closing a plaintext one ends it at once.
 */
async function completeHandshake(connection: DenoTlsConnection, signal: AbortSignal | undefined): Promise<DenoTlsConnection> {
  const onAbort = (): void => {
    closeQuietly(connection);
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal?.aborted) throw signal.reason;
    await connection.handshake();
    return connection;
  } catch (error) {
    closeQuietly(connection);
    throw signal?.aborted ? signal.reason : error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

function closeQuietly(connection: DenoConnection): void {
  try {
    connection.close();
  } catch {
    /* already closed */
  }
}

function asString(v: string | Uint8Array): string {
  return typeof v === 'string' ? v : new TextDecoder().decode(v);
}

function isClosedListener(err: unknown): boolean {
  // Deno.errors.BadResource / InvalidData — thrown when the listener has
  // been closed while we're mid-accept.  No stable type export across Deno
  // versions; string-match the common cases.
  const message = (err as Error | undefined)?.message ?? '';
  return /closed|Bad resource/i.test(message);
}

interface DenoConnection {
  readonly readable: ReadableStream<Uint8Array>;
  readonly writable: WritableStream<Uint8Array>;
  readonly remoteAddr?: { hostname?: string; port?: number };
  close(): void;
}

/** Mirrors `Deno.TlsHandshakeInfo`. */
type DenoTlsHandshakeInfo = { readonly alpnProtocol: string | null };

/** Mirrors `Deno.TlsConn` — the handshake is optional to call and runs lazily otherwise. */
interface DenoTlsConnection extends DenoConnection {
  handshake(): Promise<DenoTlsHandshakeInfo>;
}

interface DenoListener extends AsyncIterable<DenoConnection> {
  readonly addr: { port?: number };
  close(): void;
}

/**
 * Mirrors `Deno.ConnectTlsOptions` intersected with `Deno.TlsCertifiedKeyPem`.
 *
 * Kept faithful to the real declaration on purpose: the previous version
 * invented a `hostname_` field, and because this interface is what the
 * compiler checks against, the typo type-checked and the SNI override was
 * dropped at runtime with nothing to show for it (#576).  Anything added here
 * should be verified against `deno types` first.
 *
 * Notably absent, and not an oversight: `serverName` (Deno uses `hostname` for
 * SNI) and `rejectUnauthorized` (no equivalent — see
 * `denoConnectTlsOptions`).
 */
interface DenoConnectTlsOptions {
  hostname: string;
  port: number;
  caCerts?: string[];
  /** Client certificate chain, PEM. Paired with {@link key}. */
  cert?: string;
  /** Private key for {@link cert}, PEM. */
  key?: string;
}

interface DenoGlobal {
  listen(options: { hostname: string; port: number; transport: 'tcp' }): DenoListener;
  /**
   * `Deno.ListenTlsOptions` genuinely has no `ca` and no client-certificate
   * request — server-side mTLS is unavailable on Deno, which is why
   * `assertListenerTlsIsCoherent` refuses that configuration up front rather
   * than binding a listener that silently authenticates nobody.
   */
  listenTls(options: { hostname: string; port: number; cert: string; key: string }): DenoListener;
  /** `Deno.ConnectOptions` — the plaintext dial is the one Deno can cancel. */
  connect(options: { hostname: string; port: number; transport: 'tcp'; signal?: AbortSignal }): Promise<DenoConnection>;
  connectTls(options: DenoConnectTlsOptions): Promise<DenoTlsConnection>;
}
