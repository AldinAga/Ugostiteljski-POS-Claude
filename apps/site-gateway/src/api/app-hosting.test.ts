import Fastify, { type FastifyInstance } from 'fastify';
import helmet from '@fastify/helmet';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { DeviceAuthService, registerDeviceAuth } from '../core/device-auth.js';
import { gatewayHelmetOptions, registerAppHosting } from './app-hosting.js';

/**
 * The gateway serves the till at /kasa/ and the kitchen screen at /kuhinja/. The real default-deny
 * auth hook and the real global helmet are registered, so a test of the headers or of the
 * credential-free asset path exercises the wiring main.ts has, not a friendlier one.
 */

describe('app hosting', () => {
  let dir: string;
  let app: FastifyInstance;
  let db: Database.Database;
  const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-apps-'));
    for (const [name, marker] of [
      ['pos', 'POS-INDEX-MARKER'],
      ['kds', 'KDS-INDEX-MARKER'],
    ] as const) {
      fs.mkdirSync(path.join(dir, name, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(dir, name, 'index.html'), `<html>${marker}</html>`);
      fs.writeFileSync(path.join(dir, name, 'assets', 'app.js'), `console.log('${name}')`);
    }
    db = new Database(':memory:');
    runMigrations(db);
    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    await app.register(helmet, gatewayHelmetOptions());
    await registerAppHosting(app, {
      posDist: path.join(dir, 'pos'),
      kdsDist: path.join(dir, 'kds'),
      logger,
    });
    // 'GET /' is on the auth allowlist, so it reaches a handler without a credential.
    app.get('/', async () => ({}));
    app.get('/api/secret', async () => ({ leaked: true }));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('serves /kasa/ index for deep links', async () => {
    for (const url of ['/kasa/', '/kasa/orders', '/kasa/orders/12/pay']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(200);
      expect(res.body).toContain('POS-INDEX-MARKER');
    }
  });

  it('serves /kuhinja/ from the kitchen build, not the till one', async () => {
    const res = await app.inject({ method: 'GET', url: '/kuhinja/board' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('KDS-INDEX-MARKER');
  });

  it('redirects the bare prefix to its trailing-slash form', async () => {
    const res = await app.inject({ method: 'GET', url: '/kasa' });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/kasa/');
  });

  it('static assets need no credential', async () => {
    const res = await app.inject({ method: 'GET', url: '/kasa/assets/app.js' });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("'pos'");
  });

  // @fastify/static 11 defaults dotfiles to 'ignore'. The files a Vite build really ships have no
  // dot in their first character, so none of them may start to 404.
  it('serves every kind of file a build ships, nested and top-level', async () => {
    fs.mkdirSync(path.join(dir, 'pos', 'icons'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pos', 'sw.js'), 'SW-MARKER');
    fs.writeFileSync(path.join(dir, 'pos', 'manifest.webmanifest'), '{"name":"x"}');
    fs.writeFileSync(path.join(dir, 'pos', 'icons', 'icon-192.png'), 'PNG-MARKER');
    for (const url of [
      '/kasa/index.html',
      '/kasa/sw.js',
      '/kasa/manifest.webmanifest',
      '/kasa/assets/app.js',
      '/kasa/icons/icon-192.png',
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(200);
    }
  });

  it('does not serve a dotfile or a dot-directory left in the dist folder', async () => {
    fs.writeFileSync(path.join(dir, 'pos', '.env'), 'DOTFILE-SECRET');
    fs.mkdirSync(path.join(dir, 'pos', '.well-known'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'pos', '.well-known', 'assetlinks.json'), 'DOTFILE-SECRET');
    for (const url of ['/kasa/.env', '/kasa/.well-known/assetlinks.json']) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.statusCode, url).toBe(404);
      expect(res.body, url).not.toContain('DOTFILE-SECRET');
    }
  });

  it('answers 404, not the index, for a missing asset', async () => {
    const res = await app.inject({ method: 'GET', url: '/kasa/assets/missing.js' });
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain('POS-INDEX-MARKER');
  });

  it('only exempts GET: a POST under the prefix still needs a credential', async () => {
    const res = await app.inject({ method: 'POST', url: '/kasa/orders', payload: {} });
    expect(res.statusCode).toBe(401);
  });

  it('does not let a dot-segment under the prefix reach a protected route', async () => {
    for (const url of [
      '/kasa/%2e%2e/api/secret',
      '/kasa/../api/secret',
      '/kuhinja/..%2fapi/secret',
    ]) {
      const res = await app.inject({ method: 'GET', url });
      expect(res.body, url).not.toContain('leaked');
    }
  });

  it('does not let a traversal escape the dist directory', async () => {
    fs.writeFileSync(path.join(dir, 'secret.txt'), 'TOP-SECRET');
    const res = await app.inject({ method: 'GET', url: '/kasa/%2e%2e/secret.txt' });
    expect(res.body).not.toContain('TOP-SECRET');
  });

  it('/kasa/ carries a CSP without upgrade-insecure-requests', async () => {
    for (const url of ['/kasa/', '/kasa/orders', '/kuhinja/']) {
      const csp = String(
        (await app.inject({ method: 'GET', url })).headers['content-security-policy']
      );
      expect(csp, url).toContain("default-src 'self'");
      expect(csp, url).toContain("script-src 'self'");
      expect(csp, url).toContain("img-src 'self' data:");
      expect(csp, url).not.toContain('upgrade-insecure-requests');
    }
  });

  it('drops upgrade-insecure-requests outside the app prefixes too', async () => {
    // The root chooser links to /kasa/pairing and /kuhinja/pairing. With the directive the
    // browser rewrote that navigation to https on a gateway that has no certificate, so a new
    // device never reached its waiting screen (seen on NAS staging).
    for (const url of ['/', '/admin']) {
      const csp = String(
        (await app.inject({ method: 'GET', url })).headers['content-security-policy']
      );
      expect(csp, url).toContain("default-src 'self'");
      expect(csp, url).toContain("script-src 'self'");
      expect(csp, url).not.toContain('upgrade-insecure-requests');
    }
  });
});

describe('app hosting without a build', () => {
  it('serves nothing for an app whose dist is missing, and says so', async () => {
    const warnings: string[] = [];
    const logger = {
      info: () => {},
      warn: (...args: unknown[]) => warnings.push(args.map((a) => JSON.stringify(a)).join(' ')),
      error: () => {},
      debug: () => {},
    } as any;
    const app = Fastify();
    await registerAppHosting(app, {
      posDist: path.join(os.tmpdir(), 'no-such-dist-xyz'),
      kdsDist: undefined,
      logger,
    });
    await app.ready();
    const res = await app.inject({ method: 'GET', url: '/kasa/' });
    expect(res.statusCode).toBe(404);
    expect(warnings.join(' ')).toContain('/kasa/');
    await app.close();
  });
});
