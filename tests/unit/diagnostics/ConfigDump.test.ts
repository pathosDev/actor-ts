/**
 * The boot config dump — `actor-ts.diagnostics.log-config-on-start` (#867).
 *
 * Two halves.  The renderer is asserted directly, because the properties that
 * matter are properties of the *text*: what it withholds, what it admits it
 * does not withhold, and that a value cannot write a line of its own.  Then
 * the switch is asserted through a real `ActorSystem`, because "once, at
 * startup, only when asked" is a fact about the constructor and nothing
 * smaller can state it.
 *
 * **What still prints is pinned deliberately.**  Withholding is by key name,
 * by the secrets file, whose every value is withheld whatever its key is
 * called (#1546), and by the variable a value came out of when that
 * variable's name names a credential (#1788).
 * One kind of secret says so in the value itself: the userinfo of a URL,
 * which `scheme://user:password@host` marks by syntax, so that is masked
 * under any key name (#1458).  Everything neither rule can see — a bare
 * password in a `dsn`, a query-string token, SQL Server's `Password=` form,
 * memjs's scheme-less `user:password@host` — is printed in full, one case
 * asserts exactly that, and the documentation lists the same four in both
 * languages.  A test that only showed the redaction working would let that
 * list rot into a promise the code does not keep.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'bun:test';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { Config } from '../../../src/config/Config.js';
import type { ConfigObject, ConfigValue } from '../../../src/config/HoconParser.js';
import { configDumpLines, resolveConfigLeaves, secretLayerPaths } from '../../../src/diagnostics/ConfigDump.js';
import { DiagnosticsOptions } from '../../../src/diagnostics/DiagnosticsOptions.js';
import { CONFIG_REDACTED } from '../../../src/util/Constants.js';
import { RecordingLogger, type RecordedLog } from '../../util/RecordingLogger.js';

/**
 * A layered config with no `application.conf` in the middle.
 *
 * The path is named and does not exist, so the middle layer is empty whatever
 * the working directory holds — a real `application.conf` beside the test
 * runner would otherwise change what the header prints.
 */
const layered = (overrides: Record<string, unknown>): Config =>
  Config.load({ appConfPath: 'no-such-application.conf', overrides });

const dumpOf = (log: RecordingLogger): RecordedLog[] =>
  log.records.filter((record) => record.message.startsWith('configuration in effect'));

/** One body line of a dump, split back into the two columns that matter. */
type DumpLine = {
  readonly path: string;
  readonly value: string;
};

/**
 * The body of a dump, parsed.
 *
 * The header is dropped and the `  [layer]` suffix stripped, so a case can ask
 * what a key printed without restating the whole line format.  A path never
 * contains a space, so the first ` = ` is the column separator even when the
 * value holds one.
 */
const bodyOf = (text: string): DumpLine[] =>
  text
    .split('\n')
    .slice(1)
    .map((line) => {
      const at = line.indexOf(' = ');
      return { path: line.slice(2, at), value: line.slice(at + 3).replace(/ {2}\[[^\]]*\]$/, '') };
    });

/**
 * What one key printed, or a throw naming the key that has gone.
 *
 * The throw is the point: a case naming a key `reference.conf` no longer ships
 * would otherwise pass by asserting nothing.
 */
const printed = (text: string, path: string): string => {
  const line = bodyOf(text).find((one) => one.path === path);
  if (line === undefined) throw new Error(`the dump has no line for ${path}`);
  return line.value;
};

/** Every path the dump withheld, sorted as the dump sorts. */
const withheld = (text: string): string[] =>
  bodyOf(text)
    .filter((line) => line.value === CONFIG_REDACTED)
    .map((line) => line.path);

/**
 * The value the merged tree itself holds at a dotted path, read around the
 * renderer rather than through it — which is what lets a case compare what
 * was printed against what was there.
 */
const valueAt = (tree: ConfigObject, path: string): ConfigValue =>
  path.split('.').reduce<ConfigValue>((node, segment) => (node as ConfigObject)[segment]!, tree);

describe('configDumpLines — the text the dump writes', () => {
  test('a value whose KEY says it is a secret is withheld', () => {
    const text = configDumpLines(
      layered({
        'actor-ts': { cache: { redis: { password: 'hunter2' } } },
      }),
    );

    expect(text).toContain('actor-ts.cache.redis.password = <redacted>');
    expect(text).not.toContain('hunter2');
  });

  test('a password inside a URL is masked whatever the key is called (#1458)', () => {
    // `dsn` matches none of the credential words, so no key-name rule
    // withholds it — but the userinfo of a URL says it is a credential by
    // syntax alone, and that is what goes.
    const text = configDumpLines(
      layered({
        'my-app': { database: { dsn: 'postgres://user:hunter2@db/app' } },
      }),
    );

    expect(text).toContain('my-app.database.dsn = "postgres://***@db/app"');
    expect(text).not.toContain('hunter2');
  });

  test('what neither rule can see is printed in full — the stated remainder', () => {
    // Four credentials an operator can hold under a key that does not name
    // one, none of them a `scheme://user:password@host` URL.  Both docs pages
    // list exactly these; this is the assertion that keeps the list true, in
    // both directions — a mask widened to cover one of them turns this red
    // until the pages say so too.
    const text = configDumpLines(
      layered({
        'my-app': {
          // A password written out under a key called `dsn`.  The same value
          // read out of `${DATABASE_PASSWORD}` is withheld by its variable —
          // the case after this one (#1788).
          database: { dsn: 'hunter2' },
          ingest: {
            endpoint: 'https://logs.example/ingest?authToken=hunter3',
            'push-url': 'https://metrics.example/push?password=hunter4',
          },
          mssql: { 'connection-string': 'Server=db,1433;Database=app;User Id=sa;Password=hunter5' },
          memcached: { servers: 'memuser:hunter6@cache:11211,cache-2:11211' },
        },
      }),
    );

    expect(printed(text, 'my-app.database.dsn')).toBe('"hunter2"');
    expect(printed(text, 'my-app.ingest.endpoint')).toBe('"https://logs.example/ingest?authToken=hunter3"');
    expect(printed(text, 'my-app.ingest.push-url')).toBe('"https://metrics.example/push?password=hunter4"');
    expect(printed(text, 'my-app.mssql.connection-string')).toBe('"Server=db,1433;Database=app;User Id=sa;Password=hunter5"');
    expect(printed(text, 'my-app.memcached.servers')).toBe('"memuser:hunter6@cache:11211,cache-2:11211"');
  });

  test('the same password read out of a credential-named variable is withheld — the remainder shrank (#1788)', () => {
    const variable = 'CONFIG_DUMP_DATABASE_PASSWORD';
    const previous = process.env[variable];
    process.env[variable] = 'hunter2';
    try {
      const text = configDumpLines(
        Config.load({
          appConfPath: 'no-such-application.conf',
          overrides: Config.parseString(`my-app.database.dsn = \${${variable}}`),
        }),
      );

      expect(text).toContain(`my-app.database.dsn = <redacted>  [override, from $${variable}]`);
      expect(text).not.toContain('hunter2');
    } finally {
      if (previous === undefined) delete process.env[variable];
      else process.env[variable] = previous;
    }
  });

  test('only the userinfo goes: scheme, host, port, path and query print as written', () => {
    // Which Redis is configured is what the dump is read for, so the mask must
    // not normalise the rest of the string: no lower-cased host, no dropped
    // query, no added slash — the three things a `URL` round-trip does to it.
    const text = configDumpLines(
      layered({
        'my-app': {
          cache: { endpoint: 'rediss://default:hunter2@Redis.Example:6380/0?ssl_cert_reqs=required' },
        },
      }),
    );

    expect(printed(text, 'my-app.cache.endpoint')).toBe('"rediss://***@Redis.Example:6380/0?ssl_cert_reqs=required"');
  });

  test('every URL in a list is masked, and the list stays a list', () => {
    // A server list is the one shape that carries several credentials at once,
    // and a list is a single leaf — so the mask has to reach inside it.
    const text = configDumpLines(
      layered({
        'my-app': {
          nats: { servers: ['nats://a:hunter2@h1:4222', 'nats://h2:4222', 'nats://c:hunter3@h3:4222'] },
        },
      }),
    );

    expect(printed(text, 'my-app.nats.servers')).toBe('["nats://***@h1:4222","nats://h2:4222","nats://***@h3:4222"]');
    expect(text).not.toContain('hunter');
  });

  test('a URL in an object inside a list is masked as well', () => {
    // A list of endpoints written as objects is still one leaf, and the
    // object's own key (`url`) names no secret either.
    const text = configDumpLines(
      layered({
        'my-app': {
          replicas: [
            { name: 'primary', url: 'redis://:hunter2@r1:6379' },
            { name: 'replica', url: 'redis://r2:6379' },
          ],
        },
      }),
    );

    expect(printed(text, 'my-app.replicas')).toBe(
      '[{"name":"primary","url":"redis://***@r1:6379"},{"name":"replica","url":"redis://r2:6379"}]',
    );
  });

  test('a credential-named field of an object inside a list is withheld (found while #1458)', () => {
    // A list is one leaf, so the key rule read the path down to it and
    // stopped: `upstreams` names no secret, and the password printed in full.
    // The field's own name is read the way a path segment is.
    const text = configDumpLines(
      Config.load({
        appConfPath: 'no-such-application.conf',
        overrides: Config.parseString('my-app.upstreams = [ { host = "db-1", password = "hunter2" } ]'),
      }),
    );

    expect(printed(text, 'my-app.upstreams')).toBe('[{"host":"db-1","password":"<redacted>"}]');
    expect(text).not.toContain('hunter2');
  });

  test('a field inside a list is read by every word of its name, and a boolean is never withheld', () => {
    // The same three properties the path rule has: any whole word decides,
    // camel humps split, and a boolean carries nothing whatever it is called.
    const text = configDumpLines(
      layered({
        'my-app': {
          upstreams: [
            { host: 'db-2', 'api-key': 'sk-live-3', 'auth-header': 'Bearer y', passivation: 'idle' },
            { host: 'db-3', clientSecret: 'hunter3', 'key-prefix': 'orders:', auth: false },
          ],
        },
      }),
    );

    expect(printed(text, 'my-app.upstreams')).toBe(
      '[{"host":"db-2","api-key":"<redacted>","auth-header":"<redacted>","passivation":"idle"},'
        + '{"host":"db-3","clientSecret":"<redacted>","key-prefix":"<redacted>","auth":false}]',
    );
  });

  test('a credential-named field withholds what sits beneath it, nested lists included', () => {
    // A branch named like a credential declares its whole subtree, inside a
    // list exactly as outside one — except a boolean, which says nothing.
    const text = configDumpLines(
      layered({
        'my-app': {
          clusters: [
            {
              name: 'eu',
              credentials: { user: 'svc', 'rotate-on-start': true },
              nodes: [{ host: 'n1', token: 'hunter4' }],
              'api-keys': ['k1', 'k2'],
            },
          ],
        },
      }),
    );

    expect(printed(text, 'my-app.clusters')).toBe(
      '[{"name":"eu","credentials":{"user":"<redacted>","rotate-on-start":true},'
        + '"nodes":[{"host":"n1","token":"<redacted>"}],"api-keys":"<redacted>"}]',
    );
    expect(text).not.toContain('hunter4');
    expect(text).not.toContain('"k1"');
  });

  test('a URL substituted from the environment is masked — ${?REDIS_URL} through Config.load', () => {
    // The route the redis block's own reference.conf comment recommends.  The
    // line names the variable it came from (#1788), and a variable called
    // `…_REDIS_URL` names no credential, so the value is shown — with the
    // userinfo masked, which the URL says by syntax.
    const variable = 'ACTOR_TS_TEST_1458_REDIS_URL';
    const directory = mkdtempSync(join(tmpdir(), 'actor-ts-config-dump-'));
    const path = join(directory, 'application.conf');
    writeFileSync(path, `actor-ts.cache.redis.url = \${?${variable}}\n`, 'utf8');
    const previous = process.env[variable];
    process.env[variable] = 'redis://default:hunter2@redis.example:6379/0';
    try {
      const text = configDumpLines(Config.load({ appConfPath: path }));

      expect(text).toContain(
        'actor-ts.cache.redis.url = "redis://***@redis.example:6379/0"'
          + `  [application, overrides a lower layer, from $${variable}]`,
      );
      expect(text).not.toContain('hunter2');
    } finally {
      if (previous === undefined) delete process.env[variable];
      else process.env[variable] = previous;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('every key names the layer it came from, and says when it displaced one', () => {
    const text = configDumpLines(layered({ 'actor-ts': { actor: { throughput: 7 } } }));

    // `actor.throughput` ships in reference.conf, so an override displaces a
    // real lower-layer value — which is the whole question the dump answers.
    expect(text).toContain('actor-ts.actor.throughput = 7  [override, overrides a lower layer]');
    // A key only reference.conf sets is reported plainly, with no claim that
    // anything was displaced.
    expect(text).toContain('actor-ts.dispatcher.throughput = 16  [reference]');
  });

  test('the header counts what it withheld and names the file it looked for', () => {
    const text = configDumpLines(
      layered({
        'actor-ts': { cache: { redis: { password: 'hunter2' } } },
      }),
    );
    const head = text.split('\n')[0]!;

    expect(head).toContain('configuration in effect');
    expect(head).toContain('redacted by key name');
    expect(head).toContain('no-such-application.conf');
    // The count is a number of keys, and there are a great many; a header
    // reporting `0 keys` would mean the walk found nothing and every other
    // assertion here would be vacuous.
    expect(head).toMatch(/— (\d+) keys/);
    expect(Number(/— (\d+) keys/.exec(head)![1])).toBeGreaterThan(100);
  });

  test('the header counts the values it masked apart from the keys it withheld (#1458)', () => {
    const text = configDumpLines(
      layered({
        'my-app': {
          dsn: 'postgres://user:hunter2@db/app',
          mirrors: ['redis://:hunter3@r1:6379', 'redis://r2:6379'],
          health: 'https://status.example/health',
          // Withheld by its key, so it is counted there and not a second time
          // as masked: the two numbers add up to what the body hides.
          password: 'redis://u:hunter4@r3:6379',
        },
      }),
    );
    const head = text.split('\n')[0]!;

    expect(head).toContain(
      `, ${STOCK_WITHHELD.length + 1} redacted by key name, 0 redacted from a secrets file,`
        + ' 0 redacted by variable name, 0 with credential fields withheld, 2 with URL credentials masked;',
    );
  });

  test('the header counts a list whose fields it withheld, apart from the values it masked', () => {
    // Three lists: one with a withheld field, one with a masked URL, one with
    // both.  A count is a number of keys per kind of hiding, so the third is
    // in both — and none of them is a key withheld by name.
    const text = configDumpLines(
      layered({
        'my-app': {
          upstreams: [{ host: 'db-1', password: 'hunter2' }],
          mirrors: ['redis://:hunter3@r1:6379'],
          replicas: [{ url: 'redis://:hunter4@r2:6379', token: 'hunter5' }],
        },
      }),
    );
    const head = text.split('\n')[0]!;

    expect(head).toContain(
      `, ${STOCK_WITHHELD.length} redacted by key name, 0 redacted from a secrets file,`
        + ' 0 redacted by variable name, 2 with credential fields withheld, 2 with URL credentials masked;',
    );
    expect(text).not.toContain('hunter');
  });

  test('a config with no layers says so rather than reporting everything as reference', () => {
    // `parseString` has one source and no precedence to explain.  Calling all
    // of it `reference` would be a guess dressed as an answer.
    const text = configDumpLines(Config.parseString('actor-ts.actor.throughput = 5'));

    expect(text.split('\n')[0]!).toContain('layers unavailable');
  });

  test('a newline inside a value cannot forge a line of the dump', () => {
    // The realistic route in is `${?SOMETHING}` out of the environment, which
    // resolves into the merged tree as an ordinary string.  JSON-encoding the
    // value is what keeps a dump line one dump line.
    const forgery = 'billing\n  actor-ts.cluster.seed-nodes = ["evil"]  [reference]';
    const text = configDumpLines(layered({ 'actor-ts': { system: { name: forgery } } }));

    expect(text.split('\n')).not.toContain('  actor-ts.cluster.seed-nodes = ["evil"]  [reference]');
    expect(text).toContain('actor-ts.system.name = "billing\\n  actor-ts.cluster.seed-nodes');
  });

  test('a newline inside a key cannot forge a line of the dump either (found while #1546)', () => {
    // A quoted HOCON key may hold any character, an escaped newline included,
    // and the path is printed before the value is.  A key that is not a bare
    // one prints the way HOCON quotes it, escapes and all.
    const forgery = 'x\n  actor-ts.cluster.seed-nodes = ["evil"]  [reference]\n  y';
    const text = configDumpLines(layered({ 'my-app': { [forgery]: 'v' } }));

    expect(text.split('\n')).not.toContain('  actor-ts.cluster.seed-nodes = ["evil"]  [reference]');
    expect(text).toContain(`  my-app.${JSON.stringify(forgery)} = "v"  [override]`);
  });

  test('a list stays a list', () => {
    // Flattening `seed-nodes` into `seed-nodes.0` and `seed-nodes.1` would
    // turn one setting nobody configured into two.
    const text = configDumpLines(
      layered({
        'actor-ts': { cluster: { 'seed-nodes': ['one', 'two'] } },
      }),
    );

    expect(text).toContain('actor-ts.cluster.seed-nodes = ["one","two"]');
  });
});

describe('the layers, their names, and the secrets file (#1546)', () => {
  /**
   * An application file and a secrets file, each with a production profile.
   *
   * Every key is named like nothing in particular — no word of any of them is
   * one the name rule reads, which is why the secrets file appears in them as
   * `sealed` — so a key withheld here was withheld because of the file it is
   * in.
   */
  const PROFILED = {
    'application.conf': [
      'my-app { set-by-application = "a", set-by-profile = "a", set-by-sealed = "a",' + ' set-by-sealed-profile = "a" }',
      'profiles.production.my-app { set-by-profile = "b", set-by-sealed = "b", set-by-sealed-profile = "b" }',
    ].join('\n'),
    'secrets.conf': [
      'my-app { set-by-sealed = "s3cr3t-root", endpoint-value = "s3cr3t-1", set-by-sealed-profile = "c",'
        + ' set-by-sealed-only = "c" }',
      'profiles.production.my-app { set-by-sealed-profile = "s3cr3t-profile", set-by-sealed-only = "s3cr3t-2" }',
    ].join('\n'),
  } as const;

  /** A directory holding `files`, removed after `body` ran. */
  const inDirectory = <T>(files: Readonly<Record<string, string>>, body: (directory: string) => T): T => {
    const directory = mkdtempSync(join(tmpdir(), 'actor-ts-config-dump-layers-'));
    try {
      for (const [name, content] of Object.entries(files)) writeFileSync(join(directory, name), content, 'utf8');
      return body(directory);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };

  const profiledDump = (overrides: Record<string, unknown> = {}): string =>
    inDirectory(PROFILED, (directory) =>
      configDumpLines(
        Config.load({
          appConfPath: join(directory, 'application.conf'),
          secretsConfPath: join(directory, 'secrets.conf'),
          profile: 'production',
          overrides,
        }),
      ),
    );

  /** The `[layer]` column of one body line. */
  const originOf = (text: string, path: string): string => {
    const line = text.split('\n').find((one) => one.startsWith(`  ${path} = `));
    if (line === undefined) throw new Error(`the dump has no line for ${path}`);
    return /\[([^\]]*)\]$/.exec(line)![1]!;
  };

  test('every key names the layer it came from — a secrets-profile key reports as secrets', () => {
    const text = profiledDump({ 'my-app': { 'from-code': 'x' } });

    expect(originOf(text, 'actor-ts.dispatcher.throughput')).toBe('reference');
    expect(originOf(text, 'my-app.set-by-application')).toBe('application');
    expect(originOf(text, 'my-app.set-by-profile')).toBe('profile, overrides a lower layer');
    expect(originOf(text, 'my-app.set-by-sealed')).toBe('secrets, overrides a lower layer');
    expect(originOf(text, 'my-app.set-by-sealed-profile')).toBe('secrets, overrides a lower layer');
    // Displaced is counted in layers, not names: the profile's value of a key
    // only the secrets file sets still overrides the root's.
    expect(originOf(text, 'my-app.set-by-sealed-only')).toBe('secrets, overrides a lower layer');
    expect(originOf(text, 'my-app.from-code')).toBe('override');
  });

  test('a value the secrets file set is withheld whatever its key is called', () => {
    const text = profiledDump();

    expect(printed(text, 'my-app.endpoint-value')).toBe(CONFIG_REDACTED);
    expect(printed(text, 'my-app.set-by-sealed')).toBe(CONFIG_REDACTED);
    expect(printed(text, 'my-app.set-by-sealed-profile')).toBe(CONFIG_REDACTED);
    expect(text).not.toContain('s3cr3t');
    // The application file's keys of the same shape print: the file decides.
    expect(printed(text, 'my-app.set-by-profile')).toBe('"b"');
    expect(printed(text, 'my-app.set-by-application')).toBe('"a"');
  });

  test('withheld when a secrets layer holds the key, not only when it wins it', () => {
    // A key the code overrides still sits in the secrets file, and a value
    // that came out of that file under another name is the case this covers:
    // a WorkerMesh worker receives its whole tree as one overrides object.
    const text = profiledDump({ 'my-app': { 'endpoint-value': 'from-code' } });

    expect(originOf(text, 'my-app.endpoint-value')).toBe('override, overrides a lower layer');
    expect(printed(text, 'my-app.endpoint-value')).toBe(CONFIG_REDACTED);
  });

  test('the header counts the secrets-file values apart from the keys withheld by name', () => {
    const head = profiledDump().split('\n')[0]!;

    // set-by-sealed, endpoint-value, set-by-sealed-profile and set-by-sealed-only.
    expect(head).toContain(`, ${STOCK_WITHHELD.length} redacted by key name, 4 redacted from a secrets file,`);
  });

  test('the header prints the profile and the application and secrets files, and says which one was not there', () => {
    inDirectory({ 'application.conf': 'profiles.production {}' }, (directory) => {
      const application = join(directory, 'application.conf');
      const secrets = join(directory, 'secrets.conf');
      const head = configDumpLines(
        Config.load({
          appConfPath: application,
          secretsConfPath: secrets,
          profile: 'production',
        }),
      ).split('\n')[0]!;

      expect(head).toContain(
        `; profile: production; application.conf: ${application}; ` + `secrets.conf: ${secrets} (not found)`,
      );
    });
  });

  test('without a profile the header says so', () => {
    expect(configDumpLines(layered({})).split('\n')[0]!).toContain('; profile: (none);');
  });

  /**
   * Keys a HOCON file quotes because they hold a dot — a host name, a domain,
   * a version — at the secrets file's root, nested, and in its profile, and
   * one in each of the application file's two layers.
   *
   * None is named like a credential, so a value withheld here was withheld
   * because of the file it is in.  `"region.name"` sits beside the
   * application file's nested `region.name`: two keys that read the same once
   * their segments are joined with a dot.
   */
  const QUOTED = {
    'application.conf': [
      'my-app { "hosts.internal" = "db-1", region { name = "eu" } }',
      'profiles.production.my-app { "release.channel" = "stable" }',
    ].join('\n'),
    'secrets.conf': [
      '"db.dsn" = "dotted-root-1"',
      'my-app { "stripe.live" = "dotted-nested-2", "region.name" = "dotted-beside-3" }',
      'profiles.production { my-app { "payments.v2" = "dotted-profile-4" } }',
    ].join('\n'),
  } as const;

  const SECRETS_FILE_VALUES = ['dotted-root-1', 'dotted-nested-2', 'dotted-beside-3', 'dotted-profile-4'] as const;

  const quotedConfig = <T>(body: (config: Config) => T): T =>
    inDirectory(QUOTED, (directory) =>
      body(
        Config.load({
          appConfPath: join(directory, 'application.conf'),
          secretsConfPath: join(directory, 'secrets.conf'),
          profile: 'production',
        }),
      ),
    );

  test('a secrets-file value under a quoted key holding a dot is withheld — at the root, nested, in a profile', () => {
    quotedConfig((config) => {
      const text = configDumpLines(config);
      const leaves = resolveConfigLeaves(config);

      for (const value of SECRETS_FILE_VALUES) {
        expect(text).not.toContain(value);
        // Found by its value, so this holds however the path is spelled.
        const leaf = leaves.find((one) => one.value === value);
        expect(leaf, `no leaf holds ${value}`).toBeDefined();
        expect(leaf!.inSecretsFile).toBe(true);
        expect(leaf!.secret).toBe(true);
      }
      expect(text.split('\n')[0]!).toContain(', 4 redacted from a secrets file,');
    });
  });

  test('a quoted key holding a dot is attributed to the layer that set it', () => {
    quotedConfig((config) => {
      const layerHolding = (value: string): string | undefined =>
        resolveConfigLeaves(config).find((one) => one.value === value)?.layer;

      for (const value of SECRETS_FILE_VALUES) expect(layerHolding(value)).toBe('secrets');
      expect(layerHolding('db-1')).toBe('application');
      expect(layerHolding('stable')).toBe('profile');
    });
  });

  test('a key holding a dot prints quoted, as HOCON writes it, so it cannot pass for two keys', () => {
    quotedConfig((config) => {
      const text = configDumpLines(config);

      expect(text).toContain('\n  "db.dsn" = <redacted>  [secrets]');
      expect(text).toContain('\n  my-app."stripe.live" = <redacted>  [secrets]');
      expect(text).toContain('\n  my-app."payments.v2" = <redacted>  [secrets]');
      expect(text).toContain('\n  my-app."hosts.internal" = "db-1"  [application]');
      expect(text).toContain('\n  my-app."release.channel" = "stable"  [profile]');
      // The secrets file's key and the application file's nested one, each on
      // its own line under its own layer.
      expect(text).toContain('\n  my-app."region.name" = <redacted>  [secrets]');
      expect(text).toContain('\n  my-app.region.name = "eu"  [application]');
    });
  });

  test('the paths a worker is sent spell a quoted key the way the worker reads it', () => {
    // WorkerMesh sends the main thread's tree and `secretLayerPaths` of it; the
    // worker merges the tree as its overrides and holds its own leaves against
    // those paths.  Only one spelling of a key holding a dot can match.
    quotedConfig((main) => {
      const carried = Config._withSecretPaths(main.toJSON(), secretLayerPaths(main));
      const worker = Config.load({ appConfPath: 'no-such-application.conf', overrides: carried });
      const text = configDumpLines(worker);

      expect(secretLayerPaths(main)).toEqual([
        '"db.dsn"',
        'my-app."payments.v2"',
        'my-app."region.name"',
        'my-app."stripe.live"',
      ]);
      for (const value of SECRETS_FILE_VALUES) expect(text).not.toContain(value);
      expect(text).toContain('\n  my-app.region.name = "eu"  [override]');
    });
  });

  test('a quoted key cannot borrow the exemption of a shipped key it reads like', () => {
    // `actor-ts.distributed-data.durable-keys` prints although `keys` names a
    // credential, because reference.conf says what it holds.  A key of the
    // application's own that only reads like it once joined with dots is
    // another key, and the name rule reads it.
    const text = configDumpLines(
      Config.load({
        appConfPath: 'no-such-application.conf',
        overrides: Config.parseString('actor-ts { "distributed-data.durable-keys" = "sk-live-9" }'),
      }),
    );

    expect(text).not.toContain('sk-live-9');
    expect(printed(text, 'actor-ts."distributed-data.durable-keys"')).toBe(CONFIG_REDACTED);
    expect(printed(text, 'actor-ts.distributed-data.durable-keys')).toBe('[]');
  });
});

/**
 * The keys `reference.conf` ships that hold a credential slot.
 *
 * Named in full rather than counted, and asserted as the *whole* withheld set,
 * because both halves of that are the property worth pinning.  A shipped key
 * that stops being withheld is a leak; a shipped tuning value that starts
 * being withheld is the defect this block exists for — the heuristic reading
 * four letters of a longer word and hiding a number an operator came to check.
 * Either direction has to show up as a diff of this list.
 */
const STOCK_WITHHELD: readonly string[] = [
  'actor-ts.cache.memcached.password',
  'actor-ts.cache.redis.password',
  'actor-ts.logger.sinks.parseable.api-key',
  'actor-ts.logger.sinks.parseable.password',
  'actor-ts.logger.sinks.seq.api-key',
  'actor-ts.logger.sinks.splunk.token',
  'actor-ts.persistence.durable-state.cloudflare-d1.api-token',
  'actor-ts.persistence.durable-state.libsql.auth-token',
  'actor-ts.persistence.journal.cloudflare-d1.api-token',
  'actor-ts.persistence.journal.libsql.auth-token',
  'actor-ts.persistence.snapshot-store.cloudflare-d1.api-token',
  'actor-ts.persistence.snapshot-store.libsql.auth-token',
];

/**
 * Shipped tuning values whose names merely *contain* letters a credential also
 * spells, with the value each one has to print.
 *
 * Every one of these read `<redacted>` while the pattern was a bare substring
 * alternation over the full dotted path: `passivation` contains `pass`,
 * `keyspace` contains `key`, and `token-reload-interval` is a duration.  A
 * dump that hides these is worse than useless — it hides exactly the tuning an
 * operator turned the dump on to check, and teaches them the output cannot be
 * trusted.  Six of them hold a credential word whole — `per-key`, both
 * `key-prefix`es, `token-path`, `token-reload-interval`, `kms-key-id` — and
 * since every word of a name is read (#867) they print only because
 * `CONFIG_NEVER_REDACTED_PATHS` names them, which these rows pin.
 */
const STOCK_PRINTED: readonly (readonly [string, string])[] = [
  ['actor-ts.sharding.passivation-idle', '"5m"'],
  ['actor-ts.sharding.passivation.stop-timeout', '"0ms"'],
  ['actor-ts.sharding.passivation.replacement', '"least-recently-used"'],
  ['actor-ts.sharding.passivation.admission-filter', '"off"'],
  ['actor-ts.sharding.passivation.admission-window-proportion', '0'],
  ['actor-ts.sharding.passivation.segmented-protected-proportion', '0.8'],
  ['actor-ts.cluster.receptionist.max-subscribers-per-key', '1000'],
  ['actor-ts.distributed-data.durable-keys', '[]'],
  ['actor-ts.cache.redis.key-prefix', '""'],
  ['actor-ts.cache.memcached.key-prefix', '""'],
  ['actor-ts.persistence.journal.cassandra.keyspace', '""'],
  ['actor-ts.persistence.journal.cassandra.auto-create-keyspace', '"off"'],
  ['actor-ts.persistence.snapshot-store.cassandra.keyspace', '""'],
  ['actor-ts.persistence.snapshot-store.cassandra.auto-create-keyspace', '"off"'],
  ['actor-ts.http.cors.credentials', '"off"'],
  ['actor-ts.management.auth-protect-health', 'false'],
  ['actor-ts.coordination.lease.kubernetes.token-path', '"/var/run/secrets/kubernetes.io/serviceaccount/token"'],
  ['actor-ts.coordination.lease.kubernetes.token-reload-interval', '"1m"'],
  ['actor-ts.persistence.snapshot-store.object-storage.encryption.kms-key-id', '""'],
];

/**
 * Every key `reference.conf` ships that takes a connection URL (#1458).
 *
 * Named in full for the reason {@link STOCK_WITHHELD} is: a URL key that lands
 * later has to show up here as a line of diff, and so goes through the
 * one-pass audit below instead of being trusted to the mask by default.  None
 * of these names a secret, so every one of them printed a credential in full
 * before the mask read values.
 */
const STOCK_URL_KEYS: readonly string[] = [
  'actor-ts.cache.redis.url',
  'actor-ts.logger.sinks.gelf.url',
  'actor-ts.logger.sinks.loki.url',
  'actor-ts.logger.sinks.otlp.url',
  'actor-ts.logger.sinks.parseable.url',
  'actor-ts.logger.sinks.seq.url',
  'actor-ts.logger.sinks.splunk.url',
  'actor-ts.persistence.durable-state.cloudflare-d1.base-url',
  'actor-ts.persistence.durable-state.dynamodb.endpoint',
  'actor-ts.persistence.durable-state.libsql.url',
  'actor-ts.persistence.durable-state.mariadb.url',
  'actor-ts.persistence.durable-state.mongodb.url',
  'actor-ts.persistence.durable-state.mssql.url',
  'actor-ts.persistence.durable-state.postgres.url',
  'actor-ts.persistence.journal.cloudflare-d1.base-url',
  'actor-ts.persistence.journal.dynamodb.endpoint',
  'actor-ts.persistence.journal.libsql.url',
  'actor-ts.persistence.journal.mariadb.url',
  'actor-ts.persistence.journal.mongodb.url',
  'actor-ts.persistence.journal.mssql.url',
  'actor-ts.persistence.journal.postgres.url',
  'actor-ts.persistence.snapshot-store.cloudflare-d1.base-url',
  'actor-ts.persistence.snapshot-store.dynamodb.endpoint',
  'actor-ts.persistence.snapshot-store.libsql.url',
  'actor-ts.persistence.snapshot-store.mariadb.url',
  'actor-ts.persistence.snapshot-store.mongodb.url',
  'actor-ts.persistence.snapshot-store.mssql.url',
  'actor-ts.persistence.snapshot-store.object-storage.s3.endpoint',
  'actor-ts.persistence.snapshot-store.postgres.url',
];

describe('withheld by the variable that supplied the value (#1788)', () => {
  /**
   * `Config.load` over `files` in a fresh directory, every file named, so no
   * file in the working directory answers.  The variables come from the
   * `.env` among them, under names no shell sets.
   */
  const dumpOf = (files: Readonly<Record<string, string>>, overrides?: Config): string => {
    const directory = mkdtempSync(join(tmpdir(), 'actor-ts-config-dump-variables-'));
    try {
      for (const [name, content] of Object.entries(files)) writeFileSync(join(directory, name), content, 'utf8');
      return configDumpLines(
        Config.load({
          referenceConfPath: join(directory, 'reference.conf'),
          appConfPath: join(directory, 'application.conf'),
          secretsConfPath: join(directory, 'secrets.conf'),
          environmentFilePath: join(directory, '.env'),
          ...(overrides === undefined ? {} : { overrides }),
        }),
      );
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  };

  const ENVIRONMENT_FILE = 'CONFIG_DUMP_DB_PASSWORD=hunter2\nCONFIG_DUMP_DB_HOST=db-1\n';

  test('a value a credential-named variable supplied is withheld whatever its key is called', () => {
    const text = dumpOf({ '.env': ENVIRONMENT_FILE, 'application.conf': 'my-app.db = ${CONFIG_DUMP_DB_PASSWORD}' });

    expect(text).toContain('my-app.db = <redacted>  [application, from $CONFIG_DUMP_DB_PASSWORD]');
    expect(text).not.toContain('hunter2');
    expect(text.split('\n')[0]!).toContain(', 1 redacted by variable name,');
  });

  test('so are a key that refers to it and a string built from it', () => {
    const text = dumpOf({
      '.env': ENVIRONMENT_FILE,
      'application.conf': [
        'my-app.db.value = ${CONFIG_DUMP_DB_PASSWORD}',
        'my-app.copy = ${my-app.db.value}',
        'my-app.dsn = "host=db user=app password="${CONFIG_DUMP_DB_PASSWORD}',
      ].join('\n'),
    });

    for (const path of ['my-app.db.value', 'my-app.copy', 'my-app.dsn']) {
      expect(text).toContain(`${path} = <redacted>  [application, from $CONFIG_DUMP_DB_PASSWORD]`);
    }
    expect(text).not.toContain('hunter2');
    expect(text.split('\n')[0]!).toContain(', 3 redacted by variable name,');
  });

  test('and a value a higher file read out of a lower one, which the lower one took from the variable', () => {
    const text = dumpOf({
      '.env': ENVIRONMENT_FILE,
      'reference.conf': 'my-app.db.value = ${CONFIG_DUMP_DB_PASSWORD}',
      'application.conf': 'my-app.dsn = "postgres://app:"${my-app.db.value}"@db/app"',
    });

    expect(text).toContain('my-app.db.value = <redacted>  [project-reference, from $CONFIG_DUMP_DB_PASSWORD]');
    expect(text).toContain('my-app.dsn = <redacted>  [application, from $CONFIG_DUMP_DB_PASSWORD]');
    expect(text).not.toContain('hunter2');
  });

  test('a variable that names no credential is shown, and named', () => {
    const text = dumpOf({ '.env': ENVIRONMENT_FILE, 'application.conf': 'my-app.db.host = ${CONFIG_DUMP_DB_HOST}' });

    expect(text).toContain('my-app.db.host = "db-1"  [application, from $CONFIG_DUMP_DB_HOST]');
    expect(text.split('\n')[0]!).toContain(', 0 redacted by variable name,');
  });

  test('withheld in any layer: code that replaced the key does not bring the value back', () => {
    // Whether the value that won is the secret is not something the dump can
    // know, so it errs the way the secrets file does.
    const text = dumpOf(
      { '.env': ENVIRONMENT_FILE, 'application.conf': 'my-app.db = ${CONFIG_DUMP_DB_PASSWORD}' },
      Config.fromObject({ 'my-app': { db: 'replaced-in-code' } }),
    );

    expect(text).toContain('my-app.db = <redacted>  [override, overrides a lower layer]');
    expect(text).not.toContain('replaced-in-code');
  });

  test('code overrides composed with merge and withFallback keep the variables of both sides', () => {
    const variable = 'CONFIG_DUMP_COMPOSED_TOKEN';
    const previous = process.env[variable];
    process.env[variable] = 'hunter2';
    try {
      const fromVariable = Config.parseString(`my-app.merged = \${${variable}}`);
      const plain = Config.parseString('my-app.plain = 1');
      for (const overrides of [plain.merge(fromVariable), fromVariable.merge(plain), plain.withFallback(fromVariable)]) {
        const text = configDumpLines(Config.load({ appConfPath: 'no-such-application.conf', overrides }));
        expect(text).toContain(`my-app.merged = <redacted>  [override, from $${variable}]`);
        expect(text).toContain('my-app.plain = 1  [override]');
      }
    } finally {
      if (previous === undefined) delete process.env[variable];
      else process.env[variable] = previous;
    }
  });

  test('a loaded config passed back in as overrides keeps the variables of every layer it read', () => {
    const directory = mkdtempSync(join(tmpdir(), 'actor-ts-config-dump-variables-'));
    try {
      writeFileSync(join(directory, '.env'), ENVIRONMENT_FILE, 'utf8');
      writeFileSync(join(directory, 'reference.conf'), 'my-app.db = ${CONFIG_DUMP_DB_PASSWORD}', 'utf8');
      const loaded = Config.load({
        referenceConfPath: join(directory, 'reference.conf'),
        appConfPath: false,
        secretsConfPath: false,
        environmentFilePath: join(directory, '.env'),
      });
      const text = configDumpLines(Config.load({ appConfPath: 'no-such-application.conf', overrides: loaded }));

      expect(text).toContain('my-app.db = <redacted>  [override, from $CONFIG_DUMP_DB_PASSWORD]');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('a variable whose name is not a plain one is named JSON-encoded, so it cannot pass for the line', () => {
    // A quoted substitution path looks its variable up quotes and all, so the
    // name can hold whatever the quotes do — here a `]` and a `, from`.
    const text = dumpOf({
      '.env': '"db], from $NOTHING"=db-2\n',
      'application.conf': 'my-app.db.host = ${"db], from $NOTHING"}',
    });

    expect(text).toContain(`my-app.db.host = "db-2"  [application, from $${JSON.stringify('"db], from $NOTHING"')}]`);
  });

  test('the project reference.conf and its profile report as project-reference, and the header names it and the .env file', () => {
    const directory = mkdtempSync(join(tmpdir(), 'actor-ts-config-dump-variables-'));
    try {
      writeFileSync(
        join(directory, 'reference.conf'),
        ['my-app { pool-size = 4, mode = "root" }', 'profiles.production.my-app.mode = "production"'].join('\n'),
        'utf8',
      );
      const text = configDumpLines(
        Config.load({
          referenceConfPath: join(directory, 'reference.conf'),
          appConfPath: join(directory, 'application.conf'),
          secretsConfPath: false,
          environmentFilePath: join(directory, '.env'),
          profile: 'production',
        }),
      );
      const head = text.split('\n')[0]!;

      expect(text).toContain('my-app.pool-size = 4  [project-reference]');
      expect(text).toContain('my-app.mode = "production"  [project-reference, overrides a lower layer]');
      expect(head).toContain(`; reference.conf: ${join(directory, 'reference.conf')};`);
      expect(head).toContain(`; environment file: ${join(directory, '.env')} (not found)`);
      expect(head).toContain('; secrets.conf: (none)');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('every stock key that takes a URL, audited in one pass (#1458)', () => {
  test('the list above is every stock leaf named url, base-url or endpoint', () => {
    const text = configDumpLines(layered({}));
    const named = bodyOf(text)
      .map((line) => line.path)
      .filter((path) => /\.(?:url|base-url|endpoint)$/.test(path));

    expect([...named].sort()).toEqual([...STOCK_URL_KEYS].sort());
  });

  test('a credentialed URL in every one of them at once, and the dump prints none of the secrets', () => {
    // One config, one dump: the audit the issue asked for is a single pass,
    // and a mask that depended on which subsystem a key belongs to would show
    // up here as the one line that still carries its secret.
    const overlay = STOCK_URL_KEYS.map(
      (path, index) => `${path} = "https://audit-user:audit-secret-${index}@host-${index}.example:8443/base"`,
    ).join('\n');
    const text = configDumpLines(
      Config.load({
        appConfPath: 'no-such-application.conf',
        overrides: Config.parseString(overlay),
      }),
    );

    STOCK_URL_KEYS.forEach((path, index) => {
      expect(printed(text, path)).toBe(`"https://***@host-${index}.example:8443/base"`);
    });
    expect(text).not.toContain('audit-secret');
    expect(text.split('\n')[0]!).toContain(`, ${STOCK_URL_KEYS.length} with URL credentials masked;`);
  });
});

describe('what the dump withholds in a stock configuration (#867)', () => {
  test.each(STOCK_PRINTED)('%s prints its value rather than <redacted>', (path, value) => {
    expect(printed(configDumpLines(layered({})), path)).toBe(value);
  });

  test.each([...STOCK_WITHHELD])('%s is withheld', (path) => {
    expect(printed(configDumpLines(layered({})), path)).toBe(CONFIG_REDACTED);
  });

  test('those credential slots are the ONLY keys a stock tree withholds', () => {
    expect(withheld(configDumpLines(layered({})))).toEqual([...STOCK_WITHHELD]);
  });

  test('a stock tree carries no URL credentials, so the mask moves none of its values (#1458)', () => {
    // Every printed line against the value the tree itself holds, read around
    // the renderer: a mask that reached past the userinfo of a URL would show
    // up here as a stock value an operator can no longer read back.
    const config = layered({});
    const text = configDumpLines(config);
    const tree = config.toJSON();
    const printedLines = bodyOf(text).filter((line) => line.value !== CONFIG_REDACTED);
    const moved = printedLines.filter((line) => line.value !== JSON.stringify(valueAt(tree, line.path)));

    expect(text.split('\n')[0]!).toContain(', 0 with URL credentials masked;');
    // Vacuity guard: the comparison has to have run over the whole tree.
    expect(printedLines.length).toBeGreaterThan(400);
    expect(moved).toEqual([]);
  });
});

describe('which key names count as naming a secret', () => {
  test('a secret word inside a longer word is not that word', () => {
    // `passivation` is not `pass` and `keyspace` is not `key`.  A substring
    // alternation cannot tell them apart; the tokens of the name can.
    const text = configDumpLines(
      layered({
        'my-app': { passivation: 'aggressive', keyspace: 'billing', authority: 'eu-west' },
      }),
    );

    expect(printed(text, 'my-app.passivation')).toBe('"aggressive"');
    expect(printed(text, 'my-app.keyspace')).toBe('"billing"');
    expect(printed(text, 'my-app.authority')).toBe('"eu-west"');
  });

  /**
   * Names with a credential word that is not the last one, each with a value
   * that would be worth having: the cases a rule reading only the last word
   * of a name printed in full (#867).
   */
  const CREDENTIAL_WORD_NOT_LAST: Readonly<Record<string, string | number>> = {
    'auth-header': 'Bearer eyJhbGciOiJIUzI1NiJ9.e30.sig',
    'secret-value': 'hunter2',
    'password-plain': 'correct horse',
    'token-string': 'tk-live-1',
    'api-key-id': 'AKIA0000EXAMPLE',
    'token-bucket-size': 64,
    'key-prefix': 'orders:',
    'max-requests-per-token': 50,
    'secret-per-tenant': 'hunter3',
  };

  test('any whole word of a name can name the credential, wherever it stands', () => {
    // `auth-header` carries a bearer token, and nothing about the order of
    // words in a name says which one names the value.  So every word is read,
    // and a tuning value with a credential word in its name — a token bucket's
    // size — is withheld with it: an unreadable number costs less than a
    // printed password.
    const text = configDumpLines(layered({ 'my-app': CREDENTIAL_WORD_NOT_LAST }));

    for (const name of Object.keys(CREDENTIAL_WORD_NOT_LAST)) {
      expect(printed(text, `my-app.${name}`), name).toBe(CONFIG_REDACTED);
    }
  });

  test('a boolean under any of those names is still never withheld', () => {
    const booleans = Object.fromEntries(
      Object.keys(CREDENTIAL_WORD_NOT_LAST).map((name, index) => [name, [true, 'off', 'yes'][index % 3]!]),
    );
    const text = configDumpLines(layered({ 'my-app': booleans }));

    for (const [name, value] of Object.entries(booleans)) {
      expect(printed(text, `my-app.${name}`), name).toBe(JSON.stringify(value));
    }
  });

  test('a camelCase key is read as words too, so it cannot slip through', () => {
    // Nothing forces an application subtree into kebab-case, and a redaction
    // that only understands one spelling is a redaction with a hole in it.
    const text = configDumpLines(
      layered({
        'my-app': { apiKey: 'sk-live-2', clientSecret: 'hunter2', keyPrefix: 'orders:', authHeader: 'Bearer x' },
      }),
    );

    expect(printed(text, 'my-app.apiKey')).toBe(CONFIG_REDACTED);
    expect(printed(text, 'my-app.clientSecret')).toBe(CONFIG_REDACTED);
    expect(printed(text, 'my-app.keyPrefix')).toBe(CONFIG_REDACTED);
    expect(printed(text, 'my-app.authHeader')).toBe(CONFIG_REDACTED);
  });

  test('a value from HOCON’s boolean vocabulary is never withheld', () => {
    // Six spellings, all of them public.  `auth-protect-health = false` says
    // nothing a reader did not already know, whatever the key is called, and
    // a `<redacted>` there is pure noise.
    const text = configDumpLines(
      layered({
        'my-app': { password: 'off', 'api-token': false, 'client-secret': 'yes' },
      }),
    );

    expect(printed(text, 'my-app.password')).toBe('"off"');
    expect(printed(text, 'my-app.api-token')).toBe('false');
    expect(printed(text, 'my-app.client-secret')).toBe('"yes"');
  });

  test('a real credential is still withheld under every spelling', () => {
    const text = configDumpLines(
      layered({
        'my-app': {
          password: 'hunter2',
          passphrase: 'correct horse',
          secret: 's',
          'client-secret': 's',
          token: 't',
          'auth-token': 't',
          'api-key': 'k',
          'private-key': 'k',
          credentials: 'c',
          'api-keys': ['k1', 'k2'],
        },
      }),
    );

    for (const line of bodyOf(text).filter((one) => one.path.startsWith('my-app.'))) {
      expect(line.value).toBe(CONFIG_REDACTED);
    }
  });

  /**
   * Spellings a cut into words cannot reach (#1759): a word numbered by a
   * digit, a credential word glued onto another, the four `…key` compounds,
   * `authorization`, `pass` alone, and `pwd` — beside another word of its
   * segment, and as a segment of its own, because a key's name is its whole
   * path: `my-app.pwd` is no lone `pwd`.
   */
  const GLUED_AND_NUMBERED = [
    'password2',
    'secret1',
    'apiKey2',
    'db-password1',
    'apikey',
    'apitoken',
    'accesskey',
    'secretkey',
    'privatekey',
    'authorization',
    'pgpassword',
    'clientsecret',
    'ghtoken',
    'mysql-pwd',
    'pwd',
    'pass',
  ] as const;

  /**
   * What the widened rule must still print: words that only end on a
   * credential word, and the gap it names, `sshkey`.  A lone `pwd` — a
   * shell's working directory — can only be a variable's whole name, which
   * the variable-name case below asserts.
   */
  const STILL_PRINTED = [
    'monkey',
    'turkey',
    'keyspace',
    'passivation-idle',
    'compass',
    'bypass',
    'oauth',
    'path',
    'sshkey',
  ] as const;

  test('a pwd field of an object inside a list is withheld: its name goes on from the key (#1759)', () => {
    const text = configDumpLines(layered({ 'my-app': { upstreams: [{ host: 'db-1', pwd: 'hunter2' }] } }));

    expect(printed(text, 'my-app.upstreams')).toBe('[{"host":"db-1","pwd":"<redacted>"}]');
  });

  test('a credential word numbered, glued onto another, or spelled pwd beside another word (#1759)', () => {
    const text = configDumpLines(
      layered({
        'my-app': Object.fromEntries(GLUED_AND_NUMBERED.map((name) => [name, `value-of-${name}`])),
      }),
    );

    for (const name of GLUED_AND_NUMBERED) expect(printed(text, `my-app.${name}`)).toBe(CONFIG_REDACTED);
    expect(text).not.toContain('value-of-');
  });

  test('the widened rule still prints what only ends on a credential word (#1759)', () => {
    const text = configDumpLines(
      layered({
        'my-app': Object.fromEntries(STILL_PRINTED.map((name) => [name, `value-of-${name}`])),
      }),
    );

    for (const name of STILL_PRINTED) expect(printed(text, `my-app.${name}`)).toBe(`"value-of-${name}"`);
  });

  test('a variable name is read by the same rule as a key (#1759, #1788)', () => {
    const directory = mkdtempSync(join(tmpdir(), 'actor-ts-config-dump-variable-names-'));
    const credentialNamed = ['PGPASSWORD', 'MYSQL_PWD', 'REDIS_PASS', 'APIKEY', 'CLIENTSECRET', 'GHTOKEN', 'DB_PASSWORD2'];
    const plainNamed = ['CONFIG_DUMP_PORT', 'CONFIG_DUMP_MONKEY', 'CONFIG_DUMP_PATH', 'PWD'];
    try {
      writeFileSync(
        join(directory, '.env'),
        [...credentialNamed, ...plainNamed].map((name) => `${name}=from-${name}`).join('\n'),
      );
      writeFileSync(
        join(directory, 'application.conf'),
        [...credentialNamed, ...plainNamed].map((name, index) => `my-app.value-${index} = \${${name}}`).join('\n'),
      );
      const config = Config.load({
        referenceConfPath: false,
        appConfPath: join(directory, 'application.conf'),
        secretsConfPath: false,
        environmentFilePath: join(directory, '.env'),
      });
      const leaves = new Map(resolveConfigLeaves(config).map((leaf) => [leaf.path, leaf]));

      [...credentialNamed, ...plainNamed].forEach((name, index) => {
        const leaf = leaves.get(`my-app.value-${index}`)!;
        // A variable the shell running the suite sets wins over the file; the
        // name is what counts, so only the name is asserted.
        expect(leaf.variables).toEqual([name]);
        expect(leaf.secret, name).toBe(credentialNamed.includes(name));
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('actor-ts.diagnostics.log-config-on-start — the switch', () => {
  test('a system nobody configured writes no dump', async () => {
    const log = new RecordingLogger();
    const system = ActorSystem.create('dump-off', ActorSystemOptions.create().withLogger(log));

    // An absence, and it needs no polling: the dump is written on the
    // constructor's own stack or not at all.
    expect(dumpOf(log)).toHaveLength(0);
    await system.terminate();
  });

  test('HOCON turns it on, and the dump appears exactly once, at info', async () => {
    const log = new RecordingLogger();
    const systemOptions = ActorSystemOptions.create()
      .withLogger(log)
      .withConfig({ 'actor-ts': { diagnostics: { 'log-config-on-start': true } } });
    const system = ActorSystem.create('dump-on', systemOptions);

    expect(dumpOf(log)).toHaveLength(1);
    expect(dumpOf(log)[0]!.level).toBe('info');
    // `info` and not `debug`: an operator who asked for the dump has asked
    // for output, and a switch that needs a second switch reads as broken.
    expect(dumpOf(log)[0]!.message).toContain('actor-ts.diagnostics.log-config-on-start = true');

    // Still exactly one after the system has finished starting: the record is
    // written in the constructor, so nothing later can produce a second.
    await system.terminate();
    expect(dumpOf(log)).toHaveLength(1);
  });

  test('withDiagnostics turns it on too, so the explicit layer is reachable', async () => {
    const log = new RecordingLogger();
    const diagnosticsOptions = DiagnosticsOptions.create().withLogConfigOnStart();
    const systemOptions = ActorSystemOptions.create().withLogger(log).withDiagnostics(diagnosticsOptions);
    const system = ActorSystem.create('dump-on-code', systemOptions);

    expect(dumpOf(log)).toHaveLength(1);
    await system.terminate();
  });

  test('the record a real system writes redacts the same keys the renderer does', async () => {
    const log = new RecordingLogger();
    const systemOptions = ActorSystemOptions.create()
      .withLogger(log)
      .withConfig({
        'actor-ts': {
          diagnostics: { 'log-config-on-start': true },
          cache: { redis: { password: 'hunter2' } },
        },
      });
    const system = ActorSystem.create('dump-redacts', systemOptions);

    expect(dumpOf(log)[0]!.message).toContain('actor-ts.cache.redis.password = <redacted>');
    expect(dumpOf(log)[0]!.message).not.toContain('hunter2');
    await system.terminate();
  });

  test('the record a real system writes masks a URL’s credentials the same way (#1458)', async () => {
    // The channel that matters most: this record goes to every configured
    // sink.  Two stock URL keys, neither named like a secret — `enabled` stays
    // off, so setting the Loki URL starts no sink.
    const log = new RecordingLogger();
    const systemOptions = ActorSystemOptions.create()
      .withLogger(log)
      .withConfig({
        'actor-ts': {
          diagnostics: { 'log-config-on-start': true },
          cache: { redis: { url: 'redis://default:hunter2@redis.example:6379/0' } },
          logger: { sinks: { loki: { url: 'https://tenant:hunter3@loki.example' } } },
        },
      });
    const system = ActorSystem.create('dump-masks-urls', systemOptions);
    try {
      const message = dumpOf(log)[0]!.message;

      expect(message).toContain('actor-ts.cache.redis.url = "redis://***@redis.example:6379/0"');
      expect(message).toContain('actor-ts.logger.sinks.loki.url = "https://***@loki.example"');
      expect(message).not.toContain('hunter');
    } finally {
      await system.terminate();
    }
  });

  test('the record a real system writes withholds a credential field inside a list (found while #1458)', async () => {
    const log = new RecordingLogger();
    const systemOptions = ActorSystemOptions.create()
      .withLogger(log)
      .withConfig({
        'actor-ts': { diagnostics: { 'log-config-on-start': true } },
        'my-app': { upstreams: [{ host: 'db-1', password: 'hunter2' }] },
      });
    const system = ActorSystem.create('dump-withholds-list-fields', systemOptions);
    try {
      const message = dumpOf(log)[0]!.message;

      expect(message).toContain('my-app.upstreams = [{"host":"db-1","password":"<redacted>"}]');
      expect(message).not.toContain('hunter2');
    } finally {
      await system.terminate();
    }
  });
});
