import { match } from 'ts-pattern';
import type { Config } from '../../config/Config.js';
import { ConfigKeys } from '../../config/ConfigKeys.js';
import type { RetiredLeaves } from '../../config/RetiredKeys.js';
import { Lazy } from '../../util/Lazy.js';
import { BrokerActor, type OutboundEnvelope } from './BrokerActor.js';
import { UdpSocketOptionsValidator } from './UdpSocketOptions.js';
import type { UdpSocketOptions, UdpSocketOptionsType } from './UdpSocketOptions.js';

/** Inbound datagram delivered to the target actor. */
export type UdpDatagram = {
  readonly payload: Uint8Array;
  readonly remoteHost: string;
  readonly remotePort: number;
};

/** Outbound datagram — explicit destination (UDP is not connection-oriented). */
export type UdpOutbound = {
  readonly payload: Uint8Array | string;
  readonly host: string;
  readonly port: number;
};

type SendCommand = { readonly kind: 'send'; readonly datagram: UdpOutbound };

export type UdpSocketCommand = SendCommand;

/**
 * UDP-socket actor.  Uses `node:dgram` (built-in everywhere).  No
 * connection lifecycle in the TCP sense; we treat "bound" as
 * `connected` and "unbound" as `disconnected`, so the base class'
 * lifecycle events still apply (`BrokerConnected` fires once the
 * socket is bound).
 */
export class UdpSocketActor extends BrokerActor<UdpSocketOptionsType, UdpSocketCommand, UdpOutbound> {
  private socket: DgramSocket | null = null;
  private actualPort = 0;

  constructor(options: UdpSocketOptions = {}) {
    super(options);
  }

  protected configKey(): string {
    return ConfigKeys.io.broker.udp.root;
  }
  protected builtInDefaultOptions(): Partial<UdpSocketOptionsType> {
    return { bindHost: '0.0.0.0', bindPort: 0, type: 'udp4' };
  }
  protected readOptionsFromConfig(config: Config): Partial<UdpSocketOptionsType> {
    return readUdpSocketOptionsFromConfig(config);
  }
  protected override retiredLeaves(): RetiredLeaves {
    return RETIRED_UDP_LEAVES;
  }
  protected requiredOptions(): ReadonlyArray<keyof UdpSocketOptionsType> {
    return ['target'];
  }
  protected override optionsValidator(): UdpSocketOptionsValidator {
    return new UdpSocketOptionsValidator();
  }
  protected endpointLabel(): string {
    return `${this.options.type}://${this.options.bindHost}:${this.actualPort || this.options.bindPort}`;
  }

  /** OS-assigned port after `bind` (0 before, real number after). */
  get boundPort(): number {
    return this.actualPort;
  }

  protected async connectImplementation(): Promise<void> {
    const dgram = await dgramLazy.get();
    const sock = dgram.createSocket(this.options.type ?? 'udp4');
    return new Promise<void>((resolve, reject) => {
      let done = false;
      sock.once('listening', () => {
        if (done) return;
        done = true;
        sock.removeAllListeners('error');
        this.socket = sock;
        const addr = sock.address();
        this.actualPort = addr.port;
        sock.on('message', (message, rinfo) => {
          this.options.target?.tell({
            payload: message,
            remoteHost: rinfo.address,
            remotePort: rinfo.port,
          });
        });
        sock.on('error', (e) => this.handleConnectionLost(e));
        resolve();
      });
      sock.once('error', (e: Error) => {
        if (done) return;
        done = true;
        reject(e);
      });
      sock.bind(this.options.bindPort ?? 0, this.options.bindHost);
    });
  }

  protected async disconnectImplementation(): Promise<void> {
    if (!this.socket) return;
    const sock = this.socket;
    this.socket = null;
    this.actualPort = 0;
    return new Promise<void>((resolve) => {
      sock.removeAllListeners();
      sock.close(() => resolve());
      setTimeout(() => resolve(), 500);
    });
  }

  protected async dispatchOutgoing(env: OutboundEnvelope<UdpOutbound>): Promise<void> {
    if (!this.socket) throw new Error('UdpSocketActor: socket not bound');
    const bytes = env.payload.payload instanceof Uint8Array ? env.payload.payload : new TextEncoder().encode(env.payload.payload);
    return new Promise<void>((resolve, reject) => {
      this.socket!.send(bytes, env.payload.port, env.payload.host, (err) => {
        err ? reject(err) : resolve();
      });
    });
  }

  protected override onCommand(command: UdpSocketCommand): void {
    match(command)
      .with({ kind: 'send' }, (c) => this.onSend(c))
      .exhaustive();
  }

  private onSend(command: SendCommand): void {
    this.enqueueOutbound(command.datagram);
  }
}

/* ----------------------------- HOCON reader ----------------------------- */

/**
 * The camelCase spellings UDP's own leaves had before #1443, mapped to the
 * leaves that replaced them — see `BrokerActor.retiredLeaves`.
 */
const RETIRED_UDP_LEAVES: RetiredLeaves = {
  bindHost: 'bind-host',
  bindPort: 'bind-port',
};

/**
 * Read the `actor-ts.io.broker.udp` block's own leaves off the system config,
 * at the full paths `keys` holds; the reconnect / breaker / buffer leaves are
 * `BrokerActor`'s.  An unset leaf is omitted.  `target` names an actor and
 * has no leaf.
 */
export function readUdpSocketOptionsFromConfig(
  config: Config,
  keys: typeof ConfigKeys.io.broker.udp = ConfigKeys.io.broker.udp,
): Partial<UdpSocketOptionsType> {
  const out: { -readonly [K in keyof UdpSocketOptionsType]?: UdpSocketOptionsType[K] } = {};
  if (config.hasPath(keys.bindHost)) out.bindHost = config.getString(keys.bindHost);
  if (config.hasPath(keys.bindPort)) out.bindPort = config.getInt(keys.bindPort);
  if (config.hasPath(keys.type)) out.type = config.getString(keys.type) as 'udp4' | 'udp6';
  return out;
}

/* ---------------------------- internals --------------------------------- */

interface DgramSocket {
  on(event: 'message', listener: (message: Uint8Array, rinfo: { address: string; port: number }) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  once(event: 'listening', listener: () => void): void;
  once(event: 'error', listener: (err: Error) => void): void;
  removeAllListeners(event?: string): void;
  bind(port: number, host?: string): void;
  send(message: Uint8Array, port: number, host: string, callback: (err?: Error) => void): void;
  close(callback?: () => void): void;
  address(): { port: number; address: string };
}

interface DgramModule {
  createSocket(type: 'udp4' | 'udp6'): DgramSocket;
}

const dgramLazy: Lazy<Promise<DgramModule>> = Lazy.of(async () => {
  const name = 'node:dgram';
  return (await import(name)) as DgramModule;
});
