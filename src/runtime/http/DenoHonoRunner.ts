import type {
  FetchHandler,
  HonoServeOptions,
  HonoServeTls,
  HonoServerHandle,
  HonoServerRunner,
  HonoWebsocketBridge,
} from './HonoServerRunner.js';

/**
 * Deno implementation — `Deno.serve({ hostname, port }, fetch)`.
 * Returns a `HttpServer` with `.shutdown()` for graceful stop and
 * `.unref()` + `AbortController` for hard stop.
 *
 * Requires `--allow-net` to bind the listener.  WebSocket support uses
 * `upgradeWebSocket` from `hono/deno` (which wraps `Deno.upgradeWebSocket`).
 */
export class DenoHonoRunner implements HonoServerRunner {
  async serve(options: HonoServeOptions): Promise<HonoServerHandle> {
    const deno = (globalThis as { Deno?: DenoGlobal }).Deno;
    if (!deno || typeof deno.serve !== 'function') {
      throw new Error('DenoHonoRunner requires Deno runtime (globalThis.Deno.serve).');
    }
    const ac = new AbortController();
    /** Set once a graceful `shutdown()` has resolved — see `stop`. */
    let shutDown = false;
    // `serveOptions` goes in first, beneath everything the runner writes: the
    // `signal` is the one `stop(false)` aborts, and a bag that replaced it
    // would leave a non-graceful stop with nothing to stop.  Whatever in it
    // would decide the listener's TLS or move it off host and port is dropped
    // rather than merely outranked — see {@link DENO_LISTENER_SHAPE_KEYS}.
    const server = deno.serve(
      {
        ...withoutListenerShape(options.serveOptions),
        hostname: options.host,
        port: options.port,
        signal: ac.signal,
        ...(options.tls ? denoTlsOptions(options.tls) : {}),
      },
      denoArityHandler(options.fetch),
    );
    // The port Deno actually bound, not the one that was asked for: with
    // `port: 0` those differ, and reporting the request back sent every
    // caller that asked for an ephemeral port to port 0 — which `node:https`
    // reads as 443.  The other smoke cases had been reserving a port by
    // hand to avoid exactly this (#1522).
    return {
      host: options.host,
      port: server.addr?.port ?? options.port,
      async stop(graceful: boolean): Promise<void> {
        if (graceful && typeof server.shutdown === 'function') {
          await server.shutdown();
          shutDown = true;
          return;
        }
        // The backend's unbind follows a graceful stop with a forced one, for
        // the connections the grace window did not drain (#997).  Once
        // `shutdown()` has resolved, Deno has already released the listener,
        // and aborting its signal then throws `BadResource` out of an event
        // listener — uncaught, so it takes the process down.  A listener that
        // is already closed has nothing left to force.
        if (shutDown) return;
        ac.abort();
        try {
          await server.finished;
        } catch {
          /* ignore */
        }
      },
    };
  }

  /**
   * `maxFrameBytes` is accepted for signature parity and then deliberately
   * dropped: Deno has no transport-level frame cap to install.  Hono's Deno
   * adapter forwards its option bag straight into `Deno.upgradeWebSocket`,
   * whose options are `protocol` and `idleTimeout` only — there is no
   * payload-size member to set.  So on Deno an oversize frame is still fully
   * buffered by the runtime before `maxFrameBytes` rejects it, and the
   * bridge reports that honestly by leaving `transportFrameCapBytes` unset
   * (#586).  Bun and Node do install the cap.
   */
  async webSocket(_app: unknown, _maxFrameBytes: number): Promise<HonoWebsocketBridge> {
    let mod: { upgradeWebSocket: unknown };
    try {
      const name = 'hono/deno';
      mod = (await import(name)) as typeof mod;
    } catch (e) {
      throw new Error(
        'websocket() routes on the Hono backend (Deno) require "hono".  '
          + 'Install it with: deno add npm:hono\nOriginal error: '
          + (e instanceof Error ? e.message : String(e)),
      );
    }
    return {
      upgradeWebSocket: mod.upgradeWebSocket as HonoWebsocketBridge['upgradeWebSocket'],
      serveOptions: {},
    };
  }
}

/**
 * Re-declare a fetch handler with both parameters spelled out, because
 * `Deno.serve` dispatches on the handler's `Function.prototype.length`.
 *
 * Since **Deno 2.9** — the release that landed "a new Deno-owned HTTP/1.1
 * serving path" — an arity-0 handler is read as one that does not want the
 * request, and Deno then skips building the `Request` and calls it with *no
 * arguments at all* (`ext/http/00_serve.ts`):
 *
 * ```js
 * const rawNoRequest = handler.length === 0 && nativeFastPath;
 * const zeroArgCallback = callback.length === 0 && !otelState.TRACING_ENABLED;
 * if (zeroArgCallback && op_http_is_raw_request(req)) response = await callback();
 * ```
 *
 * A rest parameter contributes 0 to that length, so a perfectly ordinary
 * `(...args) => app.fetch(...args)` forwarder — which is what `HonoBackend`
 * used, to keep Bun's second `server` argument reachable — was classified as
 * wanting nothing and handed nothing, and Hono's `app.fetch` then threw on
 * `undefined.method`.  Every request through the Hono backend answered 500
 * (#1197).  The identifiers above are absent from Deno 2.6.8 and 2.8.0 and
 * present from 2.9.0, and Deno had already fixed the same defect once
 * (denoland/deno#20054 → #20796, 2023) before the rewritten path reintroduced
 * it — so this is Deno's regression, not ours, and it is worked around here
 * rather than waited out.
 *
 * Nothing is lost by normalising: Deno never passes more than these two
 * arguments, and the callers all want the request.  Doing it in the runner
 * means any `FetchHandler` is safe on Deno however the caller wrote it.
 */
function denoArityHandler(fetch: FetchHandler): FetchHandler {
  return (request: Request, info: unknown) => fetch(request, info);
}

/** The `Deno.serve` members only the typed `tls` may set — never a `serveOptions` bag. */
/**
 * The `Deno.serve` members a `serveOptions` bag may not set, because the typed
 * members decide them, set or unset (#1486).
 *
 * **TLS** is `tls`'s to decide: `cert` and `key`, and the other spellings
 * `Deno.serve` has had for its material.  Measured on deno 2.6.8, a bag
 * `certFile` or `keyFile` makes `serve()` throw ("Unsupported 'certFile' /
 * 'keyFile' options provided"), with typed `tls` or without, so a bag could
 * stop the listener from binding; `certChain` and `privateKey` are ignored
 * there, and are reserved so that stays true on a release that reads them.
 *
 * **Where it listens** is `host`'s and `port`'s: `path` moves the listener onto
 * a unix socket — on Windows `serve()` throws instead.
 */
const DENO_LISTENER_SHAPE_KEYS: ReadonlySet<string> = new Set([
  'cert',
  'key',
  'certFile',
  'keyFile',
  'certChain',
  'privateKey',
  'path',
]);

/** A caller's `serveOptions` without the members {@link DENO_LISTENER_SHAPE_KEYS} reserves. */
function withoutListenerShape(serveOptions: object | undefined): Record<string, unknown> {
  return Object.fromEntries(Object.entries(serveOptions ?? {}).filter(([name]) => !DENO_LISTENER_SHAPE_KEYS.has(name)));
}

interface DenoHttpServer {
  readonly finished: Promise<void>;
  /** `Deno.NetAddr` — the address actually bound; `port` is what a `port: 0` request resolved to. */
  readonly addr?: { readonly port: number };
  shutdown?(): Promise<void>;
}

/**
 * `Deno.serve`'s TLS shape: `cert` and `key` as PEM *strings* — it takes no
 * DER, so bytes are decoded — and nothing else.  There is no client-auth
 * option at all, and an unknown key is silently ignored, so
 * `requestClientCert` is refused here, through
 * {@link refuseClientCertificateDemand}, rather than accepted and not applied:
 * a listener that says it demands a client certificate and does not is the
 * failure mode this whole option shape exists to avoid (#1522).  `ca` on
 * its own is dropped with the same reasoning made explicit: on Deno it
 * could only ever have meant client verification, which cannot happen.
 *
 * HTTP/2 is not passed because it cannot be: `Deno.serve` negotiates h2
 * whenever TLS is on and has no knob for it.
 */
function denoTlsOptions(tls: HonoServeTls): { cert: string; key: string } {
  refuseClientCertificateDemand(
    tls,
    'DenoHonoRunner: tls.requestClientCert is not supported — Deno.serve has no client-certificate '
      + 'option, so the demand could only be ignored.  Terminate TLS in front of the process, or use '
      + 'the Bun or Node runtime, where it is honoured.',
  );
  const pem = (value: string | Uint8Array): string => (typeof value === 'string' ? value : new TextDecoder().decode(value));
  return { cert: pem(tls.cert!), key: pem(tls.key!) };
}

/**
 * Refuse a client-certificate demand on a Deno listener — the one place that
 * rule lives, for the two listeners that meet it.  Deno offers no way to
 * enforce one: `Deno.serve` has no client-auth option at all, and Deno's
 * `node:https`, which the Express backend builds on there, accepts
 * `requestCert` and ignores it (measured on deno 2.6.8: a client that
 * presented no certificate was answered).  A listener that says it demands a
 * client certificate and does not is the failure the `tls` option shape exists
 * to rule out (#1522), so the demand is refused rather than accepted and not
 * applied.
 *
 * The message is the caller's, because the reason is: each listener names the
 * mechanism that would have ignored the demand, and what to run instead.  The
 * caller also decides that it is on Deno — this runner always is, the Express
 * backend asks the runtime.
 *
 * @internal — exported for `ExpressBackend`.
 */
export function refuseClientCertificateDemand(tls: HonoServeTls, refusal: string): void {
  if (tls.requestClientCert) throw new Error(refusal);
}

interface DenoGlobal {
  serve(
    options: { hostname: string; port: number; signal?: AbortSignal; cert?: string; key?: string },
    handler: FetchHandler,
  ): DenoHttpServer;
}
