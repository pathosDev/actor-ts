/**
 * HTTP example: swap the default native backend for an Express one.  The
 * routing DSL is identical — only the backend instance passed to
 * `.useBackend(...)` changes.  Handy when you want to reuse an existing
 * Express middleware stack (auth, CORS, Swagger, …).
 *
 *   bun add express   # optional peer dependency
 *   bun run examples/http/express-backend.ts
 *
 * Then in another terminal:
 *   curl http://127.0.0.1:8080/hello
 *   curl -X POST -H 'content-type: application/json' \
 *        -d '{"name":"bob"}' http://127.0.0.1:8080/users
 *   curl http://127.0.0.1:8080/users/bob
 */
import { ActorSystem } from '../../src/index.js';
import {
  ExpressBackend,
  ExpressBackendOptions,
  Status,
  complete,
  completeJson,
  concat,
  entity,
  get,
  path,
  post,
} from '../../src/http/index.js';
import { attachDevTools } from '../devtools.js';

type User = { readonly id: string; readonly name: string };

async function main(): Promise<void> {
  const system = ActorSystem.create('express-demo');
  const devtools = await attachDevTools(system);

  const users = new Map<string, User>();

  const routes = concat(
    path(
      'hello',
      get(() => complete(Status.OK, 'hello from express')),
    ),
    path(
      'users',
      concat(
        get(() => completeJson(Status.OK, [...users.values()])),
        post(async (request) => {
          const body = entity<{ name: string }>(request);
          const id = body.name.toLowerCase();
          users.set(id, { id, name: body.name });
          return completeJson(Status.Created, users.get(id));
        }),
        path(
          ':id',
          get((request) => {
            const user = users.get(request.params.id);
            return user ? completeJson(Status.OK, user) : complete(Status.NotFound, 'unknown user');
          }),
        ),
      ),
    ),
  );

  const backendOptions = ExpressBackendOptions.create().withMaxBodyBytes(4 * 1024 * 1024);
  const backend = new ExpressBackend(backendOptions);
  // Optional: reach through to the raw Express app to attach native middleware.
  //   const app = backend.getApp();
  //   app.use(cors());

  const binding = await system.http(8080, { host: '127.0.0.1', backend }).bind(routes);

  console.log(`Express server listening on http://${binding.host}:${binding.port}`);

  // `bind()` registered the unbind in the `service-unbind` phase, so there is
  // no teardown left to write: this waits for SIGTERM/SIGINT, runs the
  // pipeline, and returns once the system is down.
  await system.runUntilTerminated();
}

void main();
