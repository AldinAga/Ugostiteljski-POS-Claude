import type { FastifyInstance } from 'fastify';
import type Database from 'better-sqlite3';
import type { Logger } from '../core/logger.js';
import type { EntitlementCacheService } from '../components/entitlement-cache.js';
import type { HardLockManager } from '../components/hard-lock.js';
import type { DevicePairingService } from '../components/device-pairing.js';
import type { ModuleAccessResolver } from '../components/module-access-resolver.js';

export function registerApiRoutes(
  gateway: FastifyInstance,
  db: Database.Database,
  logger: Logger,
  entitlementCache: EntitlementCacheService,
  hardLockManager: HardLockManager,
  devicePairing: DevicePairingService,
  moduleAccess?: ModuleAccessResolver,
): void {
  // Device identity (legacy single-row helpers)
  gateway.get('/api/device', async (_request, reply) => {
    const device = db.prepare('SELECT * FROM device LIMIT 1').get() as
      | Record<string, unknown>
      | undefined;

    if (!device) {
      return reply.status(404).send({ error: 'Device not configured' });
    }

    return reply.send({ device });
  });

  gateway.post('/api/device', async (request, reply) => {
    const { id, siteId, name } = request.body as {
      id?: string;
      siteId?: string;
      name?: string;
    };

    if (!id || !siteId) {
      return reply.status(400).send({ error: 'id and siteId are required' });
    }

    db.prepare(
      `INSERT INTO device (id, site_id, name)
       VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         site_id = excluded.site_id,
         name = excluded.name,
         updated_at = datetime('now')`,
    ).run(id, siteId, name || null);

    logger.info({ deviceId: id, siteId }, 'Device registered');

    return reply.send({ id, siteId, name });
  });

  // Local config management
  gateway.get('/api/config/:key', async (request, reply) => {
    const { key } = request.params as { key: string };
    const config = db.prepare('SELECT * FROM local_config WHERE key = ?').get(key) as
      | { value: string }
      | undefined;

    if (!config) {
      return reply.status(404).send({ error: 'Config not found' });
    }

    try {
      return reply.send({ key, value: JSON.parse(config.value) });
    } catch {
      return reply.send({ key, value: config.value });
    }
  });

  gateway.put('/api/config/:key', async (request, reply) => {
    const { key } = request.params as { key: string };
    const { value } = request.body as { value: unknown };

    db.prepare(
      `INSERT INTO local_config (key, value)
       VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value = excluded.value,
         updated_at = datetime('now')`,
    ).run(key, JSON.stringify(value));

    return reply.send({ key, value });
  });

  // Outbox status
  gateway.get('/api/outbox/status', async (_request, reply) => {
    const pending = db
      .prepare('SELECT COUNT(*) as count FROM outbox WHERE processed_at IS NULL')
      .get() as { count: number };
    const failed = db
      .prepare('SELECT COUNT(*) as count FROM outbox WHERE retry_count >= 5')
      .get() as { count: number };

    return reply.send({
      pending: pending.count,
      failed: failed.count,
    });
  });

  // Inbox status
  gateway.get('/api/inbox/status', async (_request, reply) => {
    const unprocessed = db
      .prepare('SELECT COUNT(*) as count FROM inbox WHERE processed_at IS NULL')
      .get() as { count: number };

    return reply.send({
      unprocessed: unprocessed.count,
    });
  });

  // Entitlement routes
  gateway.get('/api/entitlement/status', async (request, reply) => {
    const tenantId =
      (request.headers['x-tenant-id'] as string | undefined) ??
      (entitlementCache as unknown as { config?: { TENANT_ID?: string } });
    // Prefer header, fall through to configured tenant via getActiveSnapshot path
    const headerTenant = request.headers['x-tenant-id'] as string | undefined;
    // Use configured tenant when header missing — getActiveSnapshot needs explicit id
    const resolvedTenant =
      headerTenant ||
      // Access via status helpers
      undefined;

    // Re-read from hard-lock status which always uses config tenant
    const hl = await hardLockManager.getStatus();
    const result = hl.entitlement;
    if (!result && !resolvedTenant && !headerTenant) {
      // Still try configured path through refresh-less cache by forcing status fields
    }

    const effectiveTenant = headerTenant;
    if (effectiveTenant) {
      const snap = entitlementCache.getActiveSnapshot(effectiveTenant);
      return reply.send({
        snapshot: snap.snapshot,
        snapshotHash: snap.snapshotHash,
        isFresh: snap.isFresh,
        revision: snap.revision,
        error: snap.error,
        hardLock: {
          isLocked: hl.isLocked,
          reason: hl.reason,
          reasonCode: hl.reasonCode,
        },
      });
    }

    return reply.send({
      snapshot: result?.snapshot ?? null,
      snapshotHash: result?.snapshotHash ?? '',
      isFresh: result?.isFresh ?? false,
      revision: result?.revision,
      error: result?.error,
      hardLock: {
        isLocked: hl.isLocked,
        reason: hl.reason,
        reasonCode: hl.reasonCode,
      },
      lastActivatedRevision: hl.lastActivatedRevision,
      lastTrustedCentralTime: hl.lastTrustedCentralTime,
    });
  });

  gateway.post('/api/entitlement/refresh', async (_request, reply) => {
    const result = await entitlementCache.refresh();
    await hardLockManager.forceRefresh();
    return reply.send({
      snapshot: result.snapshot,
      snapshotHash: result.snapshotHash,
      isFresh: result.isFresh,
      revision: result.revision,
      error: result.error,
    });
  });

  gateway.get('/api/entitlement/module/:moduleId', async (request, reply) => {
    const params = request.params as { moduleId: string };
    if (moduleAccess) {
      const access = moduleAccess.resolve({
        tenantId: (request.headers['x-tenant-id'] as string) ?? '',
        moduleKey: params.moduleId,
      });
      return reply.send({ moduleId: params.moduleId, enabled: access.enabled, reason: access.reason, config: access.config });
    }
    const enabled = entitlementCache.isModuleEnabled(params.moduleId);
    return reply.send({ moduleId: params.moduleId, enabled });
  });

  gateway.get('/api/entitlement/feature/:featureKey', async (request, reply) => {
    const params = request.params as { featureKey: string };
    const enabled = entitlementCache.isFeatureEnabled(params.featureKey);
    return reply.send({ featureKey: params.featureKey, enabled });
  });

  // Hard-lock routes
  gateway.get('/api/hard-lock/status', async (_request, reply) => {
    const status = await hardLockManager.getStatus();
    return reply.send(status);
  });

  gateway.post('/api/hard-lock/refresh', async (_request, reply) => {
    const state = await hardLockManager.forceRefresh();
    return reply.send(state);
  });

  // Device pairing routes
  gateway.post('/api/pairing/generate', async (request, reply) => {
    const body = request.body as { deviceType?: 'pos' | 'kds' | 'mobile'; name?: string };
    const deviceType = body?.deviceType ?? 'pos';
    const name = body?.name;

    const code = await devicePairing.generatePairingCode(deviceType, name);
    return reply.send({
      code: code.code,
      expiresAt: code.expiresAt,
      deviceType: code.deviceType,
      siteId: devicePairing.getSiteId(),
    });
  });

  gateway.post('/api/pairing/verify', async (request, reply) => {
    const body = request.body as { code?: string; name?: string };
    if (!body?.code) {
      return reply.status(400).send({ error: 'Pairing code required' });
    }

    const result = await devicePairing.verifyPairingCode(body.code, body.name);
    if (!result.success) {
      return reply.status(400).send({ error: result.error });
    }
    return reply.send({ device: result.device });
  });

  gateway.get('/api/pairing/devices', async (_request, reply) => {
    const devices = await devicePairing.getPairedDevices();
    return reply.send({ devices, siteId: devicePairing.getSiteId() });
  });

  gateway.delete('/api/pairing/devices/:deviceId', async (request, reply) => {
    const params = request.params as { deviceId: string };
    const success = await devicePairing.removeDevice(params.deviceId);
    if (!success) {
      return reply.status(404).send({ error: 'Device not found' });
    }
    return reply.send({ success: true });
  });

  gateway.patch('/api/pairing/devices/:deviceId', async (request, reply) => {
    const params = request.params as { deviceId: string };
    const body = request.body as { name?: string };
    if (!body?.name) {
      return reply.status(400).send({ error: 'Name required' });
    }

    const device = await devicePairing.updateDevice(params.deviceId, body.name);
    if (!device) {
      return reply.status(404).send({ error: 'Device not found' });
    }
    return reply.send({ device });
  });
}
