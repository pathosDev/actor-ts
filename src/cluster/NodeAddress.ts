import { randomUuid } from '../util/RandomString.js';
import { MAX_NODE_INCARNATION_LENGTH } from './Constants.js';

/**
 * A node in the cluster is identified by host + port + system name.
 * Stringified as `system@host:port`.
 *
 * An address may additionally carry an **incarnation** — which *process* at
 * that `system@host:port` this address names.  See {@link NodeAddress.incarnation}
 * for what it is for and, more importantly, for what it deliberately is not
 * wired into yet.
 */
export class NodeAddress {
  /**
   * Which incarnation — which process — this address names (#940).
   *
   * `system@host:port` identifies a *slot*, not a process: a pod that restarts
   * onto the same address is a different process wearing the same name, and
   * every rule the cluster has about members is written against the slot.  A
   * per-process identifier is what lets "the node that used to be here" and
   * "the node that is here now" be different subjects.
   *
   * **It drives an announcement, never a refusal.**  Nothing in the merge path
   * compares two incarnations to decide whether a claim is believable, and
   * that is a decision rather than an omission.  The field is *optional* on
   * the wire (see {@link NodeAddressData}), because a required one breaks
   * every one of the eight address-bearing frame fields at once and this wire
   * has no version handshake to break them behind (#823).  An optional field,
   * though, is bypassed by *stripping* it — so a refusal keyed on a mismatch
   * would be a refusal an attacker opts out of, while still being a refusal a
   * legitimate peer of the previous version runs into.  The identifier has to
   * be required before it can carry a rule; carrying it first is what makes
   * that step a wire break and nothing else.
   *
   * What a mismatch does decide is what the merge *announces* about a record
   * it has accepted by the same rules as any other (#1426).  When a record
   * naming one incarnation replaces the stored record of another, and is not
   * itself `down` or `removed`, the previous run is announced `MemberDown`
   * (unless it was down already) and `MemberRemoved` before the new one
   * joins, so the watchers of the previous run's actors are told it is gone
   * (`Cluster.replaceIncarnation`).  Stripping the field opts a record out of
   * that announcement and changes nothing else — it replaces the old record
   * silently, as every record did before — and the announcement gives a
   * sender no reach it lacked: whoever the merge takes such a record from,
   * the address itself or a member with standing, could as well have sent
   * the address `down` outright.
   *
   * Every other use meanwhile is strictly local: this node knows its
   * own incarnation, so a record a peer sends *about this node* can be held to
   * it (`Cluster.withLocalSelfIdentity`).  That direction only ever discards a
   * peer's claim in favour of local truth, which is the one comparison that
   * needs no agreement.
   *
   * Deliberately **outside** {@link toString}, {@link equals} and
   * {@link compareTo}: every map in the cluster is keyed on the string form,
   * the leader is elected by lexicographic order on it, `RefCodec` decides
   * local-vs-remote with `equals`, and a `SeedProvider` yields a `host:port`
   * that cannot know an incarnation.  Folding it into identity would make two
   * views of the same node two nodes.
   */
  constructor(
    public readonly systemName: string,
    public readonly host: string,
    public readonly port: number,
    public readonly incarnation?: string,
  ) {}

  toString(): string {
    return `${this.systemName}@${this.host}:${this.port}`;
  }

  equals(other: NodeAddress): boolean {
    return this.systemName === other.systemName && this.host === other.host && this.port === other.port;
  }

  /** Ordering used by the leader election: lexicographic on the string form. */
  compareTo(other: NodeAddress): number {
    return this.toString().localeCompare(other.toString());
  }

  /**
   * A fresh identifier for one process's run at this address (#940).
   *
   * A UUID rather than a counter or a timestamp for the reason `randomUuid`
   * states: this has to stay distinct from an identifier minted by *another*
   * process, with nothing coordinating the two — and the process it most has to
   * differ from is the one that just died at the same `host:port`, whose clock
   * and whose counter it would otherwise inherit.  It is not an ordering, so
   * nothing may compare two of them for age; the member `version` remains the
   * cluster's logical clock.
   */
  static mintIncarnation(): string {
    return randomUuid();
  }

  /**
   * Whether `value` is an incarnation this node will accept off the wire.
   *
   * A non-empty string within {@link MAX_NODE_INCARNATION_LENGTH}, and no
   * format beyond that — see that constant for why the rule is a length rather
   * than a UUID shape.  Lives here rather than in `WireValidation` so the
   * decode guard and {@link fromJSON} cannot drift apart on what a valid
   * incarnation is.
   */
  static isIncarnation(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= MAX_NODE_INCARNATION_LENGTH;
  }

  /**
   * Whether `value` is a port this node will accept off the wire.
   *
   * A **safe** positive integer, deliberately *not* a TCP port — the same rule
   * `ClusterOptionsValidator` states and for the same reason: under
   * `InMemoryTransport` the port is a synthetic node discriminator (tests use
   * five-digit values), and an address is transport-agnostic.  Whether a port
   * is dialable is `TcpTransport`'s business.
   *
   * *Safe* rather than merely integral, because {@link toString} is what the
   * rest of the cluster identifies a node by and it is not injective over the
   * integers.  `Number.prototype.toString` switches to exponent notation at
   * 1e21, so `port: 1e21` renders as `sys@host:1e+21`, and {@link parse} reads
   * that back with `parseInt` — which stops at the `e` and yields port **1**.
   * An address admitted that way is recorded under one identity and comes back
   * as another, and `peers()` feeds `transportReachesCluster`, which compares
   * exactly those strings (#1515).  Above `Number.MAX_SAFE_INTEGER` there is a
   * second reason: adjacent integers stop being distinct doubles, so two peers
   * that wrote different ports would compare `equals`.  The safe-integer bound
   * is below 1e21 and closes both.
   *
   * Lives here rather than in `WireValidation` for the same reason
   * {@link isIncarnation} does: {@link fromJSON} throws on what the wire guard
   * admits, so a second copy of the rule is a host-killing throw waiting for
   * the two to drift.  `isNodeAddressData` spends this one.
   */
  static isPort(value: unknown): value is number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
  }

  toJSON(): NodeAddressData {
    const data: NodeAddressData = { systemName: this.systemName, host: this.host, port: this.port };
    // Omitted when unset rather than written as `null`, for the reason
    // `Member.toData` omits `removedAt`: an address is on the wire once per
    // member per frame, so an always-present field is a per-member tax whether
    // it carries anything or not.  It also keeps a frame this node composes
    // byte-identical to the previous version's whenever the address has no
    // incarnation, which is what makes the addition invisible to a peer that
    // does not know the field.
    return this.incarnation === undefined ? data : { ...data, incarnation: this.incarnation };
  }

  /**
   * Rebuild an address from its wire form.
   *
   * The declared parameter type is a promise the wire cannot keep: every caller
   * on the receive path hands this whatever `JSON.parse` produced.  A port that
   * arrives as the *string* `"2552"` is the sharp case — `toString()` renders
   * it identically to the number, so it keys every map the same way, but
   * `equals()` compares `===` and never matches.  A node that reads its own
   * address back in that shape stops recognising itself, permanently (#571).
   *
   * Throwing rather than coercing is deliberate: a well-behaved peer never
   * sends this, so there is no shape worth repairing, and the transport's
   * frame guard rejects malformed addresses before they get here. This is the
   * backstop for the paths that reach it another way.
   *
   * `port` is checked by {@link isPort} — a **safe positive integer, not a TCP
   * port** — which is the one place that rule lives, so this and the wire
   * guard cannot disagree about what an address is.
   *
   * `incarnation` is optional and validated only when present: a peer running a
   * version that predates the field sends none, and refusing its addresses
   * would turn an added field into a mixed-version partition (#940).
   */
  static fromJSON(data: NodeAddressData): NodeAddress {
    const { systemName, host, port, incarnation } = data ?? {};
    if (
      typeof systemName !== 'string'
      || systemName.length === 0
      || typeof host !== 'string'
      || host.length === 0
      || !NodeAddress.isPort(port)
      || (incarnation !== undefined && !NodeAddress.isIncarnation(incarnation))
    ) {
      throw new Error(
        `Invalid node address: expected { systemName: string, host: string, `
          + `port: positive integer up to ${Number.MAX_SAFE_INTEGER}, `
          + `incarnation?: string of 1..${MAX_NODE_INCARNATION_LENGTH} chars }, `
          + `got ${JSON.stringify(data)}`,
      );
    }
    return new NodeAddress(systemName, host, port, incarnation);
  }

  /**
   * Parse a string of the form `system@host:port`.
   *
   * Yields no incarnation, and cannot: the string form is what a seed list, a
   * `SeedProvider` and an operator's config carry, and none of them knows which
   * process is currently answering at that address.
   *
   * A URI scheme in front — `actor-ts://my-app@host:port` — is refused rather
   * than read into the system name (#941).  The prefix belongs to actor
   * *paths*; folded into the address it yields `systemName:
   * 'actor-ts://my-app'`, which never equals the `my-app` a `Cluster` derives
   * from `system.name`, so a transport built from such an address announces an
   * identity no member is stored under and the cluster never converges — with
   * nothing louder than warnings to say why.  An old TLS recipe printed exactly
   * that line, so the trap is one an operator can be led into.
   */
  static parse(s: string): NodeAddress {
    const at = s.indexOf('@');
    const colon = s.lastIndexOf(':');
    if (at < 0 || colon <= at) throw new Error(`Invalid node address: ${s}`);
    const systemName = s.slice(0, at);
    const scheme = systemName.indexOf('://');
    if (scheme >= 0) {
      throw new Error(
        `Invalid node address: ${s} — a node address has the form system@host:port `
          + `and carries no URI scheme ('${systemName.slice(0, scheme + 3)}' belongs to actor paths); `
          + `write ${s.slice(scheme + 3)}`,
      );
    }
    const host = s.slice(at + 1, colon);
    // Digits and nothing else.  `parseInt` stops at the first non-digit, so
    // `my-app@host:2552/system/receptionist` — an actor path where a node
    // address belongs — read as port 2552 with the rest dropped without a word,
    // the same quiet mis-read the scheme refusal above closes.
    const portText = s.slice(colon + 1);
    const digits = /^\d+/.exec(portText)?.[0] ?? '';
    if (digits === '') throw new Error(`Invalid port in node address: ${s}`);
    if (digits.length < portText.length) {
      throw new Error(
        `Invalid port in node address: ${s} — a node address has the form system@host:port `
          + `and ends at the port; '${portText.slice(digits.length)}' follows it (write ${s.slice(0, colon + 1 + digits.length)})`,
      );
    }
    return new NodeAddress(systemName, host, parseInt(digits, 10));
  }
}

export type NodeAddressData = {
  readonly systemName: string;
  readonly host: string;
  readonly port: number;
  /**
   * Which process at this address, when the sender knows (#940).
   *
   * Optional so that a peer predating the field is still understood and a peer
   * predating it still understands us — see {@link NodeAddress.incarnation} for
   * why that same optionality is exactly what stops a merge rule from being
   * keyed on it yet.
   */
  readonly incarnation?: string;
};
