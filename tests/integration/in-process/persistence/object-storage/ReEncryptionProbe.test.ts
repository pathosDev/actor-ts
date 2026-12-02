/**
 * #1050, its last open proposal: a keyring that holds the wrong key under a
 * version the corpus uses.  The completeness pre-check only asked whether
 * each version a sampled body names is *present*, so a ring in which an
 * operator reused a version number — the old entry deleted, a new key given
 * its number — passed it.  The sweep then rewrote every body it could read
 * and aborted on the first one it could not, leaving the corpus
 * half-rewritten: exactly what the pre-check exists to prevent for a
 * *missing* version.  The pre-check now decrypts one sampled body per
 * version, the way the sweep will, before anything is written.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FilesystemObjectStorageBackend } from '../../../../../src/persistence/object-storage/FilesystemObjectStorageBackend.js';
import { FilesystemObjectStorageOptions } from '../../../../../src/persistence/object-storage/FilesystemObjectStorageOptions.js';
import type { ObjectStorageBackend } from '../../../../../src/persistence/object-storage/ObjectStorageBackend.js';
import { reEncryptObjectStorage } from '../../../../../src/persistence/object-storage/ReEncryptionSweep.js';
import { ObjectStorageSnapshotStore } from '../../../../../src/persistence/snapshot-stores/ObjectStorageSnapshotStore.js';
import { ObjectStorageSnapshotStoreOptions } from '../../../../../src/persistence/snapshot-stores/ObjectStorageSnapshotStoreOptions.js';

const TEMP_TREE_BUDGET_MS = 30_000;
let dir = '';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'actor-ts-reencrypt-probe-'));
}, TEMP_TREE_BUDGET_MS);
afterEach(() => {
  // An empty path would empty the working directory on Bun's rmSync.
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
  dir = '';
}, TEMP_TREE_BUDGET_MS);

const info = 'acme/test/snapshot/v1';
const v0 = new Uint8Array(32).fill(0xa0);
const v1 = new Uint8Array(32).fill(0xa1);
const v2 = new Uint8Array(32).fill(0xa2);
/** The key an operator put under version 0 after deleting the real one. */
const notV0 = new Uint8Array(32).fill(0xee);

async function saveUnder(backend: ObjectStorageBackend, version: number, key: Uint8Array, persistenceId: string): Promise<void> {
  const storeOptions = ObjectStorageSnapshotStoreOptions.create()
    .withBackend(backend)
    .withEncryption({ mode: 'client-aes256-gcm', masterKeys: { active: { version, key } }, info });
  await new ObjectStorageSnapshotStore(storeOptions).save(persistenceId, 1, { persistenceId });
}

/** Every object's bytes, by key — to prove a refused sweep wrote nothing. */
async function corpus(backend: ObjectStorageBackend): Promise<Map<string, string>> {
  const bodies = new Map<string, string>();
  for (const item of await backend.list({ prefix: '' })) {
    const fetched = await backend.get(item.key);
    if (fetched.isSome()) bodies.set(item.key, Buffer.from(fetched.value.body).toString('base64'));
  }
  return bodies;
}

describe('reEncryptObjectStorage probes each sampled version before it writes (#1050)', () => {
  test('a version held by the wrong key is refused before a single body is rewritten', async () => {
    const backend = new FilesystemObjectStorageBackend(FilesystemObjectStorageOptions.create().withDir(dir));
    // Sorted first, and readable: without the probe the sweep rewrites it,
    // then aborts on the v0 body behind it.
    await saveUnder(backend, 2, v2, 'pid-a');
    await saveUnder(backend, 0, v0, 'pid-b');
    const before = await corpus(backend);

    const sweep = reEncryptObjectStorage(backend, {
      keyPrefix: '',
      keyring: {
        active: { version: 1, key: v1 },
        retired: [
          { version: 2, key: v2 },
          { version: 0, key: notV0 },
        ],
      },
      info,
    });

    await expect(sweep).rejects.toThrow(/version 0 .*does not decrypt/);
    expect(await corpus(backend)).toEqual(before);
  });

  test('the refusal names the version and an object, and says what to do', async () => {
    const backend = new FilesystemObjectStorageBackend(FilesystemObjectStorageOptions.create().withDir(dir));
    await saveUnder(backend, 0, v0, 'pid-b');
    let message = '';
    try {
      await reEncryptObjectStorage(backend, {
        keyPrefix: '',
        keyring: { active: { version: 1, key: v1 }, retired: [{ version: 0, key: notV0 }] },
        info,
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('version 0');
    expect(message).toContain('pid-b');
    expect(message).toContain('next free version');
  });

  test('a ring with the right keys sweeps as before', async () => {
    const backend = new FilesystemObjectStorageBackend(FilesystemObjectStorageOptions.create().withDir(dir));
    await saveUnder(backend, 2, v2, 'pid-a');
    await saveUnder(backend, 0, v0, 'pid-b');
    const result = await reEncryptObjectStorage(backend, {
      keyPrefix: '',
      keyring: {
        active: { version: 1, key: v1 },
        retired: [
          { version: 2, key: v2 },
          { version: 0, key: v0 },
        ],
      },
      info,
    });
    expect(result.rewrote).toBe(2);
  });

  test('verifyKeyringCompleteness: false skips the probe too, as it skips the presence check', async () => {
    const backend = new FilesystemObjectStorageBackend(FilesystemObjectStorageOptions.create().withDir(dir));
    await saveUnder(backend, 2, v2, 'pid-a');
    await saveUnder(backend, 0, v0, 'pid-b');
    const sweep = reEncryptObjectStorage(backend, {
      keyPrefix: '',
      keyring: {
        active: { version: 1, key: v1 },
        retired: [
          { version: 2, key: v2 },
          { version: 0, key: notV0 },
        ],
      },
      info,
      verifyKeyringCompleteness: false,
    });
    // Mid-corpus, as before: the first body is rewritten, the second aborts.
    await expect(sweep).rejects.toThrow();
  });
});
