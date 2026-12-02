import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'bun:test';
import { Config, ConfigError } from '../../../src/config/Config.js';
import { REFERENCE_CONF } from '../../../src/config/Reference.js';
import { OptionsError } from '../../../src/util/OptionsValidator.js';
import { readLeaseOptionsFromConfig, withLeaseConfigDefaults } from '../../../src/coordination/LeaseOptions.js';
import {
  DEFAULT_K8S_OPERATION_TIMEOUT_MS,
  DEFAULT_LEASE_NAME_MAX_LENGTH,
  DEFAULT_SERVICE_ACCOUNT_CA_PATH,
  DEFAULT_SERVICE_ACCOUNT_NAMESPACE_PATH,
  DEFAULT_SERVICE_ACCOUNT_TOKEN_PATH,
  DEFAULT_TOKEN_RELOAD_INTERVAL_MS,
  KubernetesLeaseOptions,
  readKubernetesLeaseOptionsFromConfig,
  withKubernetesLeaseConfigDefaults,
} from '../../../src/coordination/leases/KubernetesLeaseOptions.js';
import { InMemoryLease, inMemoryLeaseStore } from '../../../src/coordination/leases/InMemoryLease.js';
import { KubernetesLease } from '../../../src/coordination/leases/KubernetesLease.js';
import type { K8sFetchClient, ServiceAccountPaths } from '../../../src/coordination/leases/K8sApi.js';
import { LeaseOptions } from '../../../src/coordination/LeaseOptions.js';
import { ManualScheduler } from '../../../src/testkit/ManualScheduler.js';
import { expectExactOptions } from '../../util/ExactOptions.js';

/**
 * `Config.parseString` throughout, never `Config.fromObject({'a.b.c': 1})`:
 * the latter keeps the dotted string as a literal top-level key, so `hasPath`
 * would still resolve the *nested* reference.conf value and the assertion
 * would say nothing.
 */
const reference = Config.parseString(REFERENCE_CONF);

/**
 * Run `body` with `ACTOR_TS_CONFIG` pointing at a temporary `application.conf`.
 *
 * The lease constructors call {@link Config.load} themselves — there is no
 * `ActorSystem` in scope to hand them one — so this is the only way to reach
 * the wiring rather than only the reader it calls.  A reader that works while
 * nothing calls it is the exact shape of a dead config key.
 */
function withApplicationConf<T>(source: string, body: () => T): T {
  const directory = mkdtempSync(join(tmpdir(), 'actor-ts-lease-conf-'));
  const path = join(directory, 'application.conf');
  writeFileSync(path, source, 'utf8');
  const previous = process.env.ACTOR_TS_CONFIG;
  process.env.ACTOR_TS_CONFIG = path;
  try {
    return body();
  } finally {
    if (previous === undefined) delete process.env.ACTOR_TS_CONFIG;
    else process.env.ACTOR_TS_CONFIG = previous;
    rmSync(directory, { recursive: true, force: true });
  }
}

const releasable: Array<{ release(): Promise<void> }> = [];
/**
 * Temporary ServiceAccount mounts, removed after the test rather than by a
 * scope function: the lease reads the files asynchronously, so a helper that
 * cleaned up when its body returned would delete them out from under the
 * `acquire()` it had just set up.
 */
const temporaryMounts: string[] = [];
afterEach(async () => {
  for (const lease of releasable.splice(0))
    await lease.release().catch(() => {
      /* cleanup */
    });
  for (const directory of temporaryMounts.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/** Write a ServiceAccount mount into a fresh temporary directory and name its three files. */
function serviceAccountMount(contents: { namespace: string; token: string; caCert: string }): ServiceAccountPaths {
  const directory = mkdtempSync(join(tmpdir(), 'actor-ts-sa-mount-'));
  temporaryMounts.push(directory);
  const paths: ServiceAccountPaths = {
    namespacePath: join(directory, 'namespace'),
    tokenPath: join(directory, 'token'),
    caPath: join(directory, 'ca.crt'),
  };
  writeFileSync(paths.namespacePath, contents.namespace, 'utf8');
  writeFileSync(paths.tokenPath, contents.token, 'utf8');
  writeFileSync(paths.caPath, contents.caCert, 'utf8');
  return paths;
}

/** What one request carried, which is where a mounted credential becomes observable. */
type RecordedRequest = {
  readonly path: string;
  readonly authToken: string;
  readonly caCert: string;
};

/**
 * The shortest client that completes one acquire pass — 404 to the GET, 409 to
 * the CREATE — recording the credential each request was sent with.
 */
function recordingClient(recorded: RecordedRequest[]): K8sFetchClient {
  return {
    async request(credentials, options) {
      recorded.push({
        path: options.path,
        authToken: credentials.authToken,
        caCert: credentials.caCert,
      });
      return options.method === 'GET' ? { status: 404, body: { code: 404 } } : { status: 409, body: { code: 409 } };
    },
  };
}

describe('readLeaseOptionsFromConfig', () => {
  test('the bundled reference supplies neither key', () => {
    // Both are comment-only in reference.conf, and that is load-bearing: a
    // shipped `ttl` would satisfy `validateRequired` for every lease in the
    // process and make the #596 guard unreachable, and a shipped
    // `renewal-interval` would displace the computed default — a third of
    // the TTL with each backend's floor, capped at half the TTL.
    expectExactOptions(readLeaseOptionsFromConfig(reference), {});
  });

  test('reads both when an operator sets them', () => {
    const config = Config.parseString(`
      actor-ts.coordination.lease {
        ttl              = 30s
        renewal-interval = 10s
      }
    `);
    expectExactOptions(readLeaseOptionsFromConfig(config), {
      ttlMs: 30_000,
      renewalIntervalMs: 10_000,
    });
  });

  test('an absent block stays absent rather than being filled with defaults', () => {
    // `undefined` from the config layer has to mean "not set" so it falls
    // through to the built-in default instead of shadowing it.
    expectExactOptions(readLeaseOptionsFromConfig(Config.parseString('actor-ts {}')), {});
  });

  test('explicit options outrank the config block', () => {
    const config = Config.parseString('actor-ts.coordination.lease { ttl = 30s, renewal-interval = 10s }');
    expect(withLeaseConfigDefaults({ name: 'x', owner: 'o', ttlMs: 9_000 }, config)).toEqual({
      name: 'x',
      owner: 'o',
      ttlMs: 9_000,
      renewalIntervalMs: 10_000,
    });
  });

  test("the backend selector is not one of its fields — it belongs to the framework's own builder", () => {
    // `backend` names what the framework builds; a lease built in code has
    // already chosen its class, so the block's reader for it leaves it out.
    expectExactOptions(
      readLeaseOptionsFromConfig(
        Config.parseString(`
      actor-ts.coordination.lease { backend = kubernetes, ttl = 30s }
    `),
      ),
      { ttlMs: 30_000 },
    );
  });

  test.each([
    ['owner', '"pod-1"', /withOwner/],
    ['name', '"singleton-lease"', /withName/],
    ['plugin', 'kubernetes', /actor-ts\.coordination\.lease\.backend/],
    ['acquire-retries', '5', /withAcquireRetries/],
    ['acquire-retry-delay', '200ms', /withAcquireRetryDelayMs/],
  ] as const)('a %s written into the block is refused, naming it and the route that works (#1454)', (leaf, value, route) => {
    // Nothing detects an unknown key, so each of these would otherwise sit in
    // the tree read by nobody — an `owner` above all, which an operator writes
    // believing it is in force.
    const config = Config.parseString(`actor-ts.coordination.lease.${leaf} = ${value}`);
    expect(() => readLeaseOptionsFromConfig(config)).toThrow(ConfigError);
    expect(() => readLeaseOptionsFromConfig(config)).toThrow(
      new RegExp(`^actor-ts\\.coordination\\.lease\\.${leaf} is read by nothing`),
    );
    expect(() => readLeaseOptionsFromConfig(config)).toThrow(route);
  });

  test('a lease built in code refuses them too, from its application.conf', () => {
    expect(() =>
      withApplicationConf(
        'actor-ts.coordination.lease { ttl = 30s, owner = "pod-1" }',
        () => new InMemoryLease({ name: 'refusing-lease', owner: 'pod-2' }),
      ),
    ).toThrow(/actor-ts\.coordination\.lease\.owner is read by nothing/);
  });
});

describe('readKubernetesLeaseOptionsFromConfig', () => {
  test('the bundled reference supplies exactly the six shipped defaults', () => {
    // Exact-object, own keys included, so a key added to reference.conf without
    // a reader — or a reader that quietly invents a field — shows up here.  A
    // `toEqual` alone catches that only when the field carries a value: it
    // waves through one written as `undefined`, which still shadows a default.
    expectExactOptions(readKubernetesLeaseOptionsFromConfig(reference), {
      namespacePath: DEFAULT_SERVICE_ACCOUNT_NAMESPACE_PATH,
      tokenPath: DEFAULT_SERVICE_ACCOUNT_TOKEN_PATH,
      caPath: DEFAULT_SERVICE_ACCOUNT_CA_PATH,
      tokenReloadIntervalMs: DEFAULT_TOKEN_RELOAD_INTERVAL_MS,
      operationTimeoutMs: DEFAULT_K8S_OPERATION_TIMEOUT_MS,
      leaseNameMaxLength: DEFAULT_LEASE_NAME_MAX_LENGTH,
    });
  });

  test('namespace is not among them — unset still means "read it from the mount"', () => {
    // Absent, not merely `undefined`: `toBeUndefined` cannot tell the two apart.
    expect(readKubernetesLeaseOptionsFromConfig(reference)).not.toHaveProperty('namespace');
  });

  test('reads every key an operator can set, namespace included', () => {
    const config = Config.parseString(`
      actor-ts.coordination.lease.kubernetes {
        namespace             = "actors"
        namespace-path        = "/etc/sa/namespace"
        token-path            = "/etc/sa/token"
        ca-path               = "/etc/sa/ca.crt"
        token-reload-interval = 90s
        operation-timeout     = 4s
        lease-name-max-length = 63
      }
    `);
    expectExactOptions(readKubernetesLeaseOptionsFromConfig(config), {
      namespace: 'actors',
      namespacePath: '/etc/sa/namespace',
      tokenPath: '/etc/sa/token',
      caPath: '/etc/sa/ca.crt',
      tokenReloadIntervalMs: 90_000,
      operationTimeoutMs: 4_000,
      leaseNameMaxLength: 63,
    });
  });

  test('an absent block stays absent', () => {
    expectExactOptions(readKubernetesLeaseOptionsFromConfig(Config.parseString('actor-ts {}')), {});
  });

  test('the common lease block is layered in alongside the kubernetes one', () => {
    const config = Config.parseString(`
      actor-ts.coordination.lease {
        ttl = 30s
        kubernetes { namespace = "actors", operation-timeout = 4s }
      }
    `);
    expect(withKubernetesLeaseConfigDefaults({ name: 'x', owner: 'o' } as never, config)).toEqual({
      name: 'x',
      owner: 'o',
      ttlMs: 30_000,
      namespace: 'actors',
      operationTimeoutMs: 4_000,
    });
  });

  test('explicit options outrank the config block', () => {
    const config = Config.parseString(`
      actor-ts.coordination.lease.kubernetes { namespace = "from-config", operation-timeout = 4s }
    `);
    const resolved = withKubernetesLeaseConfigDefaults({ name: 'x', owner: 'o', ttlMs: 5_000, namespace: 'from-code' }, config);
    expect(resolved.namespace).toBe('from-code');
    expect(resolved.operationTimeoutMs).toBe(4_000);
  });
});

describe('the lease constructors actually read the block (#859)', () => {
  test('InMemoryLease takes ttl and renewal-interval from application.conf', () => {
    const lease = withApplicationConf(
      'actor-ts.coordination.lease { ttl = 30s, renewal-interval = 11s }',
      // No ttlMs in code at all: without the config seam this construction
      // throws `ttlMs is required`.
      () => new InMemoryLease({ name: 'config-driven-lease', owner: 'pod-1' }),
    );
    releasable.push(lease);
    expect(lease).toBeInstanceOf(InMemoryLease);
  });

  test('a bad value in a config file is rejected exactly like a bad one in code', () => {
    expect(() =>
      withApplicationConf(
        'actor-ts.coordination.lease { ttl = 30s, renewal-interval = -1s }',
        () => new InMemoryLease({ name: 'rejected-lease', owner: 'pod-1' }),
      ),
    ).toThrow(/renewalIntervalMs/);
  });

  test('KubernetesLease takes its namespace and bounds from application.conf', async () => {
    const requested: string[] = [];
    const lease = withApplicationConf(
      `actor-ts.coordination.lease.kubernetes {
         namespace             = "from-config"
         lease-name-max-length = 32
       }`,
      () =>
        new KubernetesLease(
          KubernetesLeaseOptions.create()
            .withName(`singleton-${'y'.repeat(200)}`)
            .withOwner('pod-1')
            .withTtlMs(5_000)
            .withApiServerUrl('https://kubernetes.test')
            .withAuthToken('test-token')
            .withCaCert('<<test-ca-cert>>')
            .withAcquireRetries(1)
            .withClient({
              async request(_credentials, options) {
                requested.push(options.path);
                // 404 to the GET, 409 to the CREATE — the shortest path through
                // one acquire pass that touches both without modelling any state.
                return options.method === 'GET' ? { status: 404, body: { code: 404 } } : { status: 409, body: { code: 409 } };
              },
            }),
        ),
    );
    await lease.acquire();

    expect(requested[0]).toContain('/namespaces/from-config/leases/');
    const name = decodeURIComponent(requested[0]!.split('/leases/')[1]!);
    expect(name.length).toBeLessThanOrEqual(32);
  });
});

describe('a redirected mount is the mount the lease actually reads (#859)', () => {
  /**
   * Everything above stops at the reader: the three path keys are asserted to
   * land in an options object, and the validator's redirect rule is asserted to
   * fire — but nothing drove a lease against a mount that had been moved.  So
   * ignoring the paths entirely and reading the kubelet's defaults instead was
   * green over the whole coordination, config and docs suites, which is to say
   * `namespace-path`, `token-path` and `ca-path` were wired and held by nothing.
   *
   * These two cases use real files, one per credential half, with contents that
   * exist nowhere else.  The kubelet defaults they would otherwise be read from
   * are absent on a test machine, so a loader that ignored the paths could not
   * produce these bytes even by accident — it fails to find a mount at all.
   */
  const mountContents = {
    namespace: 'namespace-from-redirected-mount',
    token: 'token-from-redirected-mount',
    caCert: '<<ca-from-redirected-mount>>',
  };

  /** The credential a request carried came from the temp files, and from nowhere else. */
  const expectRedirectedMount = (recorded: RecordedRequest[]): void => {
    expect(recorded).not.toHaveLength(0);
    expect(recorded[0]!.authToken).toBe(mountContents.token);
    expect(recorded[0]!.caCert).toBe(mountContents.caCert);
    // `namespace-path`'s only observable effect: the namespace it names is the
    // one the Lease object is addressed in.
    expect(recorded[0]!.path).toContain(`/namespaces/${mountContents.namespace}/leases/`);
  };

  test('the three path keys from application.conf name the files the credential comes from', async () => {
    const paths = serviceAccountMount(mountContents);
    const recorded: RecordedRequest[] = [];
    const leaseOptions = KubernetesLeaseOptions.create()
      .withName('redirected-mount-lease')
      .withOwner('pod-1')
      .withTtlMs(5_000)
      .withAcquireRetries(1)
      .withClient(recordingClient(recorded));
    // JSON.stringify rather than the raw path: on Windows these are backslash
    // paths, and a bare `"C:\Users\…"` in HOCON is a run of invalid escapes.
    const lease = withApplicationConf(
      `actor-ts.coordination.lease.kubernetes {
         namespace-path = ${JSON.stringify(paths.namespacePath)}
         token-path     = ${JSON.stringify(paths.tokenPath)}
         ca-path        = ${JSON.stringify(paths.caPath)}
       }`,
      () => new KubernetesLease(leaseOptions),
    );
    await lease.acquire();

    expectRedirectedMount(recorded);
  });

  test('the same three paths supplied in code reach the same files', async () => {
    const paths = serviceAccountMount(mountContents);
    const recorded: RecordedRequest[] = [];
    const leaseOptions = KubernetesLeaseOptions.create()
      .withName('redirected-mount-lease')
      .withOwner('pod-1')
      .withTtlMs(5_000)
      .withAcquireRetries(1)
      .withNamespacePath(paths.namespacePath)
      .withTokenPath(paths.tokenPath)
      .withCaPath(paths.caPath)
      .withClient(recordingClient(recorded));
    const lease = new KubernetesLease(leaseOptions);
    await lease.acquire();

    expectRedirectedMount(recorded);
  });
});

describe('mount paths and an explicit API server are still all-or-nothing (#599, #859)', () => {
  test('a redirected mount path alongside apiServerUrl is refused', () => {
    // The path keys describe the in-cluster source; an explicit apiServerUrl
    // says that source is not in use. Accepting both is how #599's mix — the
    // Pod's own token sent to an operator-named host — could come back by a
    // new route.
    const contradictory = KubernetesLeaseOptions.create()
      .withName('lease')
      .withNamespace('actors')
      .withOwner('pod-1')
      .withTtlMs(5_000)
      .withApiServerUrl('https://k8s.example.internal')
      .withAuthToken('token')
      .withCaCert('<<ca>>')
      .withTokenPath('/etc/sa/token');
    expect(() => new KubernetesLease(contradictory)).toThrow(OptionsError);
    expect(() => new KubernetesLease(contradictory)).toThrow(/tokenPath/);
  });

  test('the shipped default path is not a redirect, so the ordinary triple still works', () => {
    // reference.conf ships all three paths, so after the config layer merges in
    // they are always present. "Supplied" therefore cannot mean "chosen" — the
    // rule has to compare against the default, and this is what says so.
    const explicitCredential = KubernetesLeaseOptions.create()
      .withName('lease')
      .withNamespace('actors')
      .withOwner('pod-1')
      .withTtlMs(5_000)
      .withApiServerUrl('https://k8s.example.internal')
      .withAuthToken('token')
      .withCaCert('<<ca>>')
      .withTokenPath(DEFAULT_SERVICE_ACCOUNT_TOKEN_PATH);
    expect(() => new KubernetesLease(explicitCredential)).not.toThrow();
  });

  test('a redirected path from a config file is refused just the same', () => {
    expect(() =>
      withApplicationConf(
        'actor-ts.coordination.lease.kubernetes.token-path = "/etc/sa/token"',
        () =>
          new KubernetesLease(
            KubernetesLeaseOptions.create()
              .withName('lease')
              .withNamespace('actors')
              .withOwner('pod-1')
              .withTtlMs(5_000)
              .withApiServerUrl('https://k8s.example.internal')
              .withAuthToken('token')
              .withCaCert('<<ca>>'),
          ),
      ),
    ).toThrow(/tokenPath/);
  });
});

describe('a lease reads the Config it is handed, and nothing else (#1454)', () => {
  /**
   * The constructors used to load the config chain themselves, every time, and
   * that was the only source they had: a lease built beside an `ActorSystem`
   * whose configuration came from `withConfig(…)` or `withConfigFile(…)` read
   * `ACTOR_TS_CONFIG` and `./application.conf` instead — and so would the
   * framework, building one from `actor-ts.coordination.lease`.  Handed a
   * `Config`, a lease reads that one and only that one: a value the second load
   * would have supplied must not leak in beneath it, which is what the cases
   * with an `application.conf` saying something else are for.
   */
  const leaseName = 'handed-config-lease';

  /** What the store holds for the lease right now: when its record runs out. */
  const expiryOf = (scheduler: ManualScheduler): number | undefined =>
    inMemoryLeaseStore.peek(leaseName, scheduler.now())?.expiresAt;

  afterEach(() => {
    inMemoryLeaseStore._clear();
  });

  test('InMemoryLease takes its ttl from the handed Config', async () => {
    const scheduler = new ManualScheduler();
    const leaseOptions = LeaseOptions.create().withName(leaseName).withOwner('pod-1').withScheduler(scheduler);
    // No ttlMs in code and no ACTOR_TS_CONFIG: unread, this throws `ttlMs is required`.
    const lease = new InMemoryLease(leaseOptions, Config.parseString('actor-ts.coordination.lease.ttl = 30s'));
    releasable.push(lease);

    expect(await lease.acquire()).toBe(true);
    expect(expiryOf(scheduler)).toBe(scheduler.now() + 30_000);
  });

  test('InMemoryLease lets nothing from application.conf in beneath the handed Config', async () => {
    const scheduler = new ManualScheduler();
    const leaseOptions = LeaseOptions.create().withName(leaseName).withOwner('pod-1').withScheduler(scheduler);
    const lease = withApplicationConf(
      'actor-ts.coordination.lease { ttl = 5s, renewal-interval = 1s }',
      () => new InMemoryLease(leaseOptions, Config.parseString('actor-ts.coordination.lease.ttl = 30s')),
    );
    releasable.push(lease);
    expect(await lease.acquire()).toBe(true);
    const acquiredExpiry = scheduler.now() + 30_000;
    expect(expiryOf(scheduler)).toBe(acquiredExpiry);

    // The handed config sets no renewal-interval, so it is derived from the
    // 30 s TTL — 10 s.  The file's 1 s must not arrive through the back door.
    scheduler.advance(1_000);
    expect(expiryOf(scheduler)).toBe(acquiredExpiry);
    scheduler.advance(9_000);
    expect(expiryOf(scheduler)).toBe(acquiredExpiry + 10_000);
  });

  test('KubernetesLease takes its namespace and bounds from the handed Config alone', async () => {
    const requested: string[] = [];
    const longName = `singleton-${'z'.repeat(40)}`;
    const leaseOptions = KubernetesLeaseOptions.create()
      .withName(longName)
      .withOwner('pod-1')
      .withApiServerUrl('https://kubernetes.test')
      .withAuthToken('test-token')
      .withCaCert('<<test-ca-cert>>')
      .withAcquireRetries(1)
      .withClient({
        async request(_credentials, options) {
          requested.push(options.path);
          return options.method === 'GET' ? { status: 404, body: { code: 404 } } : { status: 409, body: { code: 409 } };
        },
      });
    const handed = Config.parseString(`actor-ts.coordination.lease {
      ttl                  = 5s
      kubernetes.namespace = "from-handed-config"
    }`);
    const lease = withApplicationConf(
      `actor-ts.coordination.lease.kubernetes {
         namespace             = "from-application-conf"
         lease-name-max-length = 16
       }`,
      () => new KubernetesLease(leaseOptions, handed),
    );
    await lease.acquire();

    expect(requested[0]).toContain('/namespaces/from-handed-config/leases/');
    // The handed config names no bound, so the name goes out whole — the
    // file's 16 would have truncated it.
    expect(decodeURIComponent(requested[0]!.split('/leases/')[1]!)).toBe(longName);
  });
});
