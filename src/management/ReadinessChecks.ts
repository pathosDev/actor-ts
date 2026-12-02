import { parsePathSegments } from '../ActorPath.js';
import type { Cluster } from '../cluster/Cluster.js';
import type { ShardRegionRegistrationRefused } from '../cluster/ClusterEvents.js';
import { ConfigKeys } from '../config/ConfigKeys.js';
import { SystemGroups, shardRegionName, systemActorPath } from '../internal/SystemPaths.js';
import type { HealthCheckFunction, HealthCheckResult } from './HealthCheck.js';
import type { ActorRef, OmitReplyTo } from '../ActorRef.js';
import type { ActorSystem } from '../ActorSystem.js';

/**
 * The `name` a {@link shardRegionRegistered} check reports under:
 * `shard-region:<typeName>`.
 *
 * One name per sharded type, so two gated types are two entries on `/ready`
 * and the one that is failing names itself.  A function rather than a prefix
 * constant, so the format lives in one place and a caller reading the
 * aggregate back finds its result without re-spelling it.
 */
export function shardRegionCheckName(typeName: string): string {
  return `shard-region:${typeName}`;
}

/**
 * A readiness check that passes once this node's region for `typeName` is
 * registered with the coordinator — `ClusterSharding.isRegistered(typeName)`
 * (#1317), reported under {@link shardRegionCheckName} (#1541).
 *
 * The question membership convergence does not answer: a region registers
 * with the coordinator on the leader over a retry timer of its own, so a fully
 * converged cluster can still hold a region the coordinator has not
 * acknowledged, and no shard of the type is placed on a node whose region it
 * has not.  `actor-ts.sharding.healthcheck.names` registers one of these per
 * named type when the node joins (#1465); this is the same check for a type
 * only the code knows about:
 *
 * ```ts
 * healthChecksOf(system).addReadiness(shardRegionRegistered(cluster, 'orders'));
 * ```
 *
 * **It fails rather than going away.**  Nothing removes it on the way out of
 * service — an empty readiness set reads as healthy, so a check taken out
 * would make "not registered" and "nothing gates readiness" the same answer
 * (see `isHealthy`).  It reports `status: false` and stays.
 *
 * The detail tells the three ways of not being registered apart, because each
 * wants something different done: **no region is running** for the type on
 * this node — never started here, or stopped, which leaving the cluster does —
 * so start it, or stop gating on it; **the coordinator refused it** over
 * `number-of-shards`, a verdict that lasts until the counts agree or the
 * leader's term ends, because a leader change lifts the refusal and the next
 * coordinator decides again; or the region is **running and not acknowledged
 * yet** — after it starts, after an eviction, and after a leader change that
 * lifted a refusal — which resolves on its own.  A leader change alone turns
 * nothing red: what the check reads is this node's account of what its region
 * was last told, and a new leader tells it nothing until its coordinator
 * answers.  "Running" is read off the actor tree at the region's well-known
 * path rather than from anything `ClusterSharding` keeps, because its record
 * of started types outlives a region that stopped.
 *
 * Synchronous, because every input is a field read: the check answers what is
 * true now and never waits out a registration inside the probe deadline.  The
 * sharding facade is resolved here, once, rather than on each probe, so a
 * probe never builds one — the first `cluster.sharding` subscribes to the
 * cluster's events, which is work for the moment a check is registered, not
 * for a load balancer's poll.
 *
 * @throws a `RangeError` for an empty `typeName`, which `ClusterSharding.start`
 *   refuses too: a check for it could never pass.
 */
export function shardRegionRegistered(cluster: Cluster, typeName: string): () => HealthCheckResult {
  if (typeName.length === 0) {
    throw new RangeError('shardRegionRegistered: typeName must be a non-empty string');
  }
  const name = shardRegionCheckName(typeName);
  const sharding = cluster.sharding;
  const regionSegments = parsePathSegments(
    systemActorPath(cluster.system.name, SystemGroups.clusterSharding, shardRegionName(typeName)),
  );
  return () => {
    if (sharding.isRegistered(typeName)) return { name, status: true };
    const regionRunning = cluster.system._resolvePath(regionSegments).isSome();
    return {
      name,
      status: false,
      detail: notRegisteredDetail(typeName, regionRunning, sharding.registrationRefusal(typeName)),
    };
  };
}

/** Why the region for `typeName` is not registered, in the words an operator reading `/ready` needs. */
function notRegisteredDetail(typeName: string, regionRunning: boolean, refusal: ShardRegionRegistrationRefused | null): string {
  if (!regionRunning) {
    return `no shard region for '${typeName}' is running on this node: it was never started here, or it has stopped`;
  }
  if (refusal !== null) {
    return (
      `the coordinator refused this node's region for '${typeName}': this node is configured with `
      + `${refusal.regionNumShards} shards and the coordinator governs the type with ${refusal.coordinatorNumShards}. `
      + `It stays out of rotation until ${ConfigKeys.sharding.numberOfShards} agrees; a leader change lifts `
      + 'the refusal, and the next coordinator decides again'
    );
  }
  return (
    `the shard region for '${typeName}' is running and not registered with the coordinator yet: `
    + 'a region registers after it starts, after the coordinator evicts it, and after a leader change lifts '
    + 'a refusal'
  );
}

/* -------------------------- composable checks (#1541) -------------------------- */

/** The deadline a probe below waits when its caller names none. */
const DEFAULT_PROBE_TIMEOUT_MS = 1_000;

/** Options shared by the probes that wait for an answer. */
export type ReadinessProbeOptions = {
  /** How long the probe waits before it reports `status: false`.  Default 1 000 ms. */
  readonly timeoutMs?: number;
  /** The name the result reports under; each factory has a default that names its target. */
  readonly name?: string;
};

/** Options of {@link askResponds}: the probe options, and which replies count as ready. */
export type AskRespondsOptions<R> = ReadinessProbeOptions & {
  /** Whether a reply counts as ready.  Default: any reply does. */
  readonly accept?: (reply: R) => boolean;
};

/**
 * A readiness check that passes while an actor is alive at `path` — the
 * "identify the named actor" probe (#1541).  Reported as `actor:<path>`.
 *
 * Resolved through `system.actorSelection(path).resolveOne`, so the path is
 * anything a selection takes, `/user/ingest` included.
 */
export function actorAlive(system: ActorSystem, path: string, options: ReadinessProbeOptions = {}): HealthCheckFunction {
  const name = options.name ?? `actor:${path}`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  return async () => {
    try {
      await system.actorSelection(path).resolveOne(timeoutMs);
      return { name, status: true };
    } catch (error) {
      return { name, status: false, detail: `no actor answered at ${path}: ${describe(error)}` };
    }
  };
}

/**
 * A readiness check that asks `ref` the message `message` and passes when an
 * answer comes back in time — the `ask(Init)` probe against a repository or a
 * cache (#1541).  Reported as `ask:<path>` unless `name` says otherwise.
 *
 * `accept` narrows which answers count: a reply it rejects fails the check
 * with the reply in the detail.  A reply that is an `Error` always fails.
 */
export function askResponds<M, R = unknown>(
  ref: ActorRef<M>,
  message: OmitReplyTo<M>,
  options: AskRespondsOptions<R> = {},
): HealthCheckFunction {
  const name = options.name ?? `ask:${ref.path.toString()}`;
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  return async () => {
    let reply: R;
    try {
      reply = await ref.ask<R>(message, timeoutMs);
    } catch (error) {
      return { name, status: false, detail: `${ref.path.toString()} did not answer: ${describe(error)}` };
    }
    if (options.accept !== undefined && !options.accept(reply)) {
      return { name, status: false, detail: `${ref.path.toString()} answered ${describe(reply)}, which does not count as ready` };
    }
    return { name, status: true };
  };
}

/**
 * A readiness check that asks a cluster singleton `probe` through its proxy
 * and passes when it answers (#1541).  Reported as `singleton:<typeName>`.
 *
 * The only sound "the singleton is ready": `ClusterSingleton.isStarted` says
 * whether *this* node runs a manager, not whether the singleton anywhere in
 * the cluster is up and answering.  The proxy is resolved once, when the
 * check is built.
 */
export function singletonResponds<M, R = unknown>(
  cluster: Cluster,
  typeName: string,
  probe: OmitReplyTo<M>,
  options: AskRespondsOptions<R> = {},
): HealthCheckFunction {
  const proxy = cluster.singleton.ref<M>(typeName);
  return askResponds<M, R>(proxy, probe, { ...options, name: options.name ?? `singleton:${typeName}` });
}

/**
 * One named result that passes when every check passes (#1541).  The details
 * of the failing ones are joined into its own, each prefixed with its name,
 * so `/ready` still says which part is failing.
 */
export function allOf(name: string, ...checks: HealthCheckFunction[]): HealthCheckFunction {
  return async () => {
    const results = await Promise.all(checks.map(runCheck));
    const failing = results.filter((result) => !result.status);
    if (failing.length === 0) return { name, status: true };
    return { name, status: false, detail: failing.map(describeResult).join('; ') };
  };
}

/**
 * One named result that passes when any check passes (#1541).  When none does,
 * the details of all of them are joined into its own.  No checks at all is a
 * failure: "any of nothing" is never ready.
 */
export function anyOf(name: string, ...checks: HealthCheckFunction[]): HealthCheckFunction {
  return async () => {
    const results = await Promise.all(checks.map(runCheck));
    if (results.some((result) => result.status)) return { name, status: true };
    if (results.length === 0) return { name, status: false, detail: 'anyOf was given no checks' };
    return { name, status: false, detail: results.map(describeResult).join('; ') };
  };
}

/** Run one check, turning a throw into a failing result under a placeholder name. */
async function runCheck(check: HealthCheckFunction): Promise<HealthCheckResult> {
  try {
    return await check();
  } catch (error) {
    return { name: 'unnamed', status: false, detail: `the check threw: ${describe(error)}` };
  }
}

function describeResult(result: HealthCheckResult): string {
  return result.detail === undefined ? result.name : `${result.name}: ${result.detail}`;
}

function describe(value: unknown): string {
  if (value instanceof Error) return value.message;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}
