import type { FastifyInstance } from 'fastify';
import type { Config } from '../config/index.js';
import type { HardLockManager } from '../components/hard-lock.js';
import type { DevicePairingService } from '../components/device-pairing.js';
import type { BackupStatus } from '../components/snapshot-worker.js';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

interface BuildInfo {
  name: string;
  version: string;
  node: string;
  platform: string;
  arch: string;
  buildTime: string;
}

let buildInfo: BuildInfo | null = null;

function getBuildInfo(): BuildInfo {
  if (!buildInfo) {
    const packageJson = JSON.parse(
      readFileSync(join(__dirname, '..', '..', 'package.json'), 'utf-8')
    );

    buildInfo = {
      name: packageJson.name,
      version: packageJson.version,
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      buildTime: new Date().toISOString(),
    };
  }
  return buildInfo;
}

export function registerHealthRoutes(
  gateway: FastifyInstance,
  config: Config,
  hardLockManager: HardLockManager,
  devicePairing: DevicePairingService,
  fiscal?: {
    drainStatus(): { locked: boolean; reasonCode?: string; waiting: number };
    queueStatus?(): {
      waiting: number;
      failedTerminal: number;
      oldestWaitingSince?: string;
      lastError?: string;
      outage: boolean;
      degraded: boolean;
    };
  },
  backupStatus?: () => BackupStatus
): void {
  gateway.get('/live', async (_request, reply) => {
    reply.send({ status: 'alive', timestamp: new Date().toISOString() });
  });

  gateway.get('/ready', async (_request, reply) => {
    try {
      const hardLock = await hardLockManager.getStatus();
      const checks = {
        database: 'healthy',
        hardLock: hardLock.isLocked ? 'locked' : 'unlocked',
        cloudReachable: hardLock.cloudReachable,
        siteId: devicePairing.getSiteId(),
        tenantId: config.TENANT_ID ?? null,
        timestamp: new Date().toISOString(),
      };

      reply.send({ status: 'ready', checks });
    } catch (error) {
      reply.status(503).send({
        status: 'not_ready',
        error: error instanceof Error ? error.message : 'Unknown error',
      });
    }
  });

  gateway.get('/health', async (_request, reply) => {
    const hardLock = await hardLockManager.getStatus();
    // The PFR outage picture, whether or not the gateway is locked: documents waiting to be sent,
    // ones that gave up, and how long the oldest has waited. It overrides the drain's own
    // `waiting`, which is 0 on an unlocked gateway.
    const queue = fiscal?.queueStatus?.();
    const fiscalDrain = fiscal ? { ...fiscal.drainStatus(), ...(queue ?? {}) } : undefined;
    reply.send({
      status: hardLock.isLocked || queue?.degraded ? 'degraded' : 'ok',
      hardLock: {
        isLocked: hardLock.isLocked,
        reason: hardLock.reason,
        reasonCode: hardLock.reasonCode,
      },
      cloudReachable: hardLock.cloudReachable,
      // Locked gateway still sending already accepted fiscal documents: how many are waiting.
      ...(fiscalDrain ? { fiscalDrain } : {}),
      // Database backup: monitoring alerts on lastBackupOk=false or a stale lastBackupAt. The
      // route is public, so only the code and a fixed Serbian sentence are exposed, no paths.
      ...(backupStatus ? { backup: backupStatus() } : {}),
      // Monitoring reads this: on a production gateway it must be 'on'.
      mockProfileGuard: config.FISCAL_PRODUCTION === '1' ? 'on' : 'off',
      timestamp: new Date().toISOString(),
    });
  });

  gateway.get('/build-info', async (_request, reply) => {
    reply.send(getBuildInfo());
  });

  // Convenience aliases (also available under /api)
  gateway.get('/hard-lock/status', async (_request, reply) => {
    const status = await hardLockManager.getStatus();
    reply.send(status);
  });

  gateway.post('/hard-lock/refresh', async (_request, reply) => {
    const state = await hardLockManager.forceRefresh();
    reply.send(state);
  });
}
