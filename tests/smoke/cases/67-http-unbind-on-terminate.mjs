/**
 * Smoke case: a bound HTTP server goes down with its system (#1897).
 *
 * Runtime-sensitive because what a forgotten listener does is: it kept a Bun
 * process alive after `terminate()`, and each runtime decides on its own
 * whether an open server socket holds the event loop.  The case binds and
 * terminates without unbinding, then asserts the port no longer answers — a
 * regression would also hang this runner after its last line, which the
 * runner's watchdog reports.
 */
export const name = 'http unbind on terminate';
export const description = 'terminate() closes a server the system bound, without an explicit unbind';

export async function run({ actorTs, loadEntry }) {
  const { ActorSystem, ActorSystemOptions, LogLevel, NoopLogger } = actorTs;
  const { HttpExtensionId, complete, get, path } = await loadEntry('http');

  const systemOptions = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  const system = ActorSystem.create('smoke-unbind-on-terminate', systemOptions);
  let binding;
  try {
    binding = await system
      .extension(HttpExtensionId)
      .newServerAt('127.0.0.1', 0)
      .bind(
        path(
          'alive',
          get(() => complete(200, 'yes')),
        ),
      );
  } catch (e) {
    await system.terminate();
    console.log(`  (skipped: could not bind an HTTP server on this runtime — ${e.message})`);
    return;
  }
  const url = `http://127.0.0.1:${binding.port}/alive`;
  const before = await fetch(url);
  assert(before.status === 200, `the server answered ${before.status} before terminate()`);
  await before.text();

  await system.terminate();

  let answered = false;
  try {
    const after = await fetch(url, { signal: AbortSignal.timeout(1_000) });
    await after.text();
    answered = true;
  } catch {
    /* refused: what terminate() must leave */
  }
  assert(!answered, 'the server still answered after terminate() resolved');
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
