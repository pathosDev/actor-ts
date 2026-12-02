/**
 * Configured `actor-ts.*` keys that nothing reads are named at start (#996).
 *
 * `Config.hasPath` cannot tell a misspelled key from one left unset, so a typo
 * loaded clean and the node ran on the default.  Pinned here: a typo is named,
 * with the sibling it most likely meant; a known key, an open map's own names
 * and a key outside `actor-ts.` are not; and the warning reaches the logger of
 * a system whose application file holds one.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { Config } from '../../../src/config/Config.js';
import { knownConfigPaths, unknownConfigKeys } from '../../../src/diagnostics/UnknownConfigKeys.js';
import { RecordingLogger } from '../../util/RecordingLogger.js';

const known = knownConfigPaths(Config.load({ appConfPath: join(tmpdir(), 'actor-ts-no-such-file.conf') })._sources()!.reference);
const unknownIn = (hocon: string): ReturnType<typeof unknownConfigKeys> =>
  unknownConfigKeys(Config.parseString(hocon).toJSON(), known);

const directories: string[] = [];
const systems: ActorSystem[] = [];
afterEach(async () => {
  for (const system of systems.splice(0)) await system.terminate();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('unknown actor-ts config keys (#996)', () => {
  test('a misspelled key is named, with the key it most likely meant', () => {
    expect(unknownIn('actor-ts.cluster.gossip-intervall = 200ms')).toEqual([
      { path: 'actor-ts.cluster.gossip-intervall', suggestion: 'actor-ts.cluster.gossip-interval' },
    ]);
  });

  test('a known key, an empty block and a key outside actor-ts are not', () => {
    expect(unknownIn('actor-ts.cluster.gossip-interval = 200ms\nactor-ts.http {}\nmy-app.feature = on')).toEqual([]);
  });

  test('the names an operator chooses inside an open map are not checked', () => {
    expect(
      unknownIn(
        [
          'actor-ts.circuit-breaker.payment-api.max-failures = 3',
          'actor-ts.cache.sessions.plugin = redis',
          'actor-ts.coordinated-shutdown.phases.drain-queue.timeout = 5s',
        ].join('\n'),
      ),
    ).toEqual([]);
  });

  test('a key far from every sibling is named without a guess', () => {
    expect(unknownIn('actor-ts.cluster.completely-unrelated-setting = 1')).toEqual([
      { path: 'actor-ts.cluster.completely-unrelated-setting' },
    ]);
  });

  test('a system warns about the unknown keys its application file sets', () => {
    const directory = mkdtempSync(join(tmpdir(), 'actor-ts-unknown-keys-'));
    directories.push(directory);
    const file = join(directory, 'application.conf');
    writeFileSync(file, 'actor-ts.cluster.gossip-intervall = 200ms\n');
    const log = new RecordingLogger();
    const config = Config.load({ appConfPath: file });
    systems.push(ActorSystem.create('unknown-keys', ActorSystemOptions.create().withLogger(log).withConfig(config)));
    expect(log.find('warn', 'unknown config key actor-ts.cluster.gossip-intervall')).toHaveLength(1);
  });
});
