import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { runMigrations } from '../database/migrate.js';
import { createGateway } from '../core/gateway.js';
import { DeviceAuthService, registerDeviceAuth } from '../core/device-auth.js';
import { registerMetricsRoutes } from '../api/metrics-routes.js';
import { MetricsService } from './metrics.service.js';
import { UNMATCHED_ROUTE_LABEL } from './http-metrics.js';
import type { Config } from '../config/index.js';

/**
 * Contract tests for the HTTP request instrumentation added to close the alerts.yml blind spot.
 *
 * These assert against the EXACT wire text of `/metrics`, not against the MetricsService API,
 * because the thing that can silently break is the exposition: a renamed metric, a `status`
 * label where `alerts.yml` says `status_code`, or a shifted bucket edge all keep the code
 * compiling and the tests-of-the-API green while dropping site-gateway back out of
 * `HighRequestLatency` / `HighErrorRate` with no error anywhere.
 */

function makeLogger() {
  return { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

/** Every `http_request_duration_seconds*` sample line from the exposition text. */
function httpSampleLines(body: string): string[] {
  return body
    .split('\n')
    .filter((l) => l.startsWith('http_request_duration_seconds') && !l.startsWith('#'));
}

/** Parses `name{a="1",b="2"} 3` into its label map. */
function parseLabels(line: string): Record<string, string> {
  const inner = line.slice(line.indexOf('{') + 1, line.lastIndexOf('}'));
  const labels: Record<string, string> = {};
  for (const [, key, value] of inner.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="([^"]*)"/g)) {
    labels[key] = value;
  }
  return labels;
}

describe('http_request_duration_seconds (site-gateway)', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let metrics: MetricsService;

  beforeEach(async () => {
    db = makeDb();
    metrics = new MetricsService(db);
    app = createGateway({} as Config, makeLogger(), metrics);

    // Parameterised route: the cardinality trap this instrumentation has to survive.
    app.get('/orders/:id/payments', async () => ({ ok: true }));
    app.get('/boom', async () => {
      throw new Error('kaboom');
    });
    registerMetricsRoutes(app, metrics);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  async function scrape(): Promise<string> {
    const response = await app.inject({ method: 'GET', url: '/metrics' });
    expect(response.statusCode).toBe(200);
    return response.body;
  }

  it('emits the metric under the exact name and label set alerts.yml queries', async () => {
    await app.inject({ method: 'GET', url: '/orders/abc/payments' });
    const body = await scrape();

    // Name + type, exactly as cloud-api's metrics.service.ts declares it.
    expect(body).toContain('# TYPE http_request_duration_seconds histogram');
    // `HighErrorRate` reads the histogram's auto-generated _count series.
    expect(body).toContain('http_request_duration_seconds_count{');
    // `HighRequestLatency` reads _bucket.
    expect(body).toContain('http_request_duration_seconds_bucket{');

    const countLine = httpSampleLines(body).find((l) =>
      l.startsWith('http_request_duration_seconds_count{')
    )!;
    expect(countLine).toBeDefined();
    // Exactly these three labels -- no more (no tenant/device), no fewer, no renames.
    expect(Object.keys(parseLabels(countLine)).sort()).toEqual(['method', 'route', 'status_code']);
  });

  it('spells the status label `status_code`, the name alerts.yml matches on', async () => {
    await app.inject({ method: 'GET', url: '/orders/abc/payments' });
    const body = await scrape();

    expect(body).toContain('status_code="200"');
    // `status="..."` would make HighErrorRate's `{status_code=~"5.."}` selector match nothing.
    expect(body).not.toMatch(/http_request_duration_seconds\w*\{[^}]*[^_]status="/);
  });

  it('uses the same bucket boundaries as cloud-api', async () => {
    await app.inject({ method: 'GET', url: '/orders/abc/payments' });
    const body = await scrape();

    const les = [
      ...new Set(
        httpSampleLines(body)
          .filter((l) => l.startsWith('http_request_duration_seconds_bucket{'))
          .map((l) => parseLabels(l).le)
      ),
    ];
    expect(les).toEqual([
      '0.005',
      '0.01',
      '0.025',
      '0.05',
      '0.1',
      '0.25',
      '0.5',
      '1',
      '2.5',
      '5',
      '10',
      '+Inf',
    ]);
  });

  it('labels by matched route pattern, so ids do not mint a series each', async () => {
    const ids = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    for (const id of ids) {
      await app.inject({ method: 'GET', url: `/orders/${id}/payments` });
    }
    const body = await scrape();

    const countLines = httpSampleLines(body).filter((l) =>
      l.startsWith('http_request_duration_seconds_count{')
    );
    const orderSeries = countLines.filter((l) => parseLabels(l).route.startsWith('/orders'));

    // Five distinct UUIDs, ONE time series.
    expect(orderSeries).toHaveLength(1);
    expect(parseLabels(orderSeries[0]!).route).toBe('/orders/:id/payments');
    expect(orderSeries[0]!.endsWith(' 5')).toBe(true);

    // And no raw id leaks into the exposition anywhere.
    for (const id of ids) {
      expect(body).not.toContain(id);
    }
  });

  it('buckets unrouted requests under a constant instead of the raw URL', async () => {
    await app.inject({ method: 'GET', url: `/no/such/route/${randomUUID()}` });
    const body = await scrape();

    const routes = httpSampleLines(body)
      .filter((l) => l.startsWith('http_request_duration_seconds_count{'))
      .map((l) => parseLabels(l).route);
    expect(routes).toContain(UNMATCHED_ROUTE_LABEL);
    expect(body).not.toContain('/no/such/route');
  });

  it('records 5xx responses so HighErrorRate has a numerator', async () => {
    await app.inject({ method: 'GET', url: '/boom' });
    const body = await scrape();

    const line = httpSampleLines(body).find(
      (l) =>
        l.startsWith('http_request_duration_seconds_count{') && parseLabels(l).route === '/boom'
    )!;
    expect(parseLabels(line).status_code).toBe('500');
  });

  it('exposes no tenant-, device- or location-identifying label on the unauthenticated endpoint', async () => {
    await app.inject({ method: 'GET', url: '/orders/abc/payments' });
    const body = await scrape();

    const labelNames = new Set(httpSampleLines(body).flatMap((l) => Object.keys(parseLabels(l))));
    for (const forbidden of [
      'tenant',
      'tenant_id',
      'device',
      'device_id',
      'location',
      'location_id',
      'site',
      'site_id',
    ]) {
      expect(labelNames.has(forbidden)).toBe(false);
    }
  });
});

describe('http metrics alongside the default-deny device-auth hook', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let metrics: MetricsService;

  beforeEach(async () => {
    db = makeDb();
    metrics = new MetricsService(db);
    const logger = makeLogger();

    // Same registration order as main.ts: createGateway (which installs the metrics hook first),
    // then registerDeviceAuth, then routes.
    app = createGateway({} as Config, logger, metrics);
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
    app.get('/orders/:id/payments', async () => ({ ok: true }));
    registerMetricsRoutes(app, metrics);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('leaves GET /metrics reachable with no credentials at all', async () => {
    const response = await app.inject({ method: 'GET', url: '/metrics' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/plain');
    // The pre-existing gauges are still there -- instrumentation is additive.
    expect(response.body).toContain('outbox_pending_count');
  });

  it('still observes requests the auth hook rejects with 401', async () => {
    // No X-Device-ID / X-Device-Credential -> default-deny 401 from the root onRequest hook.
    const rejected = await app.inject({ method: 'GET', url: `/orders/${randomUUID()}/payments` });
    expect(rejected.statusCode).toBe(401);

    const body = (await app.inject({ method: 'GET', url: '/metrics' })).body;
    const line = httpSampleLines(body).find(
      (l) =>
        l.startsWith('http_request_duration_seconds_count{') &&
        parseLabels(l).route === '/orders/:id/payments'
    )!;

    expect(line).toBeDefined();
    // A 401 is still a request. It does not trip HighErrorRate (which matches 5xx only), it just
    // makes the denominator honest and makes a site-wide auth failure visible.
    expect(parseLabels(line).status_code).toBe('401');
  });
});
