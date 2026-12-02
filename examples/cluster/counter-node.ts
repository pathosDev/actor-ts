/**
 * Cluster + Sharding demo.  Every counter entity lives on exactly one node
 * at any moment; nodes see each other via gossip and rebalance when one
 * dies.
 *
 * Terminal 1:  bun run examples/cluster/counter-node.ts --port 9001
 * Terminal 2:  bun run examples/cluster/counter-node.ts --port 9002 --seeds 127.0.0.1:9001
 * Terminal 3:  bun run examples/cluster/counter-node.ts --port 9003 --seeds 127.0.0.1:9001
 *
 * Kill terminal 2 and watch terminals 1 and 3 pick up the stranded shards —
 * at once after a Ctrl+C, which leaves the cluster gracefully, and about
 * 4.5 s after a hard kill, once the keep-majority strategy configured below
 * removes the dead node.
 */
import { match } from 'ts-pattern';
import { Actor, CoordinatedShutdownId, LogLevel, Phases } from '../../src/index.js';
import {
  Cluster,
  ClusterBootstrapOptions,
  KeepMajority,
  MemberDown,
  MemberRemoved,
  MemberUnreachable,
  MemberUp,
  ShardMapChanged,
  StartShardingOptions,
} from '../../src/cluster/index.js';
import { attachDevTools } from '../devtools.js';

type IncrementCommand = { id: string; kind: 'increment' };
type GetCommand = { id: string; kind: 'get' };

type Command = IncrementCommand | GetCommand;

class CounterEntity extends Actor<Command> {
  private count = 0;

  override preStart(): void {
    this.log.info(`entity ${this.entityId} started on this node, shard ${this.entity.shardId}`);
  }

  override postStop(): void {
    this.log.info(`entity ${this.entityId} stopped (count was ${this.count})`);
  }

  override onReceive(command: Command): void {
    match(command)
      .with({ kind: 'increment' }, () => this.onIncrement())
      .with({ kind: 'get' }, () => this.onGet())
      .exhaustive();
  }

  private onIncrement(): void {
    this.count++;
    this.log.info(`${this.entityId} = ${this.count}`);
  }

  private onGet(): void {
    this.log.info(`${this.entityId} = ${this.count}`);
  }
}

function parseArgs(argv: string[]): { port: number; seeds: string[]; host: string } {
  const out = { port: 9001, seeds: [] as string[], host: '127.0.0.1' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--port') out.port = parseInt(argv[++i]!, 10);
    else if (arg === '--host') out.host = argv[++i]!;
    else if (arg === '--seeds')
      out.seeds = argv[++i]!.split(',')
        .map((s) => s.trim())
        .filter(Boolean);
  }
  return out;
}

async function main(): Promise<void> {
  const { port, seeds, host } = parseArgs(process.argv.slice(2));
  // `Cluster.bootstrap` rolls ActorSystem.create + Cluster.join +
  // SIGTERM/SIGINT-driven shutdown into one call.  The signal wiring stays
  // on: this node's own cleanup joins the shutdown pipeline below rather
  // than competing with it from a hand-rolled handler.
  //
  // Who removes a node that dies without leaving: with no strategy the
  // failure detector removes a silent node itself at `downAfterMs` and the
  // survivors take over its shards — but under a real partition both sides
  // remove each other and run on as two clusters, each with its own copy of
  // every shard.  keep-majority lets the two survivors of three remove it
  // once the view has held still for `stableAfterMs` — about 1.5 s + 3 s
  // after the kill at these settings — and the minority side of a real
  // partition removes itself instead of forking the cluster.  Ctrl+C is a
  // graceful leave and needs none of it.
  const bootstrapOptions = ClusterBootstrapOptions.create('counter-cluster')
    .withLogLevel(LogLevel.Info)
    .withHost(host)
    .withPort(port)
    .withSeeds(seeds)
    .withReceptionist(false)
    .withFailureDetector({ heartbeatIntervalMs: 300, unreachableAfterMs: 1_500, downAfterMs: 3_500 })
    .withDowning(new KeepMajority())
    .withSplitBrainResolver({ stableAfterMs: 3_000 })
    .withGossipIntervalMs(500);
  const { system, cluster } = await Cluster.bootstrap(bootstrapOptions);
  // `Cluster.bootstrap` has already joined, so the cluster panel gets a
  // live one — a system cannot hand out its own.  Without it the panel
  // reports itself unavailable, and topology and shard distribution are
  // the two things worth watching in a sharding demo.
  await attachDevTools(system, { cluster });

  cluster.subscribe((evt) => {
    if (evt instanceof MemberUp) system.log.info(`[+] ${evt.member.address} is UP`);
    if (evt instanceof MemberUnreachable) system.log.warn(`[?] ${evt.member.address} unreachable`);
    if (evt instanceof MemberDown) system.log.warn(`[x] ${evt.member.address} marked DOWN`);
    if (evt instanceof MemberRemoved) system.log.warn(`[-] ${evt.member.address} removed`);
    if (evt instanceof ShardMapChanged) {
      // `shards` maps shard id → *region key*, which is `<node>|<path>` — not
      // something you want in a log line.  `regions` carries the node address
      // for each key, so use it to summarise per node.
      const addressOf = new Map(evt.regions.map((region) => [region.key, region.address]));
      const owners = new Map<string, number>();
      for (const key of evt.shards.values()) {
        const address = addressOf.get(key) ?? key;
        owners.set(address, (owners.get(address) ?? 0) + 1);
      }
      const summary =
        owners.size > 0
          ? Array.from(owners)
              .map(([address, count]) => `${address}=${count}`)
              .join(', ')
          : 'no shards placed yet';
      system.log.info(`[~] shard map v${evt.version}: ${summary}`);
    }
  });

  const region = cluster.sharding.start(
    'counter',
    CounterEntity,
    StartShardingOptions.create<Command>()
      .withExtractEntityId((message) => message.id)
      .withNumShards(16),
  );

  // Self-driven traffic so the demo shows movement without a second client.
  // Each node sends to its OWN local region ref — the region routes
  // messages to whichever node actually owns the shard.
  let tick = 0;
  const entities = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta'];
  const interval = setInterval(() => {
    const id = entities[tick % entities.length]!;
    region.tell({ id, kind: 'increment' });
    tick++;
  }, 400);

  // Stop generating traffic first — before the node leaves the cluster, so
  // the last messages still route to a member the peers agree exists.  That
  // ordering is what the phases are for; a signal handler cannot express it.
  system.extension(CoordinatedShutdownId).addTask(Phases.BeforeServiceUnbind, 'stop-self-traffic', () => {
    clearInterval(interval);
  });

  system.log.info(`node listening on ${host}:${port}, seeds=[${seeds.join(', ')}]`);

  // Blocks until SIGTERM/SIGINT, then runs the pipeline: leave the cluster,
  // terminate the system, resolve.
  await system.runUntilTerminated();
}

void main();
