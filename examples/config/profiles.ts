/**
 * Config profiles and a secrets file (#1546): one `application.conf` whose
 * `profiles.<name>` blocks state what each environment changes, and a
 * `secrets.conf` above it whose values the config dump never shows.
 *
 *   bun run examples/config/profiles.ts
 *
 * The profile is chosen in code with `withProfile(...)`, which wins over
 * `ACTOR_TS_PROFILE`; a deployment usually sets the variable instead.  The
 * files are under `profiles/` and named in code, so the example runs from any
 * directory; a project of its own finds `./application.conf` and
 * `./secrets.conf` in its working directory.  The sample secrets file is
 * `example-secrets.conf` because `secrets.conf` is git-ignored at any depth.  The dump lines are what
 * `actor-ts.diagnostics.log-config-on-start = on` writes at startup: every key
 * with the layer it came from, and every value the secrets file supplied
 * withheld — `merchant-id` is not a credential-like name, the layer is what
 * hides it.
 */
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { ActorSystem, ActorSystemOptions, configDumpLines, LogLevel, NoopLogger } from '../../src/index.js';

const directory = join(dirname(fileURLToPath(import.meta.url)), 'profiles');

async function showProfile(profile: string): Promise<void> {
  const systemOptions = ActorSystemOptions.create()
    .withLogger(new NoopLogger())
    .withLogLevel(LogLevel.Off)
    .withConfigFile(join(directory, 'application.conf'))
    .withSecretsFile(join(directory, 'example-secrets.conf'))
    // Nothing else from wherever the example runs.
    .withReferenceConfigFile(false)
    .withEnvironmentFile(false)
    .withProfile(profile);
  const system = ActorSystem.create(`config-profiles-${profile}`, systemOptions);
  try {
    const config = system.config;
    console.log(`profile ${profile}:`);
    console.log('  GREETING    :', config.getString('my-app.greeting'), '(no profile changes it, so the root\'s)');
    console.log('  POOL SIZE   :', config.getInt('my-app.pool-size'));
    console.log('  DB HOST     :', config.getString('my-app.db.host'));
    console.log('  MERCHANT ID :', config.getString('my-app.merchant-id').length, 'characters, never printed');
    console.log('  profiles block in the effective tree:', config.hasPath('profiles'));
    console.log('  what the boot dump prints for these keys:');
    for (const line of configDumpLines(config).split('\n')) {
      if (line.startsWith('  my-app.')) console.log(`  ${line}`);
    }
  } finally {
    await system.terminate();
  }
}

async function main(): Promise<void> {
  await showProfile('production');
  console.log();
  await showProfile('staging');
}

void main();
