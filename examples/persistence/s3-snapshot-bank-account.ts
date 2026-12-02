/**
 * Object-storage persistence: snapshots in S3 (or filesystem, or MinIO).
 *
 * The same `registerObjectStoragePlugins(...)` call — a plug-in passed to
 * `ActorSystemOptions.withPersistence({ plugins })` — wires:
 *   - `ObjectStorageSnapshotStore` → registered against the
 *     `PersistenceExtension` snapshot-store registry (config picks it up).
 *   - `ObjectStorageDurableStateStore` → returned in the handles for
 *     callers that want it (this example doesn't, but see durable-state-kv.ts).
 *
 * Compression and encryption are configured here as **resolver
 * functions** so the same plugin instance can write some persistence
 * IDs as gzipped clear-text and others as zstd + AES-GCM — useful for
 * multi-tenant deployments.  See README.md "Object-storage persistence".
 *
 * The example uses the filesystem backend by default so it runs offline.
 * To target a real S3-compatible bucket, swap `kind: 'filesystem'` for
 * the `kind: 's3'` block at the bottom — credentials are read from the
 * standard AWS env vars (`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY`).
 *
 *   bun run examples/persistence/s3-snapshot-bank-account.ts
 *
 * Pointing at MinIO — or Silo, its fork, which keeps the same port,
 * command and `minioadmin` default credentials:
 *   docker run --rm -p 9000:9000 pgsty/silo:RELEASE.2026-10-26T00-00-00Z server /data
 *   ACTOR_TS_S3=minio bun run examples/persistence/s3-snapshot-bank-account.ts
 */
import { match, P } from 'ts-pattern';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActorSystem, ActorSystemOptions } from '../../src/index.js';
import {
  InMemoryJournal,
  OBJECT_STORAGE_SNAPSHOT_PLUGIN_ID,
  ObjectStoragePluginOptions,
  PersistentActor,
  compressionByPrefix,
  everyNEvents,
  registerObjectStoragePlugins,
} from '../../src/persistence/index.js';
import type {
  CompressionConfig,
  EncryptionConfig,
  ObjectStorageBackendSpec,
  ObjectStoragePluginHandles,
} from '../../src/persistence/index.js';

type DepositCommand = { kind: 'deposit'; amount: number };
type WithdrawCommand = { kind: 'withdraw'; amount: number };
type BalanceCommand = { kind: 'balance' };
type Command = DepositCommand | WithdrawCommand | BalanceCommand;
type Event = { kind: 'deposited' | 'withdrew'; amount: number };
type State = { balance: number };

class Account extends PersistentActor<Command, Event, State> {
  constructor(readonly persistenceId: string) {
    super();
  }
  initialState(): State {
    return { balance: 0 };
  }
  onEvent(s: State, e: Event): State {
    return e.kind === 'deposited' ? { balance: s.balance + e.amount } : { balance: s.balance - e.amount };
  }
  // Snapshot every 3 events so we can see the object-storage writes
  // happen even on a short script.
  snapshotPolicy() {
    return everyNEvents<State, Event>(3);
  }
  // Per-actor compression — overrides the plugin default.  Each actor
  // gets to pick its own algorithm without touching plugin registration.
  override compression(): CompressionConfig {
    return { algorithm: 'zstd' };
  }
  // To enable client-side AES encryption per actor, return the override
  // below.  It encrypts this actor's snapshots and nothing else (#1430).
  // `encryption()` and `integrity()` on a `PersistentActor` protect its
  // snapshots only: every journal stores events as plaintext JSON, nothing
  // detects an event edited in place, and database-side controls —
  // transparent data encryption, an encrypted volume, access control — are
  // the only protection for events today.  The InMemoryJournal in `main()`
  // is no exception.
  //   override encryption(): EncryptionConfig {
  //     return {
  //       mode: 'client-aes256-gcm',
  //       masterKey: this.tenantKey(),
  //       // Required (#108) — the HKDF context.  Encode environment +
  //       // purpose + version so two deployments sharing a master key
  //       // never derive the same subkey.
  //       info: 'acme/prod/snapshot/v1',
  //     };
  //   }
  // Marker just to silence the unused-import lint for the type below.
  protected _enc(): EncryptionConfig | undefined {
    return undefined;
  }
  async onCommand(s: State, command: Command): Promise<void> {
    await match(command)
      .with({ kind: 'deposit', amount: P.number.gt(0) }, (c) => this.onDeposit(c))
      .with({ kind: 'withdraw' }, (c) => this.onWithdraw(s, c))
      .with({ kind: 'balance' }, () => this.onBalance(s))
      .otherwise(() => this.onUnhandled());
  }

  private reply(message: unknown): void {
    this.sender.forEach((sender) => sender.tell(message));
  }

  private async onDeposit(c: DepositCommand): Promise<void> {
    await this.persist({ kind: 'deposited', amount: c.amount }, (st) => this.reply({ balance: st.balance }));
  }

  private async onWithdraw(s: State, c: WithdrawCommand): Promise<void> {
    if (c.amount > s.balance) {
      this.reply(new Error('rejected'));
      return;
    }
    await this.persist({ kind: 'withdrew', amount: c.amount }, (st) => this.reply({ balance: st.balance }));
  }

  private async onBalance(s: State): Promise<void> {
    this.reply({ balance: s.balance });
  }

  private async onUnhandled(): Promise<void> {
    this.reply(new Error('rejected'));
  }
}

function pickBackend(): { spec: ObjectStorageBackendSpec; cleanup: () => void } {
  const mode = process.env.ACTOR_TS_S3;
  if (mode === 'minio') {
    return {
      spec: {
        kind: 's3',
        bucket: process.env.S3_BUCKET ?? 'actor-ts-example',
        region: 'us-east-1',
        endpoint: process.env.S3_ENDPOINT ?? 'http://localhost:9000',
        forcePathStyle: true,
        credentials: {
          accessKeyId: process.env.S3_ACCESS_KEY ?? 'minioadmin',
          secretAccessKey: process.env.S3_SECRET_KEY ?? 'minioadmin',
        },
      },
      cleanup: () => {
        /* MinIO bucket cleanup is up to the operator. */
      },
    };
  }
  if (mode === 's3') {
    if (!process.env.S3_BUCKET) {
      throw new Error('ACTOR_TS_S3=s3 requires S3_BUCKET env var');
    }
    return {
      spec: {
        kind: 's3',
        bucket: process.env.S3_BUCKET,
        region: process.env.AWS_REGION ?? 'us-east-1',
        // No credentials → SDK default chain (env, profile, IAM role).
      },
      cleanup: () => {
        /* live bucket — never auto-clean. */
      },
    };
  }
  // Default: ephemeral filesystem.
  const dir = mkdtempSync(join(tmpdir(), 'actor-ts-s3-example-'));
  return {
    spec: { kind: 'filesystem', dir },
    cleanup: () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

async function main(): Promise<void> {
  const { spec, cleanup } = pickBackend();
  const journal = new InMemoryJournal();

  // --- first incarnation: record events + snapshots ---
  const snapshotPluginOptions = ObjectStoragePluginOptions.create()
    .withBackend(spec)
    // The store appends its own 'snapshots/' namespace under this prefix,
    // keeping its keys disjoint from the durable-state store's (#716).
    .withPrefix('env-prod/')
    .withKeepN(2)
    .withCompression(
      compressionByPrefix({
        default: { algorithm: 'gzip' },
        'large/': { algorithm: 'zstd' },
      }),
    );
  // To enable client-side encryption, add to the chain above.  It covers
  // the snapshots, never the journal's events — see the note on `Account`:
  //   .withEncryption({
  //     mode: 'client-aes256-gcm',
  //     masterKey: new Uint8Array(32).fill(0xab),
  //     info: 'acme/prod/snapshot/v1',   // required — see EncryptionConfig
  //   })
  // The journal is an instance; the snapshot store is a plug-in, registered
  // inside `create`.  Its peer-dependency probes are awaited before
  // `whenReady()` resolves, and the handles it returns are kept for `close()`.
  let firstSnapshotStorage: ObjectStoragePluginHandles | undefined;
  const sys1Options = ActorSystemOptions.create()
    .withConfig({
      'actor-ts': {
        persistence: {
          'snapshot-store': { plugin: OBJECT_STORAGE_SNAPSHOT_PLUGIN_ID },
        },
      },
    })
    .withPersistence({
      journal,
      plugins: [
        async (persistence) => {
          firstSnapshotStorage = await registerObjectStoragePlugins(persistence, snapshotPluginOptions);
        },
      ],
    });
  const sys1 = ActorSystem.create('bank-s3', sys1Options);
  await sys1.whenReady();

  const acct1 = sys1.spawn(() => new Account('alice'), 'alice');
  for (const amount of [100, 50, 20, 30, 10, 5, 100]) {
    console.log('deposit', amount, '→', await acct1.ask({ kind: 'deposit', amount }, 500));
  }
  console.log('withdraw 60 →', await acct1.ask({ kind: 'withdraw', amount: 60 }, 500));
  console.log('balance     →', await acct1.ask({ kind: 'balance' }, 500));
  await sys1.terminate();
  // The plug-in owns the backend both stores share; it is released here,
  // once the system that wrote through it is down.
  await firstSnapshotStorage?.close();

  // --- second incarnation: recover from the same journal + snapshot bucket ---
  const restartSnapshotPluginOptions = ObjectStoragePluginOptions.create().withBackend(spec).withPrefix('env-prod/');
  let restartSnapshotStorage: ObjectStoragePluginHandles | undefined;
  const sys2Options = ActorSystemOptions.create()
    .withConfig({
      'actor-ts': {
        persistence: {
          'snapshot-store': { plugin: OBJECT_STORAGE_SNAPSHOT_PLUGIN_ID },
        },
      },
    })
    .withPersistence({
      journal,
      plugins: [
        async (persistence) => {
          restartSnapshotStorage = await registerObjectStoragePlugins(persistence, restartSnapshotPluginOptions);
        },
      ],
    });
  const sys2 = ActorSystem.create('bank-s3-restart', sys2Options);
  await sys2.whenReady();
  const acct2 = sys2.spawn(() => new Account('alice'), 'alice');
  console.log('after restart, balance →', await acct2.ask({ kind: 'balance' }, 500));
  await sys2.terminate();
  await restartSnapshotStorage?.close();

  cleanup();
}

void main();
