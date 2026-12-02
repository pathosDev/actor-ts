/**
 * REST service backed by ClusterSharding.  Each /users/:id call reads or
 * writes the corresponding sharded entity actor through the region ref.
 *
 *   bun run examples/http/rest-service.ts
 *   curl http://localhost:8080/users/alice
 *   curl -X POST http://localhost:8080/users \
 *        -H 'content-type: application/json' \
 *        -d '{"id":"alice","name":"Alice","email":"alice@example.com"}'
 */
import { match } from 'ts-pattern';
import { z } from 'zod';
import { Actor, ActorSystem } from '../../src/index.js';
import { Cluster, ClusterOptions, StartShardingOptions } from '../../src/cluster/index.js';
import {
  HttpError,
  Status,
  complete,
  completeJson,
  concat,
  del,
  entity,
  get,
  path,
  pathParam,
  post,
  put,
} from '../../src/http/index.js';
import { attachDevTools } from '../devtools.js';

// The body is validated, not cast: `entity(request, schema)` takes any
// Standard Schema value (zod here; valibot or arktype work the same way) and
// answers 400 with the rejected fields when the body does not fit.
const UserFieldsSchema = z.object({ name: z.string().min(1), email: z.email() });
const UserSchema = UserFieldsSchema.extend({ id: z.string().min(1) });

type User = z.infer<typeof UserSchema>;

type SetCommand = { kind: 'set'; user: User };
type GetCommand = { kind: 'get'; id: string };
type DeleteCommand = { kind: 'delete'; id: string };
type UserCommand = SetCommand | GetCommand | DeleteCommand;

type UserReply = User | null | { deleted: true };

class UserEntity extends Actor<UserCommand> {
  private user: User | null = null;
  override onReceive(command: UserCommand): void {
    match(command)
      .with({ kind: 'set' }, (c) => this.onSet(c))
      .with({ kind: 'get' }, () => this.onGet())
      .with({ kind: 'delete' }, () => this.onDelete())
      .exhaustive();
  }

  private reply(message: UserReply): void {
    this.sender.forEach((s) => s.tell(message));
  }

  private onSet(c: SetCommand): void {
    this.user = c.user;
    this.reply(this.user);
  }

  private onGet(): void {
    this.reply(this.user);
  }

  private onDelete(): void {
    this.user = null;
    this.reply({ deleted: true });
  }
}

async function main(): Promise<void> {
  const system = ActorSystem.create('rest-service');
  const devtools = await attachDevTools(system);
  const clusterOptions = ClusterOptions.create().withHost('127.0.0.1').withPort(2552);
  const cluster = await Cluster.join(system, clusterOptions);
  const shardingOptions = StartShardingOptions.create<UserCommand>()
    .withExtractEntityId((message) => ('id' in message ? message.id : message.user.id))
    .withNumShards(16);
  const region = cluster.sharding.start('user', UserEntity, shardingOptions);

  const askUser = (command: UserCommand): Promise<UserReply> => region.ask<UserReply>(command, 500);

  const routes = path(
    'users',
    concat(
      path(
        ':id',
        concat(
          get(async (request) => {
            const id = pathParam(request, 'id');
            const user = await askUser({ kind: 'get', id });
            if (!user) throw new HttpError(Status.NotFound, `user ${id} not found`);
            return completeJson(Status.OK, user);
          }),
          del(async (request) => {
            await askUser({ kind: 'delete', id: pathParam(request, 'id') });
            return complete(Status.NoContent);
          }),
          put(async (request) => {
            const fields = await entity(request, UserFieldsSchema);
            const saved = await askUser({
              kind: 'set',
              user: { id: pathParam(request, 'id'), ...fields },
            });
            return completeJson(Status.OK, saved as User);
          }),
        ),
      ),
      post(async (request) => {
        const user = await entity(request, UserSchema);
        const saved = await askUser({ kind: 'set', user });
        return completeJson(Status.Created, saved as User);
      }),
    ),
  );

  const binding = await system.http(8080, { host: '127.0.0.1' }).bind(routes);
  system.log.info(`REST service listening on http://${binding.host}:${binding.port}`);

  // Unbind, leave the cluster, terminate — in that order, and none of it
  // written here: `bind()` and `Cluster.join()` each registered their own
  // phase task.  Doing it by hand is how the order drifts.
  await system.runUntilTerminated();
}

void main();
