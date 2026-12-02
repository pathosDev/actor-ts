import { afterEach, describe, expect, test } from 'bun:test';
import { Actor } from '../../../src/Actor.js';
import { ActorSystem } from '../../../src/ActorSystem.js';
import { ActorSystemOptions } from '../../../src/ActorSystemOptions.js';
import { NoopLogger } from '../../../src/Logger.js';
import { MetricsExtensionId } from '../../../src/metrics/MetricsExtension.js';
import type { MetricsRegistry } from '../../../src/metrics/Metrics.js';
import { exportPrometheus } from '../../../src/metrics/PrometheusExporter.js';
import { RecordingTracer } from '../../../src/tracing/RecordingTracer.js';
import { TracingExtensionId } from '../../../src/tracing/TracingExtension.js';
import { complete, concat, fallback, get, path, post } from '../../../src/http/Route.js';
import { HttpError, Status, type HttpMethod } from '../../../src/http/Types.js';
import { RouteTestKit } from '../../../src/testkit/index.js';

const systems: ActorSystem[] = [];
afterEach(async () => {
  while (systems.length > 0) await systems.pop()!.terminate();
});

function newSystem(): ActorSystem {
  const systemOptions = ActorSystemOptions.create().withLogger(new NoopLogger());
  const system = ActorSystem.create('http-instrumentation', systemOptions);
  systems.push(system);
  return system;
}

type EchoMessage = { readonly kind: 'echo'; readonly text: string };

class Echo extends Actor<EchoMessage> {
  override onReceive(message: EchoMessage): void {
    this.sender.forEach((sender) => sender.tell(message.text));
  }
}

function requestsTotal(registry: MetricsRegistry, labels: Record<string, string>): number {
  const sample = registry
    .collect()
    .find(
      (candidate) =>
        candidate.name === 'http_server_requests_total'
        && Object.entries(labels).every(([key, value]) => candidate.labels[key] === value),
    );
  return sample?.value ?? 0;
}

const routes = concat(
  path(
    'users',
    path(
      ':id',
      get(() => complete(Status.OK, 'user')),
    ),
  ),
  path(
    'missing',
    get(() => {
      throw new HttpError(Status.NotFound, 'no such thing');
    }),
  ),
  path(
    'broken',
    get(() => {
      throw new Error('boom');
    }),
  ),
  path(
    'orders',
    post(() => complete(Status.Created, 'made')),
  ),
  fallback(() => complete(Status.NotFound, 'nothing here')),
);

describe('HTTP RED metrics (#656)', () => {
  test('counts by method, compiled route pattern and status — not by raw path', async () => {
    const system = newSystem();
    const registry = system.extension(MetricsExtensionId).enable();
    const kit = await RouteTestKit.of(routes, system);

    await kit.get('/users/1');
    await kit.get('/users/2');
    await kit.post('/orders', { body: 'x' });

    expect(requestsTotal(registry, { method: 'GET', route: '/users/:id', status: '200' })).toBe(2);
    expect(requestsTotal(registry, { method: 'POST', route: '/orders', status: '201' })).toBe(1);
    expect(registry.collect().some((sample) => String(sample.labels.route).includes('/users/1'))).toBe(false);
  });

  test('a thrown HttpError counts its status, any other throw 500, the fallback as one route', async () => {
    const system = newSystem();
    const registry = system.extension(MetricsExtensionId).enable();
    const kit = await RouteTestKit.of(routes, system);

    expect((await kit.get('/missing')).status).toBe(Status.NotFound);
    expect((await kit.get('/broken')).status).toBe(Status.InternalServerError);
    await kit.get('/a/b/c');
    await kit.delete('/x/y');

    expect(requestsTotal(registry, { route: '/missing', status: '404' })).toBe(1);
    expect(requestsTotal(registry, { route: '/broken', status: '500' })).toBe(1);
    expect(requestsTotal(registry, { route: '(fallback)', status: '404', method: 'GET' })).toBe(1);
    expect(requestsTotal(registry, { route: '(fallback)', status: '404', method: 'DELETE' })).toBe(1);
  });

  test('a method outside the standard set is recorded as _OTHER, never as sent', async () => {
    const system = newSystem();
    const registry = system.extension(MetricsExtensionId).enable();
    const kit = await RouteTestKit.of(routes, system);

    const response = await kit.request('PROPFIND' as HttpMethod, '/somewhere');
    expect(response.status).toBe(Status.NotFound);
    expect(requestsTotal(registry, { route: '(fallback)', method: '_OTHER' })).toBe(1);
    expect(registry.collect().some((sample) => sample.labels.method === 'PROPFIND')).toBe(false);
  });

  test('an off-origin redirect counts as the 500 the client gets', async () => {
    const system = newSystem();
    const registry = system.extension(MetricsExtensionId).enable();
    const redirecting = concat(
      path(
        'returned',
        get(() => complete(Status.Found, null, { location: 'https://elsewhere.example/' })),
      ),
      path(
        'thrown',
        get(() => {
          throw new HttpError(Status.Found, 'moved', undefined, { location: 'https://elsewhere.example/' });
        }),
      ),
    );
    const kit = await RouteTestKit.of(redirecting, system);

    expect((await kit.get('/returned', { headers: { host: 'app.example' } })).status).toBe(Status.InternalServerError);
    expect((await kit.get('/thrown', { headers: { host: 'app.example' } })).status).toBe(Status.InternalServerError);
    expect(requestsTotal(registry, { route: '/returned', status: '500' })).toBe(1);
    expect(requestsTotal(registry, { route: '/thrown', status: '500' })).toBe(1);
  });

  test('both families appear on the Prometheus endpoint', async () => {
    const system = newSystem();
    const registry = system.extension(MetricsExtensionId).enable();
    const kit = await RouteTestKit.of(routes, system);
    await kit.get('/users/9');

    const text = exportPrometheus(registry);
    expect(text).toContain('http_server_requests_total{method="GET",route="/users/:id",status="200"} 1');
    expect(text).toContain('http_server_request_duration_seconds_count{method="GET",route="/users/:id"} 1');
    expect(text).toContain('# TYPE http_server_request_duration_seconds histogram');
  });

  test('nothing is recorded while metrics are off', async () => {
    const system = newSystem();
    const kit = await RouteTestKit.of(routes, system);
    await kit.get('/users/1');
    const registry = system.extension(MetricsExtensionId).enable();
    expect(requestsTotal(registry, {})).toBe(0);
  });
});

describe('W3C traceparent continuation (#656)', () => {
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const callerSpanId = '00f067aa0ba902b7';

  async function tracedKit(): Promise<{ kit: RouteTestKit; tracer: RecordingTracer }> {
    const system = newSystem();
    const tracer = new RecordingTracer();
    system.extension(TracingExtensionId).enable(tracer);
    const echo = system.spawn(Echo, 'echo');
    const traced = path(
      'echo',
      get(async () => complete(Status.OK, await echo.ask<string>({ kind: 'echo', text: 'hi' }, 1_000))),
    );
    return { kit: await RouteTestKit.of(traced, system), tracer };
  }

  test('the server span continues the inbound trace, and the actor span is its child', async () => {
    const { kit, tracer } = await tracedKit();

    const response = await kit.get('/echo', { headers: { traceparent: `00-${traceId}-${callerSpanId}-01` } });
    expect(response.text()).toBe('hi');

    const spans = tracer.recorded();
    const server = spans.find((span) => span.kind === 'server')!;
    expect(server.name).toBe('GET /echo');
    expect(server.context.traceId).toBe(traceId);
    expect(server.parent?.spanId).toBe(callerSpanId);
    expect(server.attributes['http.route']).toBe('/echo');
    expect(server.attributes['http.response.status_code']).toBe(200);

    const actorSpans = spans.filter(
      (span) => span.attributes['actor.path'] !== undefined && String(span.attributes['actor.path']).endsWith('/echo'),
    );
    expect(actorSpans.length).toBeGreaterThan(0);
    for (const span of actorSpans) {
      expect(span.context.traceId).toBe(traceId);
      expect(span.parent?.spanId).toBe(server.context.spanId);
    }
  });

  test('without a traceparent the server span is a new root', async () => {
    const { kit, tracer } = await tracedKit();
    await kit.get('/echo');
    const server = tracer.recorded().find((span) => span.kind === 'server')!;
    expect(server.parent).toBeNull();
  });

  test('a malformed traceparent is ignored, never refused', async () => {
    const { kit, tracer } = await tracedKit();
    const response = await kit.get('/echo', { headers: { traceparent: 'not-a-trace' } });
    expect(response.status).toBe(Status.OK);
    expect(tracer.recorded().find((span) => span.kind === 'server')!.parent).toBeNull();
  });
});
