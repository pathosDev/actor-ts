import type { Config } from '../../config/Config.js';
import type { Cancellable, Scheduler } from '../../Scheduler.js';
import type { Lease } from '../Lease.js';
import {
  DEFAULT_K8S_OPERATION_TIMEOUT_MS,
  DEFAULT_LEASE_NAME_MAX_LENGTH,
  DEFAULT_SERVICE_ACCOUNT_CA_PATH,
  DEFAULT_SERVICE_ACCOUNT_NAMESPACE_PATH,
  DEFAULT_SERVICE_ACCOUNT_TOKEN_PATH,
  DEFAULT_TOKEN_RELOAD_INTERVAL_MS,
  KubernetesLeaseOptionsValidator,
  withKubernetesLeaseConfigDefaults,
} from './KubernetesLeaseOptions.js';
import type { KubernetesLeaseOptions, KubernetesLeaseOptionsType } from './KubernetesLeaseOptions.js';
import { truncateLeaseName } from './LeaseName.js';
import {
  createLease,
  createMountedCredentialLoader,
  deleteLease,
  getLease,
  K8sLeaseError,
  updateLease,
  type K8sCallOptions,
  type K8sCredentials,
  type K8sLeaseObject,
  type MountedCredentialLoader,
} from './K8sApi.js';

/**
 * A credential the caller supplied as a complete triple.  It carries no
 * freshness state at all, and that is the point: a token handed to the
 * constructor cannot be re-read from anywhere, so ageing it out would only
 * replace it with itself and retrying a rejected one would spin.
 */
type ExplicitCredentials = {
  readonly kind: 'explicit';
  readonly credentials: K8sCredentials;
};

/**
 * A credential read from the Pod's ServiceAccount mount.  This one does go
 * stale — the projected token is time-bound and the kubelet rewrites the
 * file — so the read is stamped with when it happened and with the token
 * file's mtime, the two facts that decide whether the copy in hand may
 * still be sent.
 */
type InClusterCredentials = {
  readonly kind: 'in-cluster';
  readonly credentials: K8sCredentials;
  /** `Date.now()` at the read that produced this copy. */
  readonly loadedAt: number;
  /** The token file's `mtimeMs` immediately before that read, `null` when unavailable. */
  readonly tokenModifiedAt: number | null;
};

/** Either credential source, tagged with which one it is. */
type ResolvedCredentials = ExplicitCredentials | InClusterCredentials;

/**
 * One moment, read off two clocks.  The TTL is judged on both and runs out as
 * soon as either says so — see {@link KubernetesLease.checkAlive}.
 */
type Instant = {
  /** `performance.now()`: only moves forwards, so an NTP step cannot stretch a TTL measured on it. */
  readonly monotonic: number;
  /**
   * The wall clock: the one the record's `renewTime` is written in, and the one
   * that still counts the time a suspended host lost — the monotonic clock
   * stops along with the host.
   */
  readonly wall: number;
};

/**
 * The wall half is read with `Date.now()` on purpose and stays on the
 * `WallClockRatchet` ledger: it is the `renewTime` other pods judge the record
 * by, so no scheduler or injected clock may stand in for it (#937).
 */
function instantNow(): Instant {
  return { monotonic: performance.now(), wall: Date.now() };
}

/**
 * True for the two statuses that reject the **credential** rather than the
 * request.  Read off `K8sLeaseError.response` here rather than special-cased
 * inside the CRUD wrappers, which stay status-mapping-only as their JSDoc
 * promises.
 *
 * 403 counts alongside 401 even though it usually means RBAC: an expired
 * bearer token surfaces as either depending on the authenticator chain, and
 * being wrong costs one extra request on a path that is already failing —
 * whereas missing the 401 costs a coordination outage that no retry clears.
 */
function isCredentialRejection(error: unknown): boolean {
  if (!(error instanceof K8sLeaseError)) return false;
  return error.response.status === 401 || error.response.status === 403;
}

/**
 * Lease backed by a Kubernetes `coordination.k8s.io/v1/Lease` object.
 * Self-contained — speaks the K8s REST API directly, no client-library
 * dependency.  Designed for use behind `ClusterSingleton` so split-brain
 * is impossible: at most one Pod can hold the lease at a time, K8s
 * arbitrates via optimistic concurrency control.
 *
 * That guarantee rests on `name`, `owner` and `ttlMs` being present, so the
 * constructor rejects a missing one with `OptionsError` rather than starting
 * up half-configured (#596) — without an `owner` the CREATE/PUT carries no
 * `spec.holderIdentity` and every Pod's `acquire()` succeeds against the same
 * object.  `namespace` is checked one step later, at the first API call, only
 * because it may legitimately come from the Pod's own ServiceAccount mount
 * and that file cannot be read from a synchronous constructor (#859).
 *
 * Lifecycle:
 *
 *   1. **acquire()** — GET the lease object.  If it doesn't exist, CREATE
 *      it with `holderIdentity = options.owner`.  If it does exist and
 *      either it's already ours or the previous holder's `renewTime + ttl`
 *      has passed, PUT a new spec with our owner + a fresh
 *      `acquireTime` / `renewTime`.  Returns true on success, false on a
 *      live conflict.  Optimistic-write 409 conflicts are retried up to
 *      `acquireRetries` times.
 *
 *   2. **renewal loop** — every `renewalIntervalMs` (default a third of
 *      the TTL with a 500 ms floor, capped at half the TTL),
 *      PUT a bumped `renewTime`.  At most one renewal PUT is ever
 *      outstanding, and a rejected one is re-read before ownership is
 *      given up (#761), so only a *foreign* holder, a deleted object or
 *      an unanswerable API server fires `onLost(reason)`.
 *
 *   3. **release()** — DELETE the lease, conditional on the
 *      `resourceVersion` this holder last wrote, and only while the TTL
 *      has not run out (#1659): a record another pod took is never
 *      deleted, and a refused precondition is a clean release, not an
 *      error.  404 is treated as success.  Cancels the renewal timer
 *      first, and rejects if the DELETE itself fails — the record is then
 *      still claimed on the server while this process has dropped it,
 *      which callers must be able to see.
 *
 * Credentials are resolved per interaction and their lifetime depends on
 * where they came from (#760): an explicitly supplied triple is static, the
 * Pod's mounted ServiceAccount token is re-read on `tokenReloadIntervalMs`
 * and immediately on a 401/403.  See {@link resolveCredentials}.
 *
 * Failure modes that fire `onLost`:
 *   - A renewal tick that finds the TTL already run out since the last
 *     write the API server accepted was sent — the event loop stalled, or
 *     the previous renewal PUT is still hanging on the wire.  No PUT is
 *     sent: another pod may hold the lease by now (#937).
 *   - A rejected renewal PUT whose re-read shows a different
 *     `holderIdentity` — someone else won a race after we read the
 *     resourceVersion.
 *   - A rejected renewal PUT whose re-read finds no lease object at all —
 *     someone deleted it.
 *   - Network error during renewal that the renewal-loop's retry budget
 *     can't absorb, including a failed re-read: ownership that cannot be
 *     confirmed may not be assumed.
 *   - PUT during renewal returns 401/403 **again** after the credential
 *     was re-read — a revocation rather than an expiry.
 *   - The K8s API server is unreachable for longer than `ttlMs`.
 *
 * A 409 whose re-read still names this owner is deliberately *not* one of
 * them: that is this holder conflicting with its own earlier write, and
 * the record is still ours (#761).
 */
export class KubernetesLease implements Lease {
  private readonly renewalIntervalMs: number;
  private readonly tokenReloadIntervalMs: number;
  private renewalTimer: Cancellable | ReturnType<typeof setInterval> | null = null;

  /**
   * Where the renewal cadence is armed, when the caller supplied a scheduler.
   *
   * Only the cadence.  A `KubernetesLease` talks to a real API server, so its
   * requests, their timeouts and the token reload interval stay on real time —
   * virtualizing those would mean pretending an HTTP call had returned (#1424).
   * So does the TTL deadline: the record it guards is judged by other pods'
   * clocks, which no scheduler here can advance (#937).
   */
  private readonly scheduler: Scheduler | null;
  /**
   * The renewal currently on the wire, or `null` when none is — the guard
   * that keeps two renewals from overlapping (#761).
   *
   * `setInterval` fires on wall-clock cadence, not on completion, so a
   * request that outlives `renewalIntervalMs` is *joined* by the next tick
   * rather than replacing it.  That is ordinary rather than exotic here:
   * the default interval is `ttlMs / 3` — 5 s at the 15 s TTL the docs
   * recommend — while the HTTP client's own timeout is 10 s, so a single
   * request may legitimately span two ticks.  Both writes are then built
   * from the same `currentLease` snapshot and carry the same
   * `metadata.resourceVersion`, so the API server's optimistic concurrency
   * rejects one of *this holder's own* writes.
   *
   * Skipping the overlapping tick rather than queueing it is deliberate: a
   * renewal carries nothing the next one will not carry, so a coalesced
   * tick would only duplicate a write that is already in flight, and the
   * loop resumes on the following tick either way.
   *
   * It holds the promise rather than a boolean so the slot can be cleared
   * by *identity*.  `release()` and `fireLost()` both drop the lease while
   * a PUT may still be on the wire, and a fresh `acquire()` on the same
   * instance — which is exactly what `ClusterSingletonManager` does — can
   * start a new renewal before that PUT settles.  A boolean reset would
   * then clear the new renewal's guard on the old one's completion, which
   * is the overlap this field exists to prevent.
   */
  private renewalInFlight: Promise<void> | null = null;
  private held = false;
  /**
   * When the last write the API server accepted from this holder was *sent* —
   * the instant its `renewTime` was stamped, before the request went out.
   *
   * The TTL is measured from here, not from the response: other pods count the
   * record's lifetime from that `renewTime`, so counting from the answer would
   * trust the lease for one round trip longer than they do.  Only a write this
   * process saw accepted moves it; a 409 re-read that finds this owner still on
   * the record does not.
   */
  private acceptedWriteSentAt: Instant | null = null;
  private currentLease: K8sLeaseObject | null = null;
  private readonly onLostHandlers = new Set<(reason: string) => void>();
  private cachedCredentials: ResolvedCredentials | null = null;
  private readonly credentialLoader: MountedCredentialLoader;

  private readonly operationTimeoutMs: number;
  /**
   * The object name actually sent to the API server — {@link options}'s `name`,
   * truncated once here if it is longer than `leaseNameMaxLength` (#859).
   *
   * Resolved in the constructor rather than per call so every path uses one
   * name: an acquire that created `foo-<hash>` and a release that deleted `foo`
   * would leave the record claimed on the server by a process that thinks it
   * let go.
   */
  private readonly leaseName: string;
  /** Client override and per-request timeout, resolved once and forwarded to every CRUD call. */
  private readonly callOptions: K8sCallOptions;

  private readonly options: KubernetesLeaseOptionsType;

  /**
   * @param config Where `actor-ts.coordination.lease` and its `kubernetes`
   *   sub-block are read from.  Unset loads the chain `ActorSystem.create`
   *   uses; pass `system.config` where a system is in scope, so the lease reads
   *   what the rest of the node does, overrides included — a handed config is
   *   the only one read (#1454).  See `InMemoryLease`'s constructor.
   */
  constructor(options: KubernetesLeaseOptions = {}, config?: Config) {
    // HOCON layers UNDER the caller's options and ABOVE the built-in defaults,
    // and is applied before validation so a bad `operation-timeout` in a config
    // file is rejected exactly like a bad one in code (#859).
    this.options = withKubernetesLeaseConfigDefaults(options as KubernetesLeaseOptionsType, config);
    // Required-ness first, domain validity second — a missing field must be
    // reported as missing, not as a domain violation of `undefined`.
    const validator = new KubernetesLeaseOptionsValidator();
    validator.validateRequired(this.options);
    validator.validate(this.options);
    // A third of the TTL with a 500 ms floor, and never more than half of it: a
    // renewal that only comes round after the deadline gives the lease up
    // (#937), so the floor alone would lose any TTL of 500 ms or less on its
    // first tick.  An interval set explicitly is taken as given.
    this.renewalIntervalMs =
      this.options.renewalIntervalMs
      ?? Math.max(1, Math.min(Math.max(500, Math.floor(this.options.ttlMs / 3)), Math.floor(this.options.ttlMs / 2)));
    this.scheduler = this.options.scheduler ?? null;
    this.tokenReloadIntervalMs = this.options.tokenReloadIntervalMs ?? DEFAULT_TOKEN_RELOAD_INTERVAL_MS;
    this.operationTimeoutMs = this.options.operationTimeoutMs ?? DEFAULT_K8S_OPERATION_TIMEOUT_MS;
    this.leaseName = truncateLeaseName(this.options.name, this.options.leaseNameMaxLength ?? DEFAULT_LEASE_NAME_MAX_LENGTH);
    this.callOptions = { client: this.options.client, timeoutMs: this.operationTimeoutMs };
    // The mount paths are read here and not inside the loader so an injected
    // `credentialLoader` still replaces the source whole — the seam is what
    // makes the in-cluster branch reachable from a test at all (#760).
    this.credentialLoader =
      this.options.credentialLoader
      ?? createMountedCredentialLoader({
        namespacePath: this.options.namespacePath ?? DEFAULT_SERVICE_ACCOUNT_NAMESPACE_PATH,
        tokenPath: this.options.tokenPath ?? DEFAULT_SERVICE_ACCOUNT_TOKEN_PATH,
        caPath: this.options.caPath ?? DEFAULT_SERVICE_ACCOUNT_CA_PATH,
      });
  }

  /**
   * The namespace this lease addresses: the configured one, else the one the
   * Pod's ServiceAccount mount reported.
   *
   * The mount's `defaultNamespace` has been read since the adapter was written
   * and used by nothing — `K8sApi`'s own JSDoc claimed a fallback that did not
   * exist. Making it real is what gives `namespace-path` something to do, and
   * it is the value an in-cluster Pod almost always wants: the namespace it is
   * running in.
   *
   * It cannot be resolved in the constructor, because reading the mount is
   * asynchronous, so the failure lands at the first API call instead. That is
   * one step later than #596's other required fields and deliberately so: those
   * three, left unset, disable mutual exclusion silently, while a missing
   * namespace stops every request with the error below.
   */
  private namespaceOf(credentials: K8sCredentials): string {
    const namespace = this.options.namespace ?? credentials.defaultNamespace;
    if (namespace === undefined || namespace.length === 0) {
      throw new Error(
        'KubernetesLease: no namespace available.  Either set `namespace` (in code or as '
          + 'actor-ts.coordination.lease.kubernetes.namespace), or run inside a Pod whose '
          + 'ServiceAccount mount carries one.',
      );
    }
    return namespace;
  }

  /**
   * Resolve credentials, distinguishing the two sources by **lifetime** and
   * not only by shape (#760).
   *
   * Either source is still used **whole** (#599).  The per-field `??` merge
   * that predates this let a caller-supplied `apiServerUrl` be paired with
   * the Pod's mounted ServiceAccount token, i.e. the cluster's own bearer
   * credential sent to a host the operator named.
   * `KubernetesLeaseOptionsValidator` rejects a partial triple at
   * construction; keeping the invariant here too means no future caller can
   * reintroduce the mix by reaching past the validator.
   *
   * What differs per source is how long a resolved copy may be reused.  An
   * explicit triple is memoised for the process lifetime because it is
   * static by construction.  A mounted credential is not: the projected
   * token is time-bound, so a copy is reused for at most
   * `tokenReloadIntervalMs`, after which the token file's mtime decides
   * between another interval on the same bytes and a fresh read.  Memoising
   * *that* one forever is what turned a single expired token into a
   * coordination outage no retry could clear — `ClusterSingletonManager`
   * re-acquires on the same lease instance, so every attempt replayed the
   * same dead bearer token until the process was restarted.
   */
  private async resolveCredentials(): Promise<ResolvedCredentials> {
    const cached = this.cachedCredentials;
    if (cached !== null) {
      if (cached.kind === 'explicit') return cached;
      const revalidated = await this.revalidateInClusterCredentials(cached);
      if (revalidated !== null) {
        this.cachedCredentials = revalidated;
        return revalidated;
      }
    }
    const loaded = await this.loadCredentials();
    this.cachedCredentials = loaded;
    return loaded;
  }

  /**
   * Decide whether a cached mount read may be served again: the same
   * credential with its clock restarted, or `null` for "read the mount
   * again".
   *
   * Within the interval nothing is checked at all — that is what keeps the
   * cost of a short interval to a `stat` rather than three file reads.  An
   * unavailable mtime reads as *moved*, since a check that exists to skip
   * work must fall back to doing the work when it cannot be performed.
   */
  private async revalidateInClusterCredentials(cached: InClusterCredentials): Promise<InClusterCredentials | null> {
    if (Date.now() - cached.loadedAt < this.tokenReloadIntervalMs) return cached;
    const tokenModifiedAt = await this.credentialLoader.tokenModifiedAt();
    if (tokenModifiedAt === null || tokenModifiedAt !== cached.tokenModifiedAt) return null;
    return { ...cached, loadedAt: Date.now() };
  }

  /** Read whichever credential source is configured, whole. */
  private async loadCredentials(): Promise<ResolvedCredentials> {
    if (this.options.apiServerUrl && this.options.authToken && this.options.caCert) {
      return {
        kind: 'explicit',
        credentials: {
          apiServerUrl: this.options.apiServerUrl,
          authToken: this.options.authToken,
          caCert: this.options.caCert,
        },
      };
    }
    const mounted = await this.credentialLoader.read();
    if (!mounted) {
      throw new Error(
        'KubernetesLease: no credentials available.  Either supply apiServerUrl '
          + '+ authToken + caCert, or run inside a Pod with a mounted ServiceAccount '
          + `(expected a token at ${this.options.tokenPath ?? DEFAULT_SERVICE_ACCOUNT_TOKEN_PATH}).`,
      );
    }
    return {
      kind: 'in-cluster',
      credentials: mounted.credentials,
      loadedAt: Date.now(),
      tokenModifiedAt: mounted.tokenModifiedAt,
    };
  }

  /**
   * Run one credentialed interaction with the API server, retrying it
   * exactly once against a freshly read credential when the first attempt
   * came back 401/403 (#760).
   *
   * Only the in-cluster source retries.  A caller-supplied token has no
   * second copy to read, so retrying it would send the same rejected bearer
   * token twice and turn one failing request into two — which is also what
   * bounds this against a retry loop.
   *
   * A retry that is itself rejected drops the cache before it rethrows.
   * Leaving a credential the API server has just refused as the memo the
   * next attempt starts from is precisely the defect being fixed: the
   * caller above is a 5-second re-acquire loop, and the cache is what
   * decides whether that loop can ever recover.
   */
  private async withFreshCredentials<T>(operation: (credentials: K8sCredentials) => Promise<T>): Promise<T> {
    const resolved = await this.resolveCredentials();
    try {
      return await operation(resolved.credentials);
    } catch (e) {
      if (resolved.kind !== 'in-cluster' || !isCredentialRejection(e)) throw e;
      this.cachedCredentials = null;
      const reloaded = await this.resolveCredentials();
      try {
        return await operation(reloaded.credentials);
      } catch (retryFailure) {
        if (isCredentialRejection(retryFailure)) this.cachedCredentials = null;
        throw retryFailure;
      }
    }
  }

  async acquire(): Promise<boolean> {
    return (await this.acquireWithToken()) !== null;
  }

  /**
   * Fencing-token variant: returns a backend-issued token assembled
   * from the K8s `Lease` object's `metadata.resourceVersion` and the
   * `spec.leaseTransitions` counter — both monotonically bumped by
   * the API server on every successful PUT.  The combination is
   * unique per acquire across the lease's lifetime, so a
   * late-arriving "I acquired" can be distinguished from a fresh
   * one by its token.
   *
   * Format: `<resourceVersion>/<leaseTransitions>` (resourceVersion
   * is opaque K8s state; leaseTransitions is decimal).
   */
  async acquireWithToken(): Promise<{ readonly token: string } | null> {
    const retries = this.options.acquireRetries ?? 3;
    const retryDelay = this.options.acquireRetryDelayMs ?? 100;
    for (let attempt = 0; attempt < retries; attempt++) {
      const result = await this.tryAcquireOnce();
      if (result === 'success') {
        const obj = this.currentLease;
        const rv = obj?.metadata?.resourceVersion ?? 'unknown';
        const transitions = obj?.spec.leaseTransitions ?? 0;
        return { token: `${rv}/${transitions}` };
      }
      if (result === 'held-by-other') return null;
      // 'race' — someone else mutated the lease between our GET and PUT;
      // back off briefly and retry.
      if (attempt < retries - 1) await sleep(retryDelay);
    }
    return null;
  }

  /**
   * One pass of GET → CREATE-or-PUT.  Three outcomes: success /
   * held-by-other / race.
   *
   * The whole pass sits inside {@link withFreshCredentials}, so a stale
   * mounted token is re-read and the GET replayed rather than surfacing as
   * a failed acquire — which is the path `ClusterSingletonManager` retries
   * on after a lost lease.
   */
  private async tryAcquireOnce(): Promise<'success' | 'held-by-other' | 'race'> {
    return await this.withFreshCredentials((credentials) => this.acquirePass(credentials));
  }

  /** The GET → CREATE-or-PUT itself, against one already-resolved credential. */
  private async acquirePass(credentials: K8sCredentials): Promise<'success' | 'held-by-other' | 'race'> {
    const namespace = this.namespaceOf(credentials);
    const name = this.leaseName;
    const ttlSeconds = Math.max(1, Math.ceil(this.options.ttlMs / 1000));
    const sentAt = instantNow();
    const now = new Date(sentAt.wall).toISOString();

    const existing = await getLease(credentials, namespace, name, this.callOptions);

    if (existing === null) {
      // No lease object yet — create.  CREATE returns null on 409 (race lost).
      const created = await createLease(
        credentials,
        namespace,
        {
          holderIdentity: this.options.owner,
          leaseDurationSeconds: ttlSeconds,
          acquireTime: now,
          renewTime: now,
        },
        name,
        this.callOptions,
      );
      if (!created) return 'race';
      this.held = true;
      this.currentLease = created;
      this.acceptedWriteSentAt = sentAt;
      this.startRenewalLoop();
      return 'success';
    }

    // Lease object exists.  Decide whether we can take it.
    if (this.isStillHeldByOther(existing)) return 'held-by-other';

    // Either ours or expired — bump owner via PUT with the resourceVersion
    // we just GET'd.  K8s rejects with 409 if anyone else mutated since.
    const transitionsBefore = existing.spec.leaseTransitions ?? 0;
    const ownerChanging = existing.spec.holderIdentity !== this.options.owner;
    const updated: K8sLeaseObject = {
      ...existing,
      spec: {
        ...existing.spec,
        holderIdentity: this.options.owner,
        leaseDurationSeconds: ttlSeconds,
        acquireTime: now,
        renewTime: now,
        leaseTransitions: ownerChanging ? transitionsBefore + 1 : transitionsBefore,
      },
    };
    const result = await updateLease(credentials, updated, this.callOptions);
    if (!result) return 'race';
    this.held = true;
    this.currentLease = result;
    this.acceptedWriteSentAt = sentAt;
    this.startRenewalLoop();
    return 'success';
  }

  /**
   * True iff the existing lease has a different live holder.
   *
   * Every field consulted here was written by the *previous holder*, so
   * none of it may be taken at face value (#598).  Left unbounded, a
   * single write of `leaseDurationSeconds: 2147483647` or a `renewTime`
   * in the year 3000 keeps this method answering "still held" for
   * decades — no pod ever runs the singleton again, and the write needs
   * only the Lease-CRUD RBAC the framework's own example prescribes.
   * Two bounds make such a record survivable:
   *
   *   - the remote duration is capped at a *multiple* of our own TTL,
   *     not at our own TTL.  Capping at exactly ours would be unsafe in
   *     the other direction: during a rolling upgrade that raises
   *     `ttlMs`, the node still on the smaller value would declare a
   *     live holder expired and steal the lease.  The multiple absorbs
   *     an ordinary configuration spread while still bounding a hostile
   *     value;
   *   - a `renewTime` further ahead than one local TTL cannot come from
   *     an honest holder with a sane clock, so it is treated as expired
   *     rather than as live.  Believing it is what turns one write into
   *     a permanent wedge, and clamping it to "now" would be no better,
   *     since every later call would clamp it again.
   *
   * A missing *or* unparseable `renewTime` still reads as live: neither
   * carries usable information, and for an owned record the safe reading
   * is "someone holds this".  That the two now agree is itself a fix —
   * `new Date('garbage').getTime()` is `NaN` and `NaN > Date.now()` is
   * `false`, so an unparseable timestamp used to mean *free for the
   * taking*, the opposite polarity of the missing-timestamp branch
   * directly beside it.
   */
  private isStillHeldByOther(lease: K8sLeaseObject): boolean {
    const holder = lease.spec.holderIdentity;
    if (!holder) return false; // unowned
    if (holder === this.options.owner) return false; // we already hold it

    const renewedAt = new Date(lease.spec.renewTime ?? '').getTime();
    if (!Number.isFinite(renewedAt)) return true; // missing / unparseable → assume live
    const now = Date.now();
    if (renewedAt > now + this.options.ttlMs) return false; // implausibly far ahead → not credible

    /** How far a remote holder's TTL may exceed ours before we stop believing it. */
    const remoteDurationTolerance = 4;
    const remoteDurationMs = (lease.spec.leaseDurationSeconds ?? 0) * 1000;
    const durationMs =
      Number.isFinite(remoteDurationMs) && remoteDurationMs > 0
        ? Math.min(remoteDurationMs, this.options.ttlMs * remoteDurationTolerance)
        : this.options.ttlMs;
    return renewedAt + durationMs > now;
  }

  /**
   * Stop renewing, then DELETE the lease object.
   *
   * A DELETE that fails now rejects instead of being swallowed (#600).
   * Swallowing it reported a clean release for a record still claimed by
   * us on the server — the ambiguous state `LeaseMajority`'s fail-safe
   * exists for, which the swallow made unreachable.  Every in-repo caller
   * treats release as cleanup and catches; `Lease.release()` documents
   * the rejection.
   *
   * Renewal is stopped and local state dropped before the request, so a
   * failed DELETE cannot leave a timer quietly renewing a lease this
   * process considers released.  What it cannot cancel is a renewal PUT
   * already on the wire; {@link renewalInFlight} is deliberately left set
   * until that request settles, so a re-`acquire()` on this instance
   * cannot start a second one alongside it (#761).
   *
   * Only a record this holder still holds is deleted (#1659).  `held` is no
   * evidence of that: it is cleared by a renewal that notices the loss, and a
   * stalled event loop keeps that renewal from running while another pod
   * legitimately takes the lapsed record.  So:
   *
   *   - past the TTL nothing is sent at all — the record may be someone
   *     else's by now, and one still ours runs out within a TTL anyway;
   *   - otherwise the DELETE is conditional on the `resourceVersion` of the
   *     last record this holder wrote, and see {@link deleteIfStillHeld} for
   *     what a refused precondition means.
   */
  async release(): Promise<void> {
    if (!this.held) return;
    const lease = this.currentLease;
    const withinTtl = !this.hasExpired(instantNow());
    this.held = false;
    this.stopRenewalLoop();
    this.currentLease = null;
    if (!withinTtl || lease === null) return;
    await this.withFreshCredentials((credentials) => this.deleteIfStillHeld(credentials, lease));
  }

  /**
   * The conditional DELETE behind {@link release}, against the snapshot taken
   * before local state was dropped.
   *
   * A refused precondition says only that the record moved, not who moved it —
   * the same ambiguity a rejected renewal has (#761).  So it is re-read once,
   * and only `holderIdentity` on the server decides: a record naming another
   * holder, or none, is left alone and the release is clean ("no longer
   * ours"); one still naming this owner — this holder's own renewal landed
   * after the snapshot, or a label was added — is deleted at the version just
   * read.  A second refusal is not chased further: the record then runs out
   * at its TTL, which is the bound a release that cannot be made costs.
   */
  private async deleteIfStillHeld(credentials: K8sCredentials, lease: K8sLeaseObject): Promise<void> {
    const namespace = this.namespaceOf(credentials);
    const resourceVersion = lease.metadata.resourceVersion;
    if (resourceVersion !== undefined) {
      const outcome = await deleteLease(credentials, namespace, this.leaseName, resourceVersion, this.callOptions);
      if (outcome !== 'conflict') return;
    }
    const current = await getLease(credentials, namespace, this.leaseName, this.callOptions);
    if (current === null || current.spec.holderIdentity !== this.options.owner) return;
    const currentVersion = current.metadata.resourceVersion;
    if (currentVersion === undefined) return;
    await deleteLease(credentials, namespace, this.leaseName, currentVersion, this.callOptions);
  }

  /**
   * Held, and the TTL has not run out since the last write the API server
   * accepted was sent — on **either** clock (#937).
   *
   * `held` alone is only cleared by a renewal that notices the loss, and a
   * stalled event loop is what keeps that renewal from running; meanwhile
   * another pod may legitimately have taken the lease.  So the answer turns
   * false at the deadline, before `onLost` has had a chance to fire.
   *
   * Two clocks, and either one running out is enough: the monotonic clock
   * cannot be stepped back by NTP, which would otherwise stretch the TTL, and
   * the wall clock still counts the time a suspended host lost, which the
   * monotonic clock does not.
   */
  checkAlive(): boolean {
    return this.held && !this.hasExpired(instantNow());
  }

  onLost(handler: (reason: string) => void): () => void {
    this.onLostHandlers.add(handler);
    return () => this.onLostHandlers.delete(handler);
  }

  /* ---------------------------- internals --------------------------- */

  /** True once the TTL has passed on either clock since the last accepted write was sent. */
  private hasExpired(now: Instant): boolean {
    return this.millisecondsPastDeadline(now) >= 0;
  }

  /**
   * How far `now` is past the deadline, on whichever clock is further along —
   * negative while the lease is still good, and `Infinity` before any write was
   * accepted at all.
   */
  private millisecondsPastDeadline(now: Instant): number {
    const sent = this.acceptedWriteSentAt;
    if (sent === null) return Number.POSITIVE_INFINITY;
    const elapsedMs = Math.max(now.monotonic - sent.monotonic, now.wall - sent.wall);
    return elapsedMs - this.options.ttlMs;
  }

  private startRenewalLoop(): void {
    if (this.renewalTimer) return;
    const tick = (): void => {
      void this.renewOnce();
    };
    this.renewalTimer =
      this.scheduler === null
        ? setInterval(tick, this.renewalIntervalMs)
        : this.scheduler.scheduleAtFixedRateFunction(this.renewalIntervalMs, this.renewalIntervalMs, tick);
  }

  /** Disarm whichever kind of handle {@link startRenewalLoop} produced. */
  private stopRenewalLoop(): void {
    if (this.renewalTimer === null) return;
    if (typeof (this.renewalTimer as Cancellable).cancel === 'function') {
      (this.renewalTimer as Cancellable).cancel();
    } else {
      clearInterval(this.renewalTimer as ReturnType<typeof setInterval>);
    }
    this.renewalTimer = null;
  }

  /**
   * One renewal tick — or nothing at all, when the previous tick's PUT has
   * not come back yet.  See {@link renewalInFlight} for why a tick that
   * finds one outstanding is dropped rather than queued (#761).
   *
   * The deadline is checked first, ahead of that guard.  A tick that comes
   * round after the TTL ran out has nothing left to renew — the record lapsed
   * while this holder was not looking, and another pod may hold it by now — so
   * it gives the lease up instead of extending it (#937).  Behind the guard,
   * a renewal PUT hanging on the wire for up to `operationTimeoutMs` would hold
   * that report back for as long.
   */
  private async renewOnce(): Promise<void> {
    const lease = this.currentLease;
    if (!this.held || lease === null) return;
    const sentAt = instantNow();
    const pastDeadlineMs = this.millisecondsPastDeadline(sentAt);
    if (pastDeadlineMs >= 0) {
      this.fireLost(`lease expired before it could be renewed (${Math.round(pastDeadlineMs)} ms past its deadline)`);
      return;
    }
    if (this.renewalInFlight !== null) return;
    const attempt = this.renewalPass(lease, sentAt);
    this.renewalInFlight = attempt;
    try {
      await attempt;
    } finally {
      // By identity, not a bare null: a release + re-acquire may have
      // installed a *newer* attempt while this one was still on the wire,
      // and clearing that one's slot would let the two overlap.
      if (this.renewalInFlight === attempt) this.renewalInFlight = null;
    }
  }

  /**
   * The renewal PUT itself, against the lease snapshot the tick started
   * from.  Credential resolution is folded into the same try/catch as the
   * PUT so that a 401/403 gets the one re-read + retry
   * {@link withFreshCredentials} grants it before anything is declared
   * lost — a rotated token used to reach `onLost` on the first rejection
   * and stay there.
   *
   * The snapshot is a parameter rather than a re-read of `currentLease`
   * because the field may be nulled by `release()` or `fireLost()` while
   * this is running; the write has to be built from the state the tick
   * decided to renew.  `sentAt` is the instant the tick stamped it with.
   */
  private async renewalPass(lease: K8sLeaseObject, sentAt: Instant): Promise<void> {
    const now = new Date(sentAt.wall).toISOString();
    const ttlSeconds = Math.max(1, Math.ceil(this.options.ttlMs / 1000));
    const updated: K8sLeaseObject = {
      ...lease,
      spec: {
        ...lease.spec,
        holderIdentity: this.options.owner,
        leaseDurationSeconds: ttlSeconds,
        renewTime: now,
      },
    };
    try {
      const result = await this.withFreshCredentials((credentials) => updateLease(credentials, updated, this.callOptions));
      // Everything below acts on the lease this tick renewed, and only while it
      // is still the current one.  `release()` or `fireLost()` may have dropped
      // it while the PUT was on the wire — the deadline check in `renewOnce`
      // does exactly that on purpose — and a re-`acquire()` after it installs
      // a newer record.  An answer arriving late belongs to a lease that no
      // longer exists: adopting it would put back a stale resourceVersion and
      // an earlier deadline, and reporting it would call the newer lease lost.
      if (this.currentLease !== lease) return;
      if (result === null) {
        await this.reconcileRejectedRenewal(lease);
        return;
      }
      this.currentLease = result;
      this.acceptedWriteSentAt = sentAt;
    } catch (e) {
      if (this.currentLease !== lease) return;
      const message = e instanceof K8sLeaseError ? `renewal http error: ${e.message}` : `renewal error: ${(e as Error).message}`;
      this.fireLost(message);
    }
  }

  /**
   * Decide what a rejected renewal PUT actually means, by reading the
   * record back before ownership is given up (#761).
   *
   * `updateLease` maps both 409 and 404 to `null`, and a 409 is *not*
   * evidence of a takeover — it only says the `resourceVersion` moved.
   * The in-flight guard above removes the source this issue was filed
   * for, but not the others: a re-`acquire()` on a still-held lease PUTs
   * from its own GET while a renewal tick holds the older version, and
   * anything else with write access to the object — another controller,
   * a finalizer, a `kubectl label` — bumps the version without touching
   * `holderIdentity` at all.  Concluding "lost" from the status alone
   * stops the singleton for a lease this pod still owns, and the K8s
   * record then names this pod with a fresh `renewTime`, so no other pod
   * may take over either — a self-inflicted outage on both sides.
   *
   * The re-read is what distinguishes the three cases, and only the
   * `holderIdentity` on the server is trusted to do it:
   *
   *   - **gone** — someone deleted the object; the lease really is lost.
   *   - **a different holder** — a real takeover; the lease really is lost.
   *   - **still this owner** — ours all along.  Adopt the server's
   *     `resourceVersion`, which is also what lets the *next* tick's CAS
   *     match instead of conflicting again on the same stale version.
   *
   * A re-read that fails outright falls through to the caller's catch and
   * fires `onLost`: ownership that cannot be confirmed may not be assumed.
   *
   * The re-read is a round trip of its own, so it is held to the same rule
   * as the PUT before it: it speaks only for the `lease` the tick renewed.
   * Neither outcome moves the deadline — the record was re-read, not
   * re-written, and only a write this holder saw accepted does that.
   */
  private async reconcileRejectedRenewal(lease: K8sLeaseObject): Promise<void> {
    const current = await this.withFreshCredentials((credentials) =>
      getLease(credentials, this.namespaceOf(credentials), this.leaseName, this.callOptions),
    );
    if (this.currentLease !== lease) return;
    if (current === null) {
      this.fireLost('lease lost during renewal (the lease object was deleted)');
      return;
    }
    const holder = current.spec.holderIdentity;
    if (holder !== this.options.owner) {
      // Falsy rather than nullish for the description: a missing field and
      // an empty string both mean unowned, which is how `isStillHeldByOther`
      // reads them too.  Either way the record is not ours any more.
      this.fireLost(`lease lost during renewal (now held by ${holder ? holder : 'nobody'})`);
      return;
    }
    this.currentLease = current;
  }

  private fireLost(reason: string): void {
    if (!this.held) return;
    this.held = false;
    this.stopRenewalLoop();
    this.currentLease = null;
    for (const handler of this.onLostHandlers) {
      try {
        handler(reason);
      } catch {
        /* swallow */
      }
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
