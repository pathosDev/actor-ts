/**
 * All native-backend option-relevant types live here:
 *
 *   - {@link NativeHttpBackendOptionsType} — the plain options-object shape
 *     (what you may also pass as a bare `{ … }` object).
 *   - {@link NativeHttpBackendOptionsBuilder} — the fluent builder
 *     (`NativeHttpBackendOptions.create()…`).
 *   - {@link NativeHttpBackendOptions} — the accepted-input **union**
 *     (`NativeHttpBackendOptionsBuilder | NativeHttpBackendOptionsType`), plus a
 *     value alias to the builder so `NativeHttpBackendOptions.create()` /
 *     `new NativeHttpBackendOptions()` keep working.
 *
 *     const backendOptions = NativeHttpBackendOptions.create().withListener('runtime');
 *     new NativeHttpBackend(backendOptions);
 */
import { OptionsBuilder } from '../../util/OptionsBuilder.js';
import { OptionsValidator } from '../../util/OptionsValidator.js';

/**
 * Which server the native backend listens on.
 *
 * - `'node'` (the default) — `node:http` (`node:https`, `node:http2` under
 *   TLS) on every runtime: the server every bound of `actor-ts.http.server`
 *   reaches — `header-timeout`, `request-timeout`, `max-connections`, the
 *   HTTP/2 session and stream bounds — and the one the Fastify default served
 *   on, so the default backend holds what it held before (#413).  On Deno it is
 *   the `node:http` shim, which holds what it holds for the Express backend
 *   there.
 * - `'runtime'` — the runtime's own: `Bun.serve` on Bun, `Deno.serve` on Deno,
 *   `node:http` on Node.  Neither `Bun.serve` nor `Deno.serve` has a header
 *   deadline, a request timeout or a connection cap to install, so those are
 *   reported not in effect and `bind()` warns — the Hono backend's profile on
 *   the same runtime.  The per-runtime table is in the native backend's
 *   documentation page.
 */
export type NativeHttpListener = 'node' | 'runtime';

/** The listener a native backend serves on when nothing names one. */
export const DEFAULT_NATIVE_HTTP_LISTENER: NativeHttpListener = 'node';

/** Plain options-object shape accepted by a {@link NativeHttpBackend}. */
export type NativeHttpBackendOptionsType = {
  /**
   * Maximum allowed body size in bytes.  Exceeding it returns 413.
   *
   * Defaults to `DEFAULT_HTTP_MAX_BODY_BYTES` (1 MiB), the cap every shipped
   * backend applies (#357).  The server-wide
   * `actor-ts.http.server.max-content-length` says the same for every backend
   * and is the one to reach for; set here, the two must agree, or `bind()`
   * refuses rather than hold one and ignore the other (#1488).
   */
  readonly maxBodyBytes?: number;
  /** Which server to listen on — see {@link NativeHttpListener}.  Default `'node'`. */
  readonly listener?: NativeHttpListener;
};

/** Fluent builder for {@link NativeHttpBackendOptionsType}. */
export class NativeHttpBackendOptionsBuilder extends OptionsBuilder<NativeHttpBackendOptionsType> {
  /** Start a fresh builder.  Equivalent to `new NativeHttpBackendOptionsBuilder()`. */
  static create(): NativeHttpBackendOptionsBuilder {
    return new NativeHttpBackendOptionsBuilder();
  }

  /** Maximum request body size in bytes.  Default 1 MiB; exceeding it returns 413. */
  withMaxBodyBytes(bytes: number): this {
    return this.set('maxBodyBytes', bytes);
  }

  /** Which server to listen on — `'node'` (default) or `'runtime'`. */
  withListener(listener: NativeHttpListener): this {
    return this.set('listener', listener);
  }
}

/** Validates resolved {@link NativeHttpBackendOptionsType} settings. */
export class NativeHttpBackendOptionsValidator extends OptionsValidator<NativeHttpBackendOptionsType> {
  constructor() {
    super('NativeHttpBackendOptions');
  }
  protected rules(_s: Partial<NativeHttpBackendOptionsType>): void {
    this.positiveInt('maxBodyBytes');
    this.oneOf('listener', ['node', 'runtime']);
  }
}

/**
 * Accepted input for the {@link NativeHttpBackend} constructor: the fluent
 * {@link NativeHttpBackendOptionsBuilder} OR a plain
 * {@link NativeHttpBackendOptionsType} object.
 */
export type NativeHttpBackendOptions = NativeHttpBackendOptionsBuilder | Partial<NativeHttpBackendOptionsType>;
/** Value alias so `NativeHttpBackendOptions.create()` / `new NativeHttpBackendOptions()` resolve to the builder. */
export const NativeHttpBackendOptions = NativeHttpBackendOptionsBuilder;
