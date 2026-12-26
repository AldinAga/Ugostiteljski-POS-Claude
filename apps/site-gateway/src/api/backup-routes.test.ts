import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import {
  DeviceAuthService,
  registerDeviceAuth,
  generateDeviceCredential,
  sha256Hex,
} from '../core/device-auth.js';
import { SnapshotWorker } from '../components/snapshot-worker.js';
import { registerBackupRoutes } from './backup-routes.js';
import { registerHealthRoutes } from './health.js';
import { makeTempDir, openGatewayDb, removeDir } from '../test-support/real-db.js';

const ADMIN_TOKEN = 'operator-bootstrap-token-abc123';

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
}

describe('backup routes and health', () => {
  let dir: string;
  let gatewayDb: Database.Database;
  let authDb: Database.Database;
  let app: FastifyInstance;
  let worker: SnapshotWorker;
  let tillHeaders: Record<string, string>;

  async function build(snapshotDir: string) {
    gatewayDb = openGatewayDb(path.join(dir, 'site-gateway.db'), 5);
    authDb = new Database(':memory:');
    runMigrations(authDb);
    const credential = generateDeviceCredential();
    authDb
      .prepare(
        `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, status, device_type)
         VALUES ('till-1', 'site-test', 'till-1', ?, 'tenant-a', 'active', 'pos')`
      )
      .run(sha256Hex(credential));
    tillHeaders = { 'x-device-id': 'till-1', 'x-device-credential': credential };

    worker = new SnapshotWorker(gatewayDb, makeLogger(), { snapshotDir });
    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(authDb, makeLogger()), makeLogger(), {
      adminToken: ADMIN_TOKEN,
    });
    registerHealthRoutes(
      app,
      { TENANT_ID: 'tenant-a', FISCAL_PRODUCTION: '0' } as any,
      { getStatus: async () => ({ isLocked: false, cloudReachable: true }) } as any,
      { getSiteId: () => 'site-test' } as any,
      undefined,
      () => worker.status()
    );
    registerBackupRoutes(app, worker);
    await app.ready();
  }

  beforeEach(() => {
    dir = makeTempDir();
  });

  afterEach(async () => {
    await app?.close();
    gatewayDb?.close();
    authDb?.close();
    removeDir(dir);
  });

  it('POST /api/backup/run is admin-token only: no token, a wrong token and a paired till all get 401 and no file', async () => {
    const snapDir = path.join(dir, 'snaps');
    await build(snapDir);

    for (const headers of [{}, { 'x-gateway-admin-token': 'wrong' }, tillHeaders]) {
      const res = await app.inject({ method: 'POST', url: '/api/backup/run', headers });
      expect(res.statusCode).toBe(401);
    }
    expect(fs.existsSync(snapDir)).toBe(false); // no rejected call took a backup
    expect(worker.status().lastBackupOk).toBeNull();
  });

  it('the admin token runs a real backup and gets the status back', async () => {
    const snapDir = path.join(dir, 'snaps');
    await build(snapDir);

    const res = await app.inject({
      method: 'POST',
      url: '/api/backup/run',
      headers: { 'x-gateway-admin-token': ADMIN_TOKEN },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, lastBackupOk: true });
    expect(res.json().lastBackupAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(fs.readdirSync(snapDir)).toHaveLength(1);
  });

  it('a failed manual backup answers 500 with ok:false (not a success) and a Serbian reason without paths', async () => {
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'file');
    await build(path.join(blocker, 'snaps'));

    const res = await app.inject({
      method: 'POST',
      url: '/api/backup/run',
      headers: { 'x-gateway-admin-token': ADMIN_TOKEN },
    });

    expect(res.statusCode).toBe(500);
    const body = res.json();
    expect(body).toMatchObject({ ok: false, lastBackupOk: false, lastBackupAt: null });
    expect(body.lastBackupError).toMatch(/kopij/i);
    expect(res.body).not.toContain(blocker);
  });

  it('/health reports the backup state (public route: code and fixed text only, no paths)', async () => {
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'file');
    await build(path.join(blocker, 'snaps'));
    const before = await app.inject({ method: 'GET', url: '/health' });
    expect(before.json().backup).toMatchObject({ lastBackupOk: null, lastBackupAt: null });

    await worker.snapshotOnce();
    const after = await app.inject({ method: 'GET', url: '/health' });

    expect(after.json().backup).toMatchObject({
      lastBackupOk: false,
      lastBackupAt: null,
      lastBackupCode: 'BACKUP_FAILED',
    });
    expect(after.json().backup.lastBackupError).toMatch(/kopij/i);
    expect(after.body).not.toContain(blocker);
  });
});
