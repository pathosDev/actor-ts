/**
 * Base class for a WebSocket server hub — the actor you bind a route to
 * with `websocket(path, ref)`.  ONE hub handles every connection on the
 * route; the framework spawns an internal session actor per connection
 * behind the scenes (you never manage those).
 *
 *     type In  = { kind: 'ping'; n: number };
 *     type Out = { kind: 'pong'; n: number };
 *
 *     class PingServer extends WebsocketServerActor<Out, In> {
 *       onMessage(message: In): void {
 *         this.reply({ kind: 'pong', n: message.n });   // → the sending connection
 *       }
 *     }
 *
 * `TOut` (what you send) comes first, then `TIn` (what you receive), to
 * match the `websocket()` / client generic order.  `TSelf` (default
 * `never`) is for app-level messages other actors `tell` this hub.
 *
 * You override `onMessage` (required) and optionally the lifecycle
 * hooks.  Do NOT override `onReceive` — it is the sealed dispatcher that
 * turns mailbox envelopes into these calls.  Per connection you observe
 * exactly: `onClientConnected` → zero+ `onMessage` (in frame order) →
 * `onClientDisconnected`, all serialised through this one actor.
 *
 * A new connection does not queue behind everyone else's traffic.  Unless
 * the hub is spawned with a mailbox of its own (`withMailbox`), its queue is
 * a `ControlAwareMailbox`, and the command that spawns a connection's actor
 * and the `connected` signal that actor reports ride its control lane:
 * handled ahead of everything else already queued — other connections'
 * frames and your own `TSelf` messages alike — and never shed by a bound
 * (#1431).  Everything else keeps arrival order — frames, `disconnected`,
 * invalid frames, `TSelf` — so the order per connection above is unchanged:
 * a connection's `onClientDisconnected` still runs after its own queued
 * frames.
 *
 * Neither lifecycle signal can be shed (#986): the connection actor reports
 * both through the door no bound and no `throttle({ onExcess: 'drop' })` may
 * discard, so `onClientDisconnected` runs for every connection that ran
 * `onClientConnected`, and it leaves `clients`.  Should a `disconnected` be
 * lost all the same — a mailbox of your own that drops it — the hub's
 * death-watch on the connection actor makes it good: the entry is removed and
 * the hook runs with `{ code: 1006, initiatedBy: 'error' }`, with a warning.
 */
import { match, P } from 'ts-pattern';
import { Actor } from '../../Actor.js';
import { ActorRef } from '../../ActorRef.js';
import { stoppingStrategy, type SupervisorStrategy } from '../../Supervision.js';
import { classNameOf } from '../../util/ClassName.js';
import type { WebsocketDecodeError } from './WebsocketCodec.js';
import type { WebsocketConnection } from './WebsocketConnection.js';
import type {
  WebsocketAcceptCommand,
  WebsocketConnectedSignal,
  WebsocketConnectionStoppedSignal,
  WebsocketDataSignal,
  WebsocketDisconnectedSignal,
  WebsocketInvalidSignal,
  WebsocketServerMessage,
  WebsocketServerSignal,
} from './WebsocketMessages.js';
import type { WebsocketCloseInfo } from './Types.js';

export abstract class WebsocketServerActor<TOut, TIn, TSelf = never> extends Actor<WebsocketServerMessage<TOut, TIn, TSelf>> {
  private readonly _clients = new Map<string, WebsocketConnection<TOut>>();
  private _current: WebsocketConnection<TOut> | null = null;

  /* ----------------------- user overrides ------------------------ */

  /** Handle one decoded client message.  `this.connection` / `this.sender` = the sender. */
  abstract onMessage(message: TIn): void | Promise<void>;

  /** A client completed the upgrade.  Ordered before its first `onMessage`. */
  protected onClientConnected(_client: WebsocketConnection<TOut>): void | Promise<void> {}

  /**
   * A client went away.  Ordered after its last `onMessage`; then it leaves
   * `clients`.  Runs only for a client this instance's `onClientConnected`
   * saw — never, after a restart, for the connections the restart tore down.
   */
  protected onClientDisconnected(_client: WebsocketConnection<TOut>, _info: WebsocketCloseInfo): void | Promise<void> {}

  /** A frame failed to decode.  Only called when the route policy is `'hook'`. */
  protected onInvalidMessage(_client: WebsocketConnection<TOut>, _error: WebsocketDecodeError): void | Promise<void> {}

  /**
   * App-level message told to this hub's ref — your `TSelf` — or anything else
   * none of the hub's own kinds matched, which includes a body a remote node
   * addressed to this path.
   *
   * The default declines it: a warn naming the message's *class*, then
   * `this.unhandled(message)`, which dead-letters it with this hub as the
   * recipient and counts it in `actor_unhandled_total{class}` (#1442).  It
   * used to warn with `String(message)` and stop there, which printed the
   * payload into the log, left the decline invisible to anything but that
   * line, and threw on a body whose `toString` is not callable — restarting
   * the hub, which tears down every connection it had spawned, on one peer
   * frame.  The warn stays because it says what the dead-letter record
   * cannot: that this hook was not overridden.
   */
  protected onSelfMessage(message: TSelf): void | Promise<void> {
    this.log.warn(`WebsocketServerActor: unhandled self message: ${classNameOf(message)}`);
    this.unhandled(message);
  }

  /* ----------------------- helpers ------------------------------- */

  /** The connection whose event is being processed.  Throws outside a hook / onMessage. */
  protected get connection(): WebsocketConnection<TOut> {
    if (this._current === null) {
      throw new Error('this.connection is only valid inside onMessage / onClient* hooks');
    }
    return this._current;
  }

  /**
   * Reply to the current connection — `this.connection.tell(message)`, except
   * that a connection whose queue refuses the frame cannot fail the hub (see
   * {@link _tellConnection}).
   */
  protected reply(message: TOut): void {
    this._tellConnection(this.connection, message);
  }

  /**
   * Send to every open connection (optionally filtered).  A connection whose
   * queue refuses the frame misses it; every other one still gets it.
   */
  protected broadcast(message: TOut, filter?: (c: WebsocketConnection<TOut>) => boolean): void {
    for (const client of this._clients.values()) {
      if (client.isOpen && (!filter || filter(client))) this._tellConnection(client, message);
    }
  }

  /** Live connections, keyed by connection id. */
  protected get clients(): ReadonlyMap<string, WebsocketConnection<TOut>> {
    return this._clients;
  }

  /** Close every connection. */
  protected closeAll(code = 1000, reason = ''): void {
    for (const client of this._clients.values()) client.close(code, reason);
  }

  /**
   * One connection's frame.  A plain `tell`, and that is all it needs to be.
   *
   * A route may bound its connections with `connectionMailboxOverflow:
   * 'reject'`, and a full `reject` queue used to throw `MailboxFullError` on
   * the sender's stack — which for `reply` and `broadcast` is this hub — so a
   * `try` here contained it and counted the lost frame by hand.  `reject` no
   * longer throws into a sender (#919): the connection's own mailbox refuses
   * the frame, and the cell counts it in `actor_mailbox_dropped_total` under
   * the connection actor's class, reason `drop-new`, and dead-letters it.  One
   * connection that fell behind still misses the frame alone, and `broadcast`
   * still reaches every client after it.
   */
  private _tellConnection(client: WebsocketConnection<TOut>, message: TOut): void {
    client.tell(message);
  }

  /* ----------------------- sealed dispatch ----------------------- */

  /**
   * Supervision for the per-connection child actors: stop a crashed
   * connection (its `postStop` still reports the disconnect) rather than
   * restart it into a dead socket.  Override on your subclass only if you
   * really mean to change how connection failures are handled.
   */
  override supervisorStrategy(): SupervisorStrategy {
    return stoppingStrategy;
  }

  /**
   * @internal The accept command and the `connected` signal are this hub's
   * control messages (#1431) — see {@link isHubControlMessage} for why those
   * two and no others.  The cell acts on the answer at the first start, so
   * the class form and every factory form get it alike; a hub spawned with
   * its own `withMailbox` keeps that mailbox and its order.
   */
  override _controlMessages(): (message: unknown) => boolean {
    return isHubControlMessage;
  }

  /** @internal Sealed — do not override; override `onMessage` + hooks instead. */
  override async onReceive(message: WebsocketServerMessage<TOut, TIn, TSelf>): Promise<void> {
    // Uniform `kind` dispatch over the accept command + lifecycle signals.
    //
    // Matched against the envelope union rather than the mailbox type: `TSelf`
    // is an open type parameter, and ts-pattern cannot build a `Pattern<>` for
    // a union that still contains one.  Narrowing here keeps every arm fully
    // typed, and `.otherwise` — reached exactly when none of our kinds hit —
    // hands the original message back as the app-level `TSelf`.
    //
    // Each arm also requires the one field only the framework can supply, so a
    // decoded body that merely spells one of these kinds lands in `.otherwise`
    // too — see `isLiveConnection` for why `kind` alone was not enough.
    const envelope = message as WebsocketAcceptCommand | WebsocketServerSignal<TOut, TIn>;
    await match(envelope)
      .with({ kind: 'websocket-accept', actor: P.when(isActorFactory) }, (m) => this.onWebsocketAccept(m))
      .with({ kind: 'websocket-connected', connection: P.when(isLiveConnection) }, (m) => this.onWebsocketConnected(m))
      .with({ kind: 'websocket-data', connection: P.when(isLiveConnection) }, (m) => this.onWebsocketData(m))
      .with({ kind: 'websocket-disconnected', connection: P.when(isLiveConnection) }, (m) => this.onWebsocketDisconnected(m))
      .with({ kind: 'websocket-invalid', connection: P.when(isLiveConnection) }, (m) => this.onWebsocketInvalid(m))
      .with({ kind: 'websocket-connection-stopped' }, isIssuedStopNotice, (m) => this.onWebsocketConnectionStopped(m))
      .otherwise(() => this.onSelfMessage(message as TSelf));
  }

  /* --------------------- dispatch arm handlers -------------------- */

  /**
   * Spawn the per-connection actor as THIS actor's child, so the tree is
   * server → conn-N and supervision/teardown are automatic — with the
   * options the route's policy asked for, which today is its connection
   * mailbox bound (#1432).  Absent options spawn it exactly as before.
   */
  private onWebsocketAccept(command: WebsocketAcceptCommand): void {
    const child = this.context.spawn(command.actor, command.name, command.options);
    // The connection's id is the name it is spawned under (`wireConnection`).
    const notice: WebsocketConnectionStoppedSignal = { kind: 'websocket-connection-stopped', id: command.name };
    issuedStopNotices.add(notice);
    this.context.watchWith(child, notice);
  }

  /*
   * The `_current` bracket around each user hook below is what backs
   * `this.connection` / `this.reply()`.  It is `finally`, not a trailing
   * assignment, because a hook that throws would otherwise strand the
   * pointer and leak one connection's identity into the next event.
   */

  private async onWebsocketConnected(signal: WebsocketConnectedSignal<TOut>): Promise<void> {
    this._clients.set(signal.connection.id, signal.connection);
    this._current = signal.connection;
    try {
      await this.onClientConnected(signal.connection);
    } finally {
      this._current = null;
    }
  }

  private async onWebsocketData(signal: WebsocketDataSignal<TOut, TIn>): Promise<void> {
    this._current = signal.connection;
    try {
      await this.onMessage(signal.message);
    } finally {
      this._current = null;
    }
  }

  /**
   * Only for a client this instance holds.  A restart tears the connection
   * actors down and their `disconnected` signals reach the *new* instance,
   * whose `clients` starts empty: running `onClientDisconnected` there would
   * hand the application a client it was never told had connected.  Keyed on
   * the id, as the reaper is: ids come from a process-wide counter and are
   * never reused, so a stale signal cannot name a live entry.
   */
  private async onWebsocketDisconnected(signal: WebsocketDisconnectedSignal<TOut>): Promise<void> {
    if (!this._clients.has(signal.connection.id)) {
      this.log.debug(
        `WebsocketServerActor: disconnected for ${signal.connection.id}, which this instance never connected — ignored`,
      );
      return;
    }
    await this._endClient(signal.connection, signal.info);
  }

  /**
   * The reaper (#986).  A client still in `clients` once its connection actor
   * has stopped is one whose `disconnected` never arrived — the notice comes
   * after it on the same lane, so for a healthy connection the entry is gone
   * already and this does nothing.  The close the actor recorded went with the
   * lost signal, so the hook hears an abnormal closure.
   */
  private async onWebsocketConnectionStopped(signal: WebsocketConnectionStoppedSignal): Promise<void> {
    const client = this._clients.get(signal.id);
    if (client === undefined) return;
    this.log.warn(
      `WebsocketServerActor: connection ${signal.id} stopped without its disconnected signal reaching the hub — `
        + 'removed it from clients and ran onClientDisconnected',
    );
    await this._endClient(client, { code: 1006, reason: '', initiatedBy: 'error' });
  }

  private async _endClient(client: WebsocketConnection<TOut>, info: WebsocketCloseInfo): Promise<void> {
    this._current = client;
    try {
      await this.onClientDisconnected(client, info);
    } finally {
      this._current = null;
      this._clients.delete(client.id);
    }
  }

  private async onWebsocketInvalid(signal: WebsocketInvalidSignal<TOut>): Promise<void> {
    this._current = signal.connection;
    try {
      await this.onInvalidMessage(signal.connection, signal.error);
    } finally {
      this._current = null;
    }
  }
}

/**
 * A connection the framework built, as opposed to one a decoded body spells.
 *
 * A hub sits at a path a remote node can address, so a body that arrives over
 * the cluster wire reaches `onReceive` like any signal, and dispatching on
 * `kind` alone took `{ kind: 'websocket-connected', connection: { id: 'x' } }`
 * for the real thing: it planted a client whose `close` is not a function, the
 * next `closeAll()` threw, and the hub restarted with every real connection
 * under it — the outcome #713 closed for the receptionist and the singleton
 * manager.  The data, disconnected and invalid signals were as open: a forged
 * one ran `onMessage` with the peer's payload, evicted a live client from
 * `clients`, or reported a connection that does not exist.
 *
 * What a decoded body cannot carry is a function.  No codec produces one, and
 * the refs the cluster revives inside a body (`RefCodec.decodeRefs`) have no
 * `close` or `abort`.  So the hub accepts a connection only in the shape the
 * framework hands it — an `ActorRef` whose `close` and `abort` are callable —
 * and a forgery falls to `onSelfMessage`, which declines it.  A structural
 * test rather than `instanceof` on the implementation class, because the
 * connection is an interface: a stand-in that implements it with no socket
 * behind it is still a connection.
 */
function isLiveConnection(value: unknown): boolean {
  return (
    value instanceof ActorRef
    && typeof (value as { close?: unknown }).close === 'function'
    && typeof (value as { abort?: unknown }).abort === 'function'
  );
}

/**
 * The stop notices hubs registered with `watchWith` (#986).  Module-level, not
 * per instance, because a notice outlives the instance that registered it: a
 * restart tears the connections down and their notices reach the new instance,
 * which must recognise them as the framework's rather than decline them as
 * forgeries.  A `WeakSet`, so a notice nobody delivers costs nothing.
 * Identity is the test for the reason {@link isLiveConnection} gives: no
 * decoded body is one of these objects.
 */
const issuedStopNotices = new WeakSet<object>();

function isIssuedStopNotice(value: unknown): value is WebsocketConnectionStoppedSignal {
  return typeof value === 'object' && value !== null && issuedStopNotices.has(value);
}

/**
 * The accept command's factory — the field that carries the socket, and a
 * function, so for the reason {@link isLiveConnection} gives no decoded body
 * can supply it.  Without it a forged accept asked the hub to spawn whatever
 * the body held, under whatever name it chose, and a name already taken threw
 * on the hub's own stack.
 */
function isActorFactory(value: unknown): boolean {
  return typeof value === 'function';
}

/**
 * Which messages overtake the hub's queue: the `websocket-accept` that hands
 * it an upgraded socket and the `websocket-connected` the new connection's
 * actor reports.
 *
 * Those two because each one is a connection the hub has not started serving
 * yet, waiting on every frame other connections queued before it.  Behind a
 * deep backlog the accept used to run only once that backlog had drained —
 * long enough for the `acceptTimeoutMs` watchdog to close a healthy upgrade
 * with 1013 — and a bound shed the `connected` like any frame, so a client
 * could be served without ever appearing in `clients`.
 *
 * No others, because the order a hub promises per connection is
 * `onClientConnected → onMessage* → onClientDisconnected`.  A `disconnected`
 * that overtook its own connection's queued frames would end the connection
 * before them, and a frame of one connection may not overtake another frame
 * of the same.  Neither control message can break that order: the accept
 * comes before its connection exists, and its actor reports `connected`
 * before it attaches the listeners its frames arrive through.
 *
 * Matched in the same shape `onReceive` dispatches on, never on `kind` alone:
 * a body that only spells one of these kinds would otherwise ride a lane no
 * bound sheds and no capacity counts.  Classification is by message, not by
 * door — the accept arrives through the exempt door and `connected` through a
 * plain `tell`, and both get the same answer either way.
 *
 * Module-level and stateless, as the hook asks: the queue it configures
 * outlives every restart of the hub.
 */
function isHubControlMessage(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false;
  const kind = (message as { kind?: unknown }).kind;
  if (kind === 'websocket-accept') return isActorFactory((message as { actor?: unknown }).actor);
  if (kind === 'websocket-connected') return isLiveConnection((message as { connection?: unknown }).connection);
  return false;
}
