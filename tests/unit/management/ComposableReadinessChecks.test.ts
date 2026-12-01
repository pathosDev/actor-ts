/**
 * The composable readiness checks (#1541): each factory reports under a name
 * of its own, so `/ready` says which check is failing, and the aggregates
 * keep the failing parts' names in their detail.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { Actor } from '../../../src/Actor.js';
import type { ActorRef } from '../../../src/ActorRef.js';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { Cluster } from '../../../src/cluster/Cluster.js';
import { ClusterOptions } from '../../../src/cluster/ClusterOptions.js';
import { NodeAddress } from '../../../src/cluster/NodeAddress.js';
import { StartSingletonOptions } from '../../../src/cluster/singleton/index.js';
import { InMemoryTransport } from '../../../src/cluster/Transport.js';
import { HttpExtensionId } from '../../../src/http/HttpExtension.js';
import { LogLevel, NoopLogger } from '../../../src/Logger.js';
import {
  actorAlive,
  allOf,
  anyOf,
  askResponds,
  healthChecksOf,
  managementRoutes,
  singletonResponds,
  type HealthCheckFunction,
} from '../../../src/management/index.js';
import { gracefulStop } from '../../../src/pattern/GracefulStop.js';
import { awaitCondition } from '../../util/AwaitCondition.js';

type Ping = { readonly kind: 'ping'; readonly replyTo: ActorRef<string> };
type Silent = { readonly kind: 'silent' };
type ProbeMessage = Ping | Silent;

/** Answers `ping` with `pong`; never answers `silent`. */
class Responder extends Actor<ProbeMessage> {
  override onReceive(message: ProbeMessage): void {
    if (message.kind === 'ping') message.replyTo.tell('pong');
  }
}

const systems: ActorSystem[] = [];
afterEach(async () => {
  for (const system of systems.splice(0)) await system.terminate();
});

function newSystem(name: string): ActorSystem {
  const options = ActorSystemOptions.create().withLogger(new NoopLogger()).withLogLevel(LogLevel.Off);
  const system = ActorSystem.create(name, options);
  systems.push(system);
  return system;
}

const passing: HealthCheckFunction = () => ({ name: 'passing', status: true });
const failing: HealthCheckFunction = () => ({ name: 'failing', status: false, detail: 'it is down' });

describe('actorAlive (#1541)', () => {
  test('passes while the actor lives and fails, under its own name, once it stopped', async () => {
    const system = newSystem('ready-actor-alive');
    const ref = system.spawn(Responder, 'ingest');
    const check = actorAlive(system, '/user/ingest', { timeoutMs: 300 });

    expect(await check()).toEqual({ name: 'actor:/user/ingest', status: true });
    expect(await gracefulStop(ref, 2_000)).toBe(true);
    // The watcher hears of the death before the parent lets go of the child,
    // so the path resolves for a moment longer.
    await awaitCondition(async () => !(await check()).status, {
      timeoutMs: 4_000,
      label: 'the stopped actor no longer resolves',
    });
    const after = await check();
    expect(after.name).toBe('actor:/user/ingest');
    expect(after.status).toBe(false);
    expect(after.detail).toContain('/user/ingest');
  });
});

describe('askResponds (#1541)', () => {
  test('passes on an answer', async () => {
    const ref = newSystem('ready-ask-answers').spawn(Responder, 'repository');
    const check = askResponds<ProbeMessage, string>(ref, { kind: 'ping' }, { name: 'repository' });
    expect(await check()).toEqual({ name: 'repository', status: true });
  });

  test('fails under its name when no answer comes in time', async () => {
    const ref = newSystem('ready-ask-timeout').spawn(Responder, 'repository');
    const result = await askResponds<ProbeMessage>(ref, { kind: 'silent' }, { timeoutMs: 100 })();
    expect(result.name).toBe(`ask:${ref.path.toString()}`);
    expect(result.status).toBe(false);
    expect(result.detail).toContain('did not answer');
  });

  test('fails when accept refuses the answer, naming the answer', async () => {
    const ref = newSystem('ready-ask-accept').spawn(Responder, 'repository');
    const check = askResponds<ProbeMessage, string>(ref, { kind: 'ping' }, { accept: (reply) => reply === 'ready' });
    const result = await check();
    expect(result.status).toBe(false);
    expect(result.detail).toContain('"pong"');
  });
});

describe('allOf and anyOf (#1541)', () => {
  test('allOf fails when one part fails, and names that part', async () => {
    expect(await allOf('storage', passing, passing)()).toEqual({ name: 'storage', status: true });
    const result = await allOf('storage', passing, failing)();
    expect(result).toEqual({ name: 'storage', status: false, detail: 'failing: it is down' });
  });

  test('anyOf passes when one part passes, and fails with every detail when none does', async () => {
    expect(await anyOf('replica', failing, passing)()).toEqual({ name: 'replica', status: true });
    const result = await anyOf('replica', failing, failing)();
    expect(result).toEqual({ name: 'replica', status: false, detail: 'failing: it is down; failing: it is down' });
    expect((await anyOf('replica')()).status).toBe(false);
  });

  test('a part that throws counts as failing instead of breaking the aggregate', async () => {
    const throwing: HealthCheckFunction = () => { throw new Error('boom'); };
    const result = await allOf('storage', passing, throwing)();
    expect(result.status).toBe(false);
    expect(result.detail).toContain('boom');
  });
});

describe('singletonResponds (#1541)', () => {
  test('passes once the singleton answers through its proxy', async () => {
    const system = newSystem('ready-singleton');
    const port = 57_310;
    const clusterOptions = ClusterOptions.create()
      .withHost('h')
      .withPort(port)
      .withGossipIntervalMs(40)
      .withTransport(new InMemoryTransport(new NodeAddress('ready-singleton', 'h', port)));
    const cluster = await Cluster.join(system, clusterOptions);
    try {
      const singletonOptions = StartSingletonOptions.create<ProbeMessage>()
        .withTypeName('pricing')
        .withActor(Responder);
      cluster.singleton.start(singletonOptions);
      const check = singletonResponds<ProbeMessage, string>(cluster, 'pricing', { kind: 'ping' }, { timeoutMs: 500 });
      await awaitCondition(async () => (await check()).status, {
        timeoutMs: 8_000,
        label: 'the pricing singleton answered through its proxy',
      });
      expect((await check()).name).toBe('singleton:pricing');
    } finally {
      await cluster.leave();
    }
  }, 15_000);
});

describe('/ready carries the named results (#1541)', () => {
  test('a failing composed check turns /ready 503 and is listed under its name', async () => {
    const system = newSystem('ready-endpoint');
    system.spawn(Responder, 'ingest');
    healthChecksOf(system).addReadiness(actorAlive(system, '/user/ingest', { timeoutMs: 300 }));
    healthChecksOf(system).addReadiness(allOf('storage', passing, failing));

    const binding = await system.extension(HttpExtensionId).newServerAt('127.0.0.1', 0)
      .bind(managementRoutes(system, null));
    try {
      const response = await fetch(`http://127.0.0.1:${binding.port}/ready`);
      const body = await response.json() as { checks: Array<{ name: string; status: boolean; detail?: string }> };
      expect(response.status).toBe(503);
      expect(body.checks).toContainEqual({ name: 'actor:/user/ingest', status: true });
      expect(body.checks).toContainEqual({ name: 'storage', status: false, detail: 'failing: it is down' });
    } finally {
      await binding.unbind();
    }
  });
});
