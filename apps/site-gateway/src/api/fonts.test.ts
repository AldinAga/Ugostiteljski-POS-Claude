/** @author Ald1n <https://ald1n.com> */
import Fastify, { type FastifyInstance } from 'fastify';
import helmet from '@fastify/helmet';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { DeviceAuthService, registerDeviceAuth } from '../core/device-auth.js';
import { gatewayHelmetOptions } from './app-hosting.js';
import { registerAdminPage } from './admin-page.js';

/**
 * The gateway serves Geist itself for its three pages. The real default-deny auth hook and the
 * real global helmet are registered, so "no credential" and the CSP are the production wiring.
 */
const FONT_URLS = [
  '/fonts/geist-latin-wght-normal.woff2',
  '/fonts/geist-latin-ext-wght-normal.woff2',
];

describe('gateway fonts', () => {
  let app: FastifyInstance;
  let db: Database.Database;
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

  beforeEach(async () => {
    db = new Database(':memory:');
    runMigrations(db);
    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    await app.register(helmet, gatewayHelmetOptions());
    registerAdminPage(app);
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
  });

  it.each(FONT_URLS)(
    '%s serves a cacheable WOFF2 without credentials on GET and HEAD',
    async (url) => {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode).toBe(200);
      expect(res.headers['content-type']).toBe('font/woff2');
      expect(res.headers['cache-control']).toBe('public, max-age=604800');
      expect(res.rawPayload.length).toBeGreaterThan(1000);
      // woff2 magic number.
      expect(res.rawPayload.subarray(0, 4).toString('latin1')).toBe('wOF2');

      const head = await app.inject({ method: 'HEAD', url });
      expect(head.statusCode).toBe(200);
      expect(head.headers['content-type']).toBe('font/woff2');
      expect(head.headers['cache-control']).toBe('public, max-age=604800');
      expect(head.rawPayload.length).toBe(0);
    }
  );

  it('denies neighbouring paths without credentials', async () => {
    for (const url of [
      '/fonts/other.woff2',
      '/fonts/',
      '/fonts/OFL-Geist.txt',
      '/fonts/geist-latin-wght-normal.woff2/x',
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(401);
      expect(res.headers['content-type'] ?? '', url).not.toContain('font/woff2');
    }
  });

  it('denies a traversal path outside the two fixed font routes', async () => {
    const res = await app.inject({ method: 'GET', url: '/fonts/../OFL-Geist.txt' });
    expect(res.statusCode).toBe(401);
  });

  it('does not exempt POST to a font URL', async () => {
    const res = await app.inject({ method: 'POST', url: FONT_URLS[0]!, payload: {} });
    expect(res.statusCode).toBe(401);
  });

  it('the CSP lets the pages load same-origin fonts', async () => {
    const res = await app.inject({ method: 'GET', url: '/' });
    const csp = String(res.headers['content-security-policy']);
    expect(csp).toMatch(/font-src [^;]*'self'/);
  });

  it('setup, chooser and /admin all declare Geist with swap and the system fallback', async () => {
    const linked = Fastify();
    registerAdminPage(linked, { isLinked: () => true });
    const chooser = await linked.inject({ method: 'GET', url: '/' });
    await linked.close();
    const pages = {
      setup: await app.inject({ method: 'GET', url: '/' }),
      chooser,
      admin: await app.inject({ method: 'GET', url: '/admin' }),
    };
    for (const [name, res] of Object.entries(pages)) {
      expect(res.statusCode, name).toBe(200);
      for (const url of FONT_URLS) expect(res.body, name).toContain(`url('${url}')`);
      expect(res.body, name).toContain('font-display: swap');
      expect(res.body, name).toContain("'Geist', 'Segoe UI Variable Text'");
    }
  });
});

describe('gateway fonts when a file is missing from the image', () => {
  afterEach(() => {
    vi.doUnmock('node:fs');
    vi.resetModules();
  });

  it('logs and skips the route instead of stopping the gateway', async () => {
    vi.resetModules();
    vi.doMock('node:fs', async (importOriginal) => ({
      ...(await importOriginal<typeof import('node:fs')>()),
      readFileSync: () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    }));
    const { registerFontRoutes } = await import('./fonts.js');
    const warn = vi.fn();
    const get = vi.fn();
    expect(() =>
      registerFontRoutes({ log: { warn }, get } as unknown as FastifyInstance)
    ).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(FONT_URLS.length);
    expect(get).not.toHaveBeenCalled();
  });
});
