import type { Scheduler } from '../../Scheduler.js';
import { match, P } from 'ts-pattern';
import { ActorPath } from '../../ActorPath.js';
import { ActorRef } from '../../ActorRef.js';
import type { Cluster } from '../Cluster.js';
import { NodeAddress } from '../NodeAddress.js';
import { DeadLetter } from '../../SystemMessages.js';
import { singletonProxyName } from '../../internal/SystemPaths.js';
import {
  changesSingletonHost,
  envelopeSenderPath,
  singletonHost,
  singletonManagerPath,
  type SingletonDeliver,
} from './ClusterSingletonManager.js';
import { DEFAULT_BUFFER_SIZE } from './StartSingletonOptions.js';
import type { SingletonKey } from './SingletonKey.js';

/**
 * Where a role the proxy is addressed with came from: code — `withRole(…)`, or
 * the `SingletonKey` the actor class declares — or
 * `actor-ts.cluster.singleton.role`.
 *
 * The proxy has to carry it because it is memoised per `typeName` and both
 * `start()` and `ref()` reach the same instance.  Without a provenance the only
 * tiebreak left when the two doors disagree is arrival order, and that inverts
 * the project-wide **explicit > HOCON** precedence for whichever ordering puts
 * `ref()` first (#855).
 */
export type SingletonRoleOrigin = 'explicit' | 'configured';

/**
 * Location-transparent handle to a cluster-wide singleton.  Every call to
 * `tell` looks up the current host and forwards to that node's
 * ClusterSingletonManager (via direct `tell` if local, via envelope if
 * remote).  Messages sent before the cluster has a host are buffered and
 * drained on the first cluster event that can have produced one — see
 * {@link changesSingletonHost}.
 *
 * The proxy extends ActorRef<T> so it can be passed anywhere an ActorRef is
 * expected (e.g. as a sender for ask patterns).  It is not backed by a real
 * actor — it is a thin forwarder.
 */

export class ClusterSingletonProxy<TCommand> extends ActorRef<TCommand> {
  readonly path: ActorPath;
  private buffer: TCommand[] = [];
  private unsubscribe: (() => void) | null = null;
  private forwarding = true;
  private warnedMissingHost = false;
  private warnedBufferFull = false;
  /** Messages dropped because the no-host buffer was full — useful for metrics. */
  droppedCount = 0;

  constructor(
    private readonly cluster: Cluster,
    private readonly key: SingletonKey<TCommand>,
    /**
     * This node's manager, resolved per delivery rather than captured.  A
     * proxy handed out by `ClusterSingleton.ref` predates any local `start()`
     * — and a `start()` may follow on this node later — so a captured ref
     * would either be impossible to obtain or permanently stale.
     */
    private readonly localManager: () => ActorRef | null,
    /**
     * Role restriction, if any — must be the same one the managers were
     * started with, or this proxy and they disagree about who hosts.
     * Defaults to the key's, which is why the key carries it.
     */
    private role: string | undefined = key.role,
    /**
     * Which layer {@link role} came from.  Only consulted by
     * {@link _adoptRole}, and meaningless while `role` is `undefined` — the
     * default matches the default above, where the role is the key's and the
     * key is code.
     */
    private roleOrigin: SingletonRoleOrigin = 'explicit',
    /** Cap on the no-host buffer.  See {@link DEFAULT_BUFFER_SIZE}. */
    private readonly bufferSize: number = DEFAULT_BUFFER_SIZE,
  ) {
    super();
    // Synthetic — no actor is spawned here.  The path exists so logs and dead
    // letters name the proxy somewhere plausible, alongside the manager it
    // fronts.
    this.path = new ActorPath('', null, cluster.system.name)
      .child('system')
      .child('cluster')
      .child('singleton')
      .child(singletonProxyName(key.typeName));
    this.unsubscribe = cluster.subscribe((evt) =>
      match(evt)
        .with(P.when(changesSingletonHost), () => this.onSingletonHostMayHaveChanged())
        .otherwise(() => this.onOtherClusterEvent()),
    );
    // Drain in case a leader is already known by the time we start.
    queueMicrotask(() => this.drainBuffer());
  }

  override tell(message: TCommand, sender: ActorRef | null = null): void {
    if (!this.forwarding) return;
    const hostOpt = singletonHost(this.cluster, this.role);
    if (hostOpt.isNone()) {
      this.bufferUntilHosted(message, sender);
      return;
    }
    this.deliver(message, hostOpt.value.address, sender);
  }

  /**
   * @internal This node's `actor-ts.actor.ask-timeout` (#863).
   *
   * Worth having even though the proxy buffers: an ask that arrives while
   * nothing hosts the singleton spends its whole deadline in the buffer, so
   * the configured value is exactly what decides whether it survives a
   * hand-over.
   */
  override _defaultAskTimeoutMs(): number {
    return this.cluster.system._defaultAskTimeoutMs;
  }

  override _virtualScheduler(): Scheduler | null {
    return this.cluster.system._virtualScheduler;
  }

  /**
   * Hold a message until a host appears — but only up to `bufferSize`.
   *
   * "No host yet" is normally momentary, which is why buffering is the right
   * answer at all.  What is not bounded is how long it can last: unreachable
   * seeds, or a partition in which this node sees nobody, hold the cluster
   * there for the length of the outage while the application keeps sending.
   * Unbounded, that is a memory leak that ends the process; bounded, it is
   * message loss that says so in the log.
   *
   * Drops the *newest* rather than evicting the oldest: the buffer exists to
   * preserve the order a caller sent in, and dropping from the front would
   * hand the singleton a torn prefix of it.
   *
   * `sender` is threaded in only to attribute the drop.  Nothing is done with
   * it on the *buffered* path, because the proxy does not forward a sender in
   * the first place — a `deliver` puts the body on the wire and the manager
   * hands it on unattributed.  What is repairable here is the letter.
   */
  private bufferUntilHosted(message: TCommand, sender: ActorRef | null): void {
    if (this.buffer.length >= this.bufferSize) {
      this.droppedCount++;
      if (!this.warnedBufferFull) {
        this.warnedBufferFull = true;
        this.cluster.system.log.warn(
          `singleton '${this.key.typeName}': no node is hosting it and the proxy buffer is full `
            + `(${this.bufferSize}) — dropping to dead letters until a host appears.  Raise the cap `
            + 'with `StartSingletonOptions.withBufferSize(n)` if this is a long election, or check '
            + 'why the cluster has no host.',
        );
      }
      this.cluster.system.deadLetters.tell(new DeadLetter(message, sender, this));
      return;
    }
    this.buffer.push(message);
  }

  /**
   * A singleton is not stopped by poisoning its proxy — the proxy is a
   * forwarder, not the actor.  `ActorRef.stop()` means "send a PoisonPill to
   * the target" everywhere else, and doing that here would kill whatever the
   * current leader happens to be hosting.  Overridden to say so instead.
   */
  override stop(): void {
    this.cluster.system.log.warn(
      `singleton '${this.key.typeName}': stop() on the ref is a no-op — `
        + 'use `cluster.singleton.stop(key)` to take this node out of rotation',
    );
  }

  /**
   * @internal Learn the role from a later, better-informed caller.
   *
   * A proxy is memoised per `typeName`, so the first caller wins the
   * construction — and that may be a bare `ref('name')`, which knows no role of
   * its own, ahead of the `start()` that does.  Learning it late is the
   * difference between routing at the right node and silently routing at the
   * leader.
   *
   * `undefined` never *erases* a known role, for the mirror-image reason: a
   * later bare `ref()` is uninformed, not authoritative.
   *
   * Arbitration is by {@link SingletonRoleOrigin}, not by arrival order, and
   * that distinction is the whole point: a configured role and an explicit one
   * are not peers, so "keep the first" resolves the pair one way when `ref()`
   * ran first and the other way when `start()` did.  An explicit role therefore
   * *replaces* a configured one and a configured one arriving second is
   * discarded in silence — both are the documented **explicit > HOCON**
   * precedence resolving, and neither is worth a line in the operator's log.
   * Two roles from the *same* layer is the genuine misconfiguration — one
   * singleton cannot be restricted two ways — so that still warns and keeps the
   * first (#855).
   */
  _adoptRole(role: string | undefined, origin: SingletonRoleOrigin): void {
    if (role === undefined) return;
    if (role === this.role) {
      // Same role, firmer provenance.  Recording the upgrade is what lets a
      // *third*, differing explicit role still be judged a conflict rather than
      // silently replacing a role code has already confirmed.
      if (origin === 'explicit') this.roleOrigin = 'explicit';
      return;
    }
    if (this.role === undefined) {
      this.role = role;
      this.roleOrigin = origin;
      return;
    }
    if (origin === this.roleOrigin) {
      this.cluster.system.log.warn(
        `singleton '${this.key.typeName}': already addressed with role '${this.role}', `
          + `ignoring conflicting role '${role}' — one singleton cannot be restricted to two roles`,
      );
      return;
    }
    if (origin === 'explicit') {
      this.role = role;
      this.roleOrigin = 'explicit';
      return;
    }
    // A configured role behind an explicit one.  Nothing to do and nothing to
    // say: the file lost to code, which is the precedence working.
  }

  /**
   * @internal Stop forwarding and unsubscribe from cluster events.
   *
   * What the no-host buffer still holds is dead-lettered here rather than
   * dropped with the proxy (#1298), the same answer `ShardRegion.postStop`
   * gives its routing buffer: nothing will drain it once the proxy stops
   * listening for a host.  With a `null` sender, because the buffer never
   * held one.
   */
  _stopForwarding(): void {
    this.forwarding = false;
    this.unsubscribe?.();
    this.unsubscribe = null;
    const held = this.buffer.splice(0, this.buffer.length);
    for (const message of held) {
      this.cluster.system.deadLetters.tell(new DeadLetter(message, null, this));
    }
  }

  /** True if at least one message is currently buffered. */
  hasPending(): boolean {
    return this.buffer.length > 0;
  }

  private deliver(message: TCommand, hostAddress: NodeAddress, sender: ActorRef | null): void {
    if (!hostAddress.equals(this.cluster.selfAddress)) {
      this.cluster._sendEnvelope(hostAddress, {
        kind: 'envelope',
        // `hostAddress.systemName`, not this node's: the manager path embeds the
        // *hosting* system's name, and a cluster's members do not have to share
        // one — `MultiNodeSpec` names every node's system after its role so a
        // test can tell them apart.  Addressed with the sender's name, the frame
        // misses the recipient's per-path handler and falls through to
        // `Cluster.dispatchEnvelope`'s generic path resolution, which hands the
        // manager the bare user body instead of a `singleton-deliver` — so the
        // manager logs it as unrecognised and drops it, with nothing on the
        // dead-letter stream to say a message was lost (#949).
        to: singletonManagerPath(hostAddress.systemName, this.key.typeName),
        // The sender crosses the wire, so the instance sees it as
        // `context.sender` and a dead letter on the far side names it (#1211).
        from: envelopeSenderPath(sender),
        body: message,
      });
      return;
    }
    const manager = this.localManager();
    if (manager) {
      const payload: SingletonDeliver = { kind: 'singleton-deliver', body: message };
      manager.tell(payload as never, sender);
      return;
    }
    this.onMissingHost(message, sender);
  }

  /**
   * This node is the elected host but runs no manager, so nothing anywhere is
   * hosting the singleton.  Dead-letter rather than buffer: unlike "no host
   * yet" — which the buffer above handles and a host-changing event drains —
   * this state does not heal on its own, it heals when someone changes the
   * deployment, so a buffer would just grow.  The warning is latched so a hot
   * path cannot flood the log.
   */
  private onMissingHost(message: TCommand, sender: ActorRef | null): void {
    if (!this.warnedMissingHost) {
      this.warnedMissingHost = true;
      const scope = this.role === undefined ? 'every node that may become leader' : `every node carrying role '${this.role}'`;
      this.cluster.system.log.warn(
        `singleton '${this.key.typeName}': this node is the elected host but never called `
          + '`cluster.singleton.start(...)`, so no node is hosting the singleton and messages are '
          + `dead-lettering — a ref() proxy cannot host.  Call start() on ${scope}.`,
      );
    }
    this.cluster.system.deadLetters.tell(new DeadLetter(message, sender, this));
  }

  /**
   * A host-changing event landed, so whatever is buffered may be routable now.
   *
   * This used to be `LeaderChanged` alone, which left a buffer that never
   * drained rather than one that drained late (#637): a role-restricted
   * singleton on a cluster whose only member is a role-less leader buffers
   * every `tell`, and the first role-carrying member to join changes no
   * leader — so nothing fired, and those messages sat there indefinitely
   * while every `tell` sent afterwards routed normally.
   */
  private onSingletonHostMayHaveChanged(): void {
    this.drainBuffer();
  }

  private onOtherClusterEvent(): void {
    /* Not "nothing else can move the host": `MemberUnreachable` can, and is
       deliberately not acted on — draining to a host the managers have not
       promoted would hand every buffered message to a node that will
       dead-letter it.  See `changesSingletonHost`. */
  }

  private drainBuffer(): void {
    const hostOpt = singletonHost(this.cluster, this.role);
    if (hostOpt.isNone() || this.buffer.length === 0) return;
    const hostAddress = hostOpt.value.address;
    const drained = this.buffer.splice(0, this.buffer.length);
    // The overflow warning latches so a hot path cannot flood the log, but the
    // condition it reports genuinely recovers — unlatch it here so a second,
    // later outage is reported too rather than passing silently.
    this.warnedBufferFull = false;
    // `null` sender, because the buffer never held one: the proxy stores bare
    // messages, since a `deliver` puts the body on the wire unattributed
    // anyway.  A drained message that dead-letters therefore names no sender —
    // truthfully, rather than by naming the wrong one.
    for (const message of drained) this.deliver(message, hostAddress, null);
  }
}
