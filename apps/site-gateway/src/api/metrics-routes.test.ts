import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { MetricsService } from '../components/metrics.service.js';
import { registerMetricsRoutes } from './metrics-routes.js';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

describe('GET /metrics', () => {
  let db: Database.Database;
  let app: FastifyInstance;

  beforeEach(() => {
    db = makeDb();
    app = Fastify();
    const metrics = new MetricsService(db);
    registerMetricsRoutes(app, metrics);
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it('returns 200 with Prometheus text-exposition content type and body', async () => {
    const response = await app.inject({ method: 'GET', url: '/metrics' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('text/plain');
    expect(response.body).toContain('outbox_pending_count');
    expect(response.body).toContain('print_jobs_by_status');
    expect(response.body).toContain('fiscal_documents_by_status');
  });

  it('is valid Prometheus exposition format (HELP/TYPE lines precede each metric family)', async () => {
    const response = await app.inject({ method: 'GET', url: '/metrics' });
    const lines = response.body.split('\n');

    const helpIdx = lines.findIndex(
      (l) =>
        l === '# HELP outbox_pending_count outbox_pending_count' ||
        l.startsWith('# HELP outbox_pending_count')
    );
    const typeIdx = lines.findIndex((l) => l.startsWith('# TYPE outbox_pending_count'));
    const valueIdx = lines.findIndex((l) => l.startsWith('outbox_pending_count '));

    expect(helpIdx).toBeGreaterThanOrEqual(0);
    expect(typeIdx).toBeGreaterThan(helpIdx);
    expect(valueIdx).toBeGreaterThan(typeIdx);
  });
});
