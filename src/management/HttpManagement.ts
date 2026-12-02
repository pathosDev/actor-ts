import {
  defaultManagementRoutesOptions,
  ManagementRoutesOptionsValidator,
  readManagementRoutesOptionsFromConfig,
  type ManagementRoutesOptions,
  type ResolvedManagementRoutesOptions,
} from './ManagementRoutesOptions.js';
import { mergeOptions } from '../util/OptionsMerge.js';
import type { ActorSystem } from '../ActorSystem.js';
import type { Cluster } from '../cluster/Cluster.js';
import {
  complete,
  completeJson,
  concat,
  get,
  path,
  post,
  Status,
  withMiddleware,
  type Middleware,
  type Route,
} from '../http/index.js';
import { renderPrometheusSamples } from '../metrics/PrometheusExporter.js';
import { MetricsExtensionId } from '../metrics/MetricsExtension.js';
import { isCollectable } from '../metrics/Metrics.js';
import { CLUSTER_MEMBERSHIP_CHECK_NAME } from '../cluster/ClusterHealthChecks.js';
import { isHealthy } from './HealthCheck.js';
import { healthChecksOf } from './HealthCheckExtension.js';

/**
 * Build a Route tree exposing cluster-management HTTP endpoints.  The
 * caller binds the returned routes into their HTTP server — management
 * usually lives on a separate port so it can be firewalled off the public one.
 *
 * Endpoints:
 *   - `GET /cluster/members`                  →  current membership JSON
 *   - `GET /cluster/leader`                   →  leader info
 *   - `GET /cluster/shards?type=<typeName>`   →  shard-to-region map for one type (#56)
 *     — from `ClusterSharding`, so it needs no configuration beyond a region
 *     or proxy for the type on this node (#682)
 *   - `GET /health`                           →  liveness (200 iff all checks pass)
 *   - `GET /ready`                            →  readiness (200 iff all checks pass)
 *   - `POST /cluster/leave`                   →  graceful leave (optional, off by default)
 *   - `POST /cluster/down`  body `{address}`  →  force-down a peer (optional, off by default) (#56)
 *   - `GET /metrics`                          →  Prometheus text format (optional, off by default) (#56)
 *
 * The checks behind `/health` and `/ready` come from
 * `healthChecksOf(system)`; this function only *reads* that registry, it
 * does not own one.  Register application checks on it whenever you like —
 * before this call or long after — and the framework's own are already in
 * it, put there by the components that can observe them (#655).
 *
 * Which means the `cluster` argument selects which endpoints exist, not
 * what readiness means: passing `null` on a system that *did* join a
 * cluster still leaves `/ready` gated on that cluster's checks.  Deliberate
 * — readiness is a property of the node, and a second answer that differs
 * from the one the gRPC health service gives is the failure mode this
 * whole seam exists to prevent.
 *
 * **Module dependencies point one way**: `src/management/` reads
 * `src/cluster/`, `src/http/`, `src/metrics/` — and never `src/crdt/`.  The
 * shard-map route used to reach into the CRDT store for the coordinator's
 * DistributedData snapshot, which coupled observability to a replication
 * backend it has no business knowing about and made the endpoint's answer
 * depend on the operator having wired one up.  It asks `ClusterSharding`
 * now (#557, #682).
 *
 * **The endpoint toggles and the two probe paths also come from HOCON**
 * (`actor-ts.management.*`, #882), layered in the usual order: an explicit
 * option wins, a file fills what the caller left unset, and the built-in
 * defaults are the floor.  `auth` and `ipAllowlist` stay code-only — they are
 * `Middleware` functions with no HOCON form — so a config file can move a
 * probe or open an endpoint, never weaken who may reach one.
 */
export function managementRoutes(
  system: ActorSystem,
  cluster: Cluster | null,
  optionsInput: ManagementRoutesOptions = {},
): Route {
  // Validated once, on the merged settings, so a path from a file faces the
  // same rules as one written in code — and cross-layer results (a file's
  // path under a caller's toggles) are what the rules actually see.
  const options = mergeOptions<ResolvedManagementRoutesOptions>(
    defaultManagementRoutesOptions,
    readManagementRoutesOptionsFromConfig(system.config),
    optionsInput as Partial<ResolvedManagementRoutesOptions>,
  );
  new ManagementRoutesOptionsValidator().validate(options);
  warnOnUnguardedClusterEndpoints(system, cluster, options);
  const health = healthChecksOf(system);

  const clusterMembers: Route = !options.enableMembersEndpoint
    ? get(async () => complete(Status.NotFound, 'members endpoint disabled'))
    : get(async () => {
        if (!cluster) return complete(Status.ServiceUnavailable, 'no cluster');
        return completeJson(Status.OK, {
          members: cluster.getMembers().map((m) => ({
            address: m.address.toString(),
            status: m.status,
            version: m.version,
            roles: Array.from(m.roles),
            // The application version the member states — omitted, not `null`, for
            // one that states none, the member record's own rule (#843).  Advisory:
            // what a rolling update has where, never an input to anything.
            ...(m.appVersion === undefined ? {} : { appVersion: m.appVersion }),
          })),
          self: cluster.selfAddress.toString(),
        });
      });

  const clusterLeader: Route = !options.enableLeaderEndpoint
    ? get(async () => complete(Status.NotFound, 'leader endpoint disabled'))
    : get(async () => {
        if (!cluster) return complete(Status.ServiceUnavailable, 'no cluster');
        const leader = cluster.leader();
        return completeJson(Status.OK, {
          leader: leader.fold(
            () => null as string | null,
            (m) => m.address.toString(),
          ),
          isSelf: leader.exists((m) => m.address.equals(cluster.selfAddress)),
        });
      });

  const liveness = get(async () => {
    const results = await health.checkLiveness();
    const ok = isHealthy(results);
    return completeJson(ok ? Status.OK : Status.ServiceUnavailable, {
      status: ok ? 'UP' : 'DOWN',
      checks: results,
    });
  });

  /**
   * `clusterReady` is *read back out of* the aggregate rather than
   * recomputed here.  `Cluster._start` registers the membership check
   * itself (#655), so evaluating the same predicate a second time in this
   * handler would give the endpoint a private answer that the gRPC health
   * service — which sees only the registry — could contradict.
   *
   * The check is absent only on a system that never joined a cluster, and
   * there cluster membership is not a constraint on readiness at all —
   * hence `true`.  It is *not* absent on a node that has left: leaving
   * leaves both cluster checks registered and failing, which is what stops
   * a drained node reporting itself ready (#655).
   *
   * `ok` comes from {@link isHealthy}, the same rule the gRPC health
   * service applies, so the two probes cannot diverge.
   */
  const readiness = get(async () => {
    const results = await health.checkReadiness();
    const membership = results.find((r) => r.name === CLUSTER_MEMBERSHIP_CHECK_NAME);
    const clusterReady = membership === undefined ? true : membership.status;
    const ok = isHealthy(results);
    return completeJson(ok ? Status.OK : Status.ServiceUnavailable, {
      status: ok ? 'UP' : 'DOWN',
      clusterReady,
      checks: results,
    });
  });

  const leaveRoute: Route =
    options.enableLeaveEndpoint && cluster
      ? post(async () => {
          // Fire-and-forget leave — the caller typically uses this as a PreStop
          // hook and doesn't wait for completion in-request.  Nothing is awaited
          // and nothing needs to be: `leave()` claims the leave synchronously,
          // before the 202 goes out, so a second request or a coordinated-shutdown
          // run does not start another.  The leave broadcast follows the sharding
          // hand-off, bounded by each type's hand-off-timeout (#1465), so the peers
          // may hear of it some seconds after this reply.
          void cluster.leave();
          return complete(Status.Accepted, 'leaving');
        })
      : get(async () => complete(Status.NotFound, 'leave endpoint disabled'));

  /**
   * GET /cluster/shards?type=<typeName> — the current shard map for one
   * sharded type, read from `ClusterSharding.shardMap()`: the last map the
   * coordinator broadcast to this node's region, so the view is at most one
   * coordinator publish stale and needs no configuration at all.
   *
   * It used to read the coordinator's DistributedData snapshot instead, which
   * made it 404 out of the box twice over — nothing in the framework starts
   * the DistributedData extension, and the snapshot is only written when the
   * operator opts into a `coordinatorStateStore`.  Both preconditions are
   * gone; what remains is that this node must participate in the type, i.e.
   * have called `sharding.start()` or `sharding.startProxy()` for it, because
   * the coordinator broadcasts only to regions that registered (#682).
   *
   * Returns 404 while no map has arrived for the type.  A 200 with an empty
   * `shardHome` is the normal answer for a type nobody has addressed yet:
   * `regions` fills on registration, `shardHome` only once a shard is placed.
   */
  const clusterShards: Route = !options.enableShardsEndpoint
    ? get(async () => complete(Status.NotFound, 'shards endpoint disabled'))
    : get(async (request) => {
        if (!cluster) return complete(Status.ServiceUnavailable, 'no cluster');
        const typeRaw = request.query['type'];
        const typeName = Array.isArray(typeRaw) ? typeRaw[0] : typeRaw;
        if (!typeName) {
          return complete(Status.BadRequest, 'missing query param `type`');
        }
        const view = cluster.sharding.shardMap(typeName);
        if (!view) {
          return complete(
            Status.NotFound,
            `no shard map for type "${typeName}" on this node yet — `
              + 'the coordinator has not published one, or no region/proxy for the type '
              + 'was started here',
          );
        }
        return completeJson(Status.OK, view);
      });

  /**
   * POST /cluster/down — operator-initiated force-down.  Request body
   * must be JSON `{ "address": "<system>@<host>:<port>" }`.  Returns
   * 202 if the member was downed, 404 if the address is unknown or
   * already terminal.  Disabled by default; flip `enableDownEndpoint`
   * after auth has been wired up at the proxy/ingress layer.
   */
  const downRoute: Route =
    options.enableDownEndpoint && cluster
      ? post(async (request) => {
          if (!request.body) return complete(Status.BadRequest, 'missing JSON body');
          let parsed: { address?: string };
          try {
            parsed = JSON.parse(new TextDecoder().decode(request.body));
          } catch (e) {
            return complete(Status.BadRequest, `invalid JSON: ${(e as Error).message}`);
          }
          if (!parsed.address || typeof parsed.address !== 'string') {
            return complete(Status.BadRequest, 'body must contain a string `address` field');
          }
          const ok = cluster.down(parsed.address);
          return ok
            ? completeJson(Status.Accepted, { downed: parsed.address })
            : complete(Status.NotFound, `no member at ${parsed.address}`);
        })
      : get(async () => complete(Status.NotFound, 'down endpoint disabled'));

  /**
   * GET /metrics — Prometheus text format, or 503 when the installed
   * registry cannot be read back (#744).
   *
   * A registry that forwards its writes elsewhere and keeps no copy — the
   * `promClientRegistry` bridge is the one in the tree — collects to an
   * empty list.  Rendered, that is a zero-byte body, and a zero-byte body
   * is a *valid* empty 0.0.4 scrape: Prometheus records `up=1`, raises no
   * target error, and every framework series silently stops existing, so a
   * `rate(actor_mailbox_dropped_total[5m]) > 0` rule never fires again.  A
   * 503 is the honest answer, because it is the one a scraper already knows
   * how to treat as "this target is not serving metrics".
   *
   * The check is **per request, not at wiring time**, because
   * `MetricsExtension.useRegistry` can install the bridge at any point —
   * commonly after this function has returned.  A startup throw would
   * therefore be a guard that holds for one wiring order and not the other,
   * while taking `/health` and `/ready` down with it on the order it does
   * catch; the route that is actually wrong is the one that should fail.
   *
   * The body is `collectAll()`, not `collect()` (#1570): a worker mesh relays
   * its threads' registries into the main thread's extension, and this route
   * is where the merged view is meant to surface.  The collectability check
   * stays on the main registry alone — it is the one whose `collect()` this
   * process would otherwise misreport as empty; a worker that installed a
   * write-through registry is the relay's to notice, and it contributes
   * nothing rather than turning the whole scrape into a 503.
   */
  const metricsRoute: Route = options.enableMetricsEndpoint
    ? get(async () => {
        const metrics = system.extension(MetricsExtensionId);
        if (!isCollectable(metrics.get())) {
          return complete(
            Status.ServiceUnavailable,
            'metrics endpoint unavailable: the installed MetricsRegistry does not '
              + 'support collect() — its metrics live in the collector it forwards to '
              + "(with promClientRegistry, scrape prom-client's own registry instead). "
              + 'Set enableMetricsEndpoint: false to stop exposing this route.',
          );
        }
        return {
          status: Status.OK,
          body: renderPrometheusSamples(metrics.collectAll()),
          contentType: 'text/plain; version=0.0.4; charset=utf-8',
        };
      })
    : get(async () => complete(Status.NotFound, 'metrics endpoint disabled'));

  let clusterSubtree: Route = path(
    'cluster',
    concat(
      path('members', clusterMembers),
      path('leader', clusterLeader),
      path('shards', clusterShards),
      path('leave', leaveRoute),
      path('down', downRoute),
    ),
  );

  // Apply bearer-token (or similar) auth to the cluster subtree if
  // configured.  Health/ready stay anonymous by default (Kubernetes
  // probes can't attach credentials); `authProtectHealth: true`
  // flips that for deployments where probes do present a token.
  if (options.auth) {
    clusterSubtree = withMiddleware(options.auth, clusterSubtree);
  }

  // The two probe segments are resolved settings rather than literals: an
  // operator fronting several services on one ingress renames them from
  // `application.conf` instead of rebuilding the image.
  let healthSubtree: Route = concat(path(options.livenessPath, liveness), path(options.readinessPath, readiness));
  if (options.auth && options.authProtectHealth === true) {
    healthSubtree = withMiddleware(options.auth, healthSubtree);
  }

  // Compose with the top-level health endpoints.  Metrics endpoint
  // sits OUTSIDE the cluster subtree historically, so it gets the
  // auth wrap only when explicitly configured (no policy distinction
  // between metrics and cluster routes).
  let metricsSubtree: Route = path('metrics', metricsRoute);
  if (options.auth) {
    metricsSubtree = withMiddleware(options.auth, metricsSubtree);
  }

  let all: Route = concat(clusterSubtree, healthSubtree, metricsSubtree);

  // IP allowlist wraps EVERY management endpoint, including health/
  // ready — network-level isolation is independent of who's allowed
  // to authenticate.  Probes that should reach the endpoint despite
  // the allowlist must come from an allowed network; behind a reverse
  // proxy that means naming the proxy in the allowlist's
  // `trustedProxies` so the client's own address is resolved instead
  // of the proxy's.
  if (options.ipAllowlist) {
    all = withMiddleware(options.ipAllowlist, all);
  }

  return all;
}

/**
 * Warn once per route tree when it serves cluster endpoints to anyone who
 * reaches the port (#971).  The docs say to bind management on its own port
 * and firewall it, but nothing in the framework can see whether that was
 * done, so a misconfigured deployment looked exactly like a correct one.
 * This is the feedback channel: one line naming each exposed endpoint.
 *
 * Silent when there is no cluster (every cluster endpoint answers 503 and
 * discloses nothing), when nothing is enabled, and when either `auth` or
 * `ipAllowlist` stands in front.  `/health`, `/ready` and `/metrics` are not
 * named: the probes must stay anonymous, and `/metrics` is outside the
 * cluster subtree this warning is about.
 */
function warnOnUnguardedClusterEndpoints(
  system: ActorSystem,
  cluster: Cluster | null,
  options: ResolvedManagementRoutesOptions,
): void {
  if (cluster === null || options.auth || options.ipAllowlist) return;
  const exposed = [
    options.enableMembersEndpoint ? 'GET /cluster/members' : null,
    options.enableLeaderEndpoint ? 'GET /cluster/leader' : null,
    options.enableShardsEndpoint ? 'GET /cluster/shards' : null,
    options.enableLeaveEndpoint ? 'POST /cluster/leave' : null,
    options.enableDownEndpoint ? 'POST /cluster/down' : null,
  ].filter((endpoint): endpoint is string => endpoint !== null);
  if (exposed.length === 0) return;
  system.log.warn(
    `managementRoutes: ${exposed.join(', ')} ${exposed.length === 1 ? 'is' : 'are'} served with neither `
      + '`auth` nor `ipAllowlist` — anyone who reaches this port can use '
      + `${exposed.length === 1 ? 'it' : 'them'}.  Set one, or keep the management port firewalled `
      + '(see the management HTTP endpoints page).',
  );
}
