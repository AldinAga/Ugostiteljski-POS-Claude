import envSchema from 'env-schema';
import type { Static, TSchema } from '@sinclair/typebox';
import { Type } from '@sinclair/typebox';
import path from 'path';
import os from 'os';
import fs from 'fs';

const ConfigSchema = Type.Object({
  NODE_ENV: Type.Optional(
    Type.Union([Type.Literal('development'), Type.Literal('production'), Type.Literal('test')], {
      default: 'development',
    })
  ),
  PORT: Type.Number({ default: 3100 }),
  HOST: Type.String({ default: '0.0.0.0' }),
  LOG_LEVEL: Type.Optional(Type.String({ default: 'info' })),
  DATA_DIR: Type.Optional(Type.String()),
  CORS_ORIGINS: Type.Optional(Type.String({ default: 'http://localhost:3000' })),
  DEVICE_ID: Type.Optional(Type.String()),
  SITE_ID: Type.Optional(Type.String()),
  TENANT_ID: Type.Optional(Type.String()),
  LOCATION_ID: Type.Optional(Type.String()),
  CLOUD_API_URL: Type.Optional(Type.String({ default: 'http://localhost:3000' })),
  ENTITLEMENT_PUBLIC_KEY: Type.Optional(Type.String()),
  ENTITLEMENT_REFRESH_INTERVAL_MS: Type.Optional(Type.Number({ default: 300000 })),
  ENTITLEMENT_HARD_LOCK_ACTIONS: Type.Optional(
    Type.String({
      default:
        'close_order,print_receipt,login,logout,refresh_entitlement,subscription_status,health',
    })
  ),
  // Outbox -> Cloud sync delivery
  SYNC_ENDPOINT_URL: Type.Optional(Type.String()),
  SYNC_POLL_INTERVAL_MS: Type.Optional(Type.Number({ default: 1000 })),
  SYNC_BATCH_SIZE: Type.Optional(Type.Number({ default: 20 })),
  SYNC_MAX_RETRY_COUNT: Type.Optional(Type.Number({ default: 8 })),
  SYNC_RETRY_BASE_MS: Type.Optional(Type.Number({ default: 2000 })),
  SYNC_RETRY_MAX_MS: Type.Optional(Type.Number({ default: 300000 })),
  SYNC_REQUEST_TIMEOUT_MS: Type.Optional(Type.Number({ default: 10000 })),

  // Device heartbeat -> Cloud (POST /devices/:id/heartbeat) — see docs/architecture/
  // deployment-topology.md §8 "Device heartbeat (gateway, POS, KDS)".
  HEARTBEAT_ENDPOINT_URL: Type.Optional(Type.String()),
  // Plaintext device credential issued once at pairing-code redemption
  // (cloud-api DeviceService.redeemPairingCode); required to authenticate heartbeat
  // calls since the Gateway has no tenant JWT. Unset until the device is paired.
  DEVICE_CREDENTIAL: Type.Optional(Type.String()),

  // INBOUND auth (core/device-auth.ts). Operator/bootstrap token, presented as
  // `X-Gateway-Admin-Token`, that authorises POST /api/pairing/generate when there is no
  // already-paired device to authorise it -- i.e. the first terminal at a fresh site. It is NOT
  // a general API key: it opens exactly that one route. Unset means the admin path is
  // unavailable (fail closed), which is loudly warned about at startup.
  GATEWAY_ADMIN_TOKEN: Type.Optional(Type.String()),
  HEARTBEAT_INTERVAL_MS: Type.Optional(Type.Number({ default: 45000 })),
  HEARTBEAT_REQUEST_TIMEOUT_MS: Type.Optional(Type.Number({ default: 10000 })),

  // Periodic local SQLite snapshot (components/snapshot-worker.ts) — see
  // docs/architecture/deployment-topology.md §7.2 "Periodični secure snapshot
  // važnih lokalnih podataka" and docs/runbooks/local-recovery-procedure.md.
  // SNAPSHOT_DIR defaults to a `snapshots` subdirectory of DATA_DIR; put it on
  // a different disk/volume than DATA_DIR where possible (operator deployment
  // choice, not enforced here) so the snapshot survives a failure of the disk
  // holding the live site-gateway.db.
  SNAPSHOT_DIR: Type.Optional(Type.String()),
  SNAPSHOT_INTERVAL_MS: Type.Optional(Type.Number({ default: 6 * 60 * 60 * 1000 })),
  SNAPSHOT_RETENTION_COUNT: Type.Optional(Type.Number({ default: 14 })),
});

type EnvConfig = Static<typeof ConfigSchema>;

export interface DatabaseConfig {
  filename: string;
  wal: boolean;
}

export type Config = EnvConfig & {
  database: DatabaseConfig;
  corsOrigins: string[];
  dataDir: string;
  /** Fully-resolved sync endpoint (SYNC_ENDPOINT_URL, or `${CLOUD_API_URL}/sync/events`). */
  syncEndpointUrl: string;
  /** Fully-resolved heartbeat endpoint (HEARTBEAT_ENDPOINT_URL, or `${CLOUD_API_URL}/devices/${DEVICE_ID}/heartbeat`). */
  heartbeatEndpointUrl?: string;
  /** Fully-resolved snapshot directory (SNAPSHOT_DIR, or `${dataDir}/snapshots`). */
  snapshotDir: string;
};

function getDefaultDataDir(): string {
  const platform = os.platform();
  const appName = 'ugostiteljski-pos';

  if (platform === 'win32') {
    const appData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(appData, appName, 'site-gateway');
  } else if (platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', appName, 'site-gateway');
  } else {
    const xdgData = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
    return path.join(xdgData, appName, 'site-gateway');
  }
}

function ensureDataDir(dataDir: string): void {
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }
}

export function loadConfig(): Config {
  const env = envSchema({ schema: ConfigSchema, dotenv: true }) as EnvConfig;

  const dataDir = env.DATA_DIR ?? getDefaultDataDir();
  ensureDataDir(dataDir);

  const dbFilename = path.join(dataDir, 'site-gateway.db');

  return {
    ...env,
    dataDir,
    database: {
      filename: dbFilename,
      wal: true,
    },
    corsOrigins: (env.CORS_ORIGINS ?? 'http://localhost:3000').split(',').map((s) => s.trim()),
    LOG_LEVEL: env.LOG_LEVEL ?? (env.NODE_ENV === 'production' ? 'info' : 'debug'),
    syncEndpointUrl:
      env.SYNC_ENDPOINT_URL ??
      `${(env.CLOUD_API_URL ?? 'http://localhost:3000').replace(/\/$/, '')}/sync/events`,
    heartbeatEndpointUrl:
      env.HEARTBEAT_ENDPOINT_URL ??
      (env.DEVICE_ID
        ? `${(env.CLOUD_API_URL ?? 'http://localhost:3000').replace(/\/$/, '')}/devices/${encodeURIComponent(env.DEVICE_ID)}/heartbeat`
        : undefined),
    snapshotDir: env.SNAPSHOT_DIR ?? path.join(dataDir, 'snapshots'),
  };
}
