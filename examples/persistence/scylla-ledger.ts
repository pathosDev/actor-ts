/**
 * Realistic Cassandra/Scylla plug-in: an event-sourced bank account
 * persisted against a live ScyllaDB cluster.  The example connects to the
 * cluster named in `SCYLLA_CONTACT_POINTS` (comma-separated hosts); if the
 * env var is unset the demo prints the setup instructions and exits.
 *
 *   docker run --rm -p 9042:9042 --name scylla -d scylladb/scylla:latest
 *   SCYLLA_CONTACT_POINTS=127.0.0.1 bun run examples/persistence/scylla-ledger.ts
 *
 *   # Cassandra works identically:
 *   docker run --rm -p 9042:9042 --name cassandra -d cassandra:latest
 *   SCYLLA_CONTACT_POINTS=127.0.0.1 bun run examples/persistence/scylla-ledger.ts
 */
import { match } from 'ts-pattern';
import { ActorSystem, ActorSystemOptions } from '../../src/index.js';
import {
  CASSANDRA_JOURNAL_PLUGIN_ID,
  CASSANDRA_SNAPSHOT_PLUGIN_ID,
  CassandraJournalOptions,
  CassandraSnapshotStoreOptions,
  PersistenceExtensionId,
  PersistentActor,
  RegisterCassandraPluginsOptions,
  everyNEvents,
  registerCassandraPlugins,
  type SnapshotPolicy,
} from '../../src/persistence/index.js';

type DepositCommand = { kind: 'deposit'; amount: number };
type WithdrawCommand = { kind: 'withdraw'; amount: number };
type BalanceCommand = { kind: 'balance' };
type Command = DepositCommand | WithdrawCommand | BalanceCommand;

type DepositedEvent = { kind: 'deposited'; amount: number };
type WithdrawnEvent = { kind: 'withdrawn'; amount: number };
type Event = DepositedEvent | WithdrawnEvent;

type State = { readonly balance: number };

class Account extends PersistentActor<Command, Event, State> {
  override readonly persistenceId: string;
  override snapshotPolicy(): SnapshotPolicy<State, Event> {
    return everyNEvents<State, Event>(50);
  }

  constructor(accountId: string) {
    super();
    this.persistenceId = `account-${accountId}`;
  }

  override initialState(): State {
    return { balance: 0 };
  }

  override onEvent(state: State, e: Event): State {
    return match(e)
      .with({ kind: 'deposited' }, (d) => this.onDeposited(state, d))
      .with({ kind: 'withdrawn' }, (d) => this.onWithdrawn(state, d))
      .exhaustive();
  }

  private onDeposited(state: State, d: DepositedEvent): State {
    return { balance: state.balance + d.amount };
  }

  private onWithdrawn(state: State, d: WithdrawnEvent): State {
    return { balance: state.balance - d.amount };
  }

  override async onCommand(state: State, command: Command): Promise<void> {
    await match(command)
      .with({ kind: 'balance' }, () => this.onBalance(state))
      .with({ kind: 'withdraw' }, (c) => this.onWithdraw(state, c))
      .with({ kind: 'deposit' }, (c) => this.onDeposit(c))
      .exhaustive();
  }

  private reply(message: unknown): void {
    this.sender.forEach((s) => s.tell(message));
  }

  private async onBalance(state: State): Promise<void> {
    this.reply(state.balance);
  }

  private async onWithdraw(state: State, c: WithdrawCommand): Promise<void> {
    if (state.balance < c.amount) {
      this.reply({ error: 'insufficient funds' });
      return;
    }
    await this.persist({ kind: 'withdrawn', amount: c.amount }, (s) => this.reply(s.balance));
  }

  private async onDeposit(c: DepositCommand): Promise<void> {
    await this.persist({ kind: 'deposited', amount: c.amount }, (s) => this.reply(s.balance));
  }
}

async function main(): Promise<void> {
  const raw = process.env.SCYLLA_CONTACT_POINTS;
  if (!raw) {
    console.log(
      'SCYLLA_CONTACT_POINTS not set — skipping live run.\n'
        + 'Start Scylla locally with:\n'
        + '  docker run --rm -p 9042:9042 -d scylladb/scylla:latest\n'
        + 'then re-run with SCYLLA_CONTACT_POINTS=127.0.0.1 bun run '
        + __filename,
    );
    return;
  }
  const contactPoints = raw.split(',').map((s) => s.trim());

  const journalOptions = CassandraJournalOptions.create()
    .withContactPoints(contactPoints)
    .withKeyspace('actor_ts')
    .withAutoCreateKeyspace(true)
    .withAutoCreateTables(true)
    .withLocalDataCenter(process.env.SCYLLA_DC ?? 'datacenter1');
  const snapshotOptions = CassandraSnapshotStoreOptions.create()
    .withContactPoints(contactPoints)
    .withKeyspace('actor_ts')
    .withAutoCreateTables(true)
    .withLocalDataCenter(process.env.SCYLLA_DC ?? 'datacenter1')
    .withKeepN(5);
  const cassandraPluginsOptions = RegisterCassandraPluginsOptions.create()
    .withJournal(journalOptions)
    .withSnapshotStore(snapshotOptions);
  // The config selects the Cassandra plug-ins; the `plugins` slot registers
  // them inside `create`, so both are in place before the first actor starts.
  const systemOptions = ActorSystemOptions.create()
    .withConfig({
      'actor-ts': {
        persistence: {
          journal: { plugin: CASSANDRA_JOURNAL_PLUGIN_ID },
          'snapshot-store': { plugin: CASSANDRA_SNAPSHOT_PLUGIN_ID },
        },
      },
    })
    .withPersistence({ plugins: [(persistence) => registerCassandraPlugins(persistence, cassandraPluginsOptions)] });
  const system = ActorSystem.create('ledger', systemOptions);

  const alice = system.spawnAnonymous(() => new Account('alice'));

  console.log('--- first run ---');
  console.log('deposit 100 →', await alice.ask({ kind: 'deposit', amount: 100 }, 3_000));
  console.log('deposit 200 →', await alice.ask({ kind: 'deposit', amount: 200 }, 3_000));
  console.log('withdraw 50 →', await alice.ask({ kind: 'withdraw', amount: 50 }, 3_000));
  console.log('balance    →', await alice.ask({ kind: 'balance' }, 3_000));

  // "Crash" — stop the actor, rebuild, replay.
  // Not a drain sleep: `stop()` is fire-and-forget and this is not a
  // terminate(), so nothing else orders the old actor's last write against
  // the replay `alice2` does from the same persistence id.
  alice.stop();
  await Bun.sleep(50);
  console.log('--- second run (state replayed from Scylla) ---');
  const alice2 = system.spawnAnonymous(() => new Account('alice'));
  console.log('balance    →', await alice2.ask({ kind: 'balance' }, 3_000));

  const persistenceExtension = system.extension(PersistenceExtensionId);
  await persistenceExtension.journal.close?.();
  await persistenceExtension.snapshotStore.close?.();
  await system.terminate();
}

void main();
