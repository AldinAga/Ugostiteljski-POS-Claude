import { randomBytes } from 'crypto';
import type Database from 'better-sqlite3';
import type { Config } from '../config/index.js';
import type { Logger } from '../core/logger.js';

export interface DevicePairingCode {
  code: string;
  expiresAt: string;
  deviceType: 'pos' | 'kds' | 'mobile';
  name?: string;
}

export interface PairedDevice {
  id: string;
  siteId: string;
  name: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DevicePairingResult {
  success: boolean;
  device?: PairedDevice;
  error?: string;
}

/**
 * Device Pairing Service
 *
 * 1. Gateway generates a short-lived pairing code
 * 2. Device enters the code
 * 3. Gateway verifies and registers the device
 * 4. Device receives a device ID for future authentication
 */
export class DevicePairingService {
  private db: Database.Database;
  private config: Config;
  private logger: Logger;
  private siteId: string;
  private pendingCodes: Map<string, DevicePairingCode> = new Map();
  private readonly CODE_TTL_MS = 5 * 60 * 1000;
  private cleanupTimer: NodeJS.Timeout | null = null;

  constructor(config: Config, db: Database.Database, logger: Logger) {
    this.config = config;
    this.db = db;
    this.logger = logger;
    this.siteId = config.SITE_ID ?? config.DEVICE_ID ?? 'site-' + randomBytes(4).toString('hex');

    this.loadPersistedCodes();
    this.startCleanupInterval();
  }

  async generatePairingCode(
    deviceType: 'pos' | 'kds' | 'mobile',
    name?: string
  ): Promise<DevicePairingCode> {
    const code = this.generateNumericCode();
    const expiresAt = new Date(Date.now() + this.CODE_TTL_MS).toISOString();

    const pairingCode: DevicePairingCode = {
      code,
      expiresAt,
      deviceType,
      name,
    };

    this.pendingCodes.set(code, pairingCode);
    this.persistCode(code, pairingCode);

    this.logger.info({ code, deviceType, expiresAt }, 'Generated pairing code');
    return pairingCode;
  }

  async verifyPairingCode(code: string, deviceName?: string): Promise<DevicePairingResult> {
    let pairingCode = this.pendingCodes.get(code);

    if (!pairingCode) {
      const persisted = this.getPersistedCode(code);
      if (persisted) {
        this.pendingCodes.set(code, persisted);
        pairingCode = persisted;
      } else {
        return { success: false, error: 'Invalid or expired pairing code' };
      }
    }

    if (new Date(pairingCode.expiresAt).getTime() < Date.now()) {
      this.pendingCodes.delete(code);
      this.deletePersistedCode(code);
      return { success: false, error: 'Pairing code expired' };
    }

    const deviceId = 'dev-' + randomBytes(8).toString('hex');
    const now = new Date().toISOString();
    const name =
      deviceName ?? pairingCode.name ?? `${pairingCode.deviceType}-${deviceId.slice(0, 6)}`;

    this.db
      .prepare(
        `INSERT INTO device (id, site_id, name, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(deviceId, this.siteId, name, now, now);

    this.pendingCodes.delete(code);
    this.deletePersistedCode(code);

    const pairedDevice: PairedDevice = {
      id: deviceId,
      siteId: this.siteId,
      name,
      createdAt: now,
      updatedAt: now,
    };

    this.logger.info(
      { deviceId, deviceType: pairingCode.deviceType },
      'Device paired successfully'
    );
    return { success: true, device: pairedDevice };
  }

  async getPairedDevices(): Promise<PairedDevice[]> {
    const rows = this.db
      .prepare(`SELECT * FROM device WHERE site_id = ? ORDER BY created_at ASC`)
      .all(this.siteId) as Array<{
      id: string;
      site_id: string;
      name: string | null;
      created_at: string;
      updated_at: string;
    }>;

    return rows.map((row) => ({
      id: row.id,
      siteId: row.site_id,
      name: row.name,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  async removeDevice(deviceId: string): Promise<boolean> {
    const result = this.db.prepare(`DELETE FROM device WHERE id = ?`).run(deviceId);
    const success = (result.changes ?? 0) > 0;
    if (success) {
      this.logger.info({ deviceId }, 'Device removed');
    }
    return success;
  }

  async updateDevice(deviceId: string, name: string): Promise<PairedDevice | null> {
    const now = new Date().toISOString();
    const result = this.db
      .prepare(`UPDATE device SET name = ?, updated_at = ? WHERE id = ?`)
      .run(name, now, deviceId);

    if ((result.changes ?? 0) === 0) {
      return null;
    }

    const row = this.db.prepare(`SELECT * FROM device WHERE id = ?`).get(deviceId) as
      | {
          id: string;
          site_id: string;
          name: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) return null;

    return {
      id: row.id,
      siteId: row.site_id,
      name: row.name,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getSiteId(): string {
    return this.siteId;
  }

  stop(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  private generateNumericCode(): string {
    const bytes = randomBytes(3);
    const num = bytes.readUIntBE(0, 3) % 1_000_000;
    return num.toString().padStart(6, '0');
  }

  private persistCode(code: string, pairingCode: DevicePairingCode): void {
    const key = `pairing_code_${code}`;
    const value = JSON.stringify(pairingCode);
    this.db
      .prepare(
        `INSERT INTO local_config (key, value, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
      )
      .run(key, value);
  }

  private getPersistedCode(code: string): DevicePairingCode | null {
    const key = `pairing_code_${code}`;
    const row = this.db.prepare(`SELECT value FROM local_config WHERE key = ?`).get(key) as
      { value: string } | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.value) as DevicePairingCode;
    } catch {
      return null;
    }
  }

  private deletePersistedCode(code: string): void {
    const key = `pairing_code_${code}`;
    this.db.prepare(`DELETE FROM local_config WHERE key = ?`).run(key);
  }

  private loadPersistedCodes(): void {
    try {
      const allConfigs = this.db
        .prepare(`SELECT key, value FROM local_config WHERE key LIKE 'pairing_code_%'`)
        .all() as Array<{ key: string; value: string }>;

      const now = Date.now();
      for (const config of allConfigs) {
        try {
          const pairingCode = JSON.parse(config.value) as DevicePairingCode;
          if (new Date(pairingCode.expiresAt).getTime() > now) {
            this.pendingCodes.set(pairingCode.code, pairingCode);
          } else {
            this.db.prepare(`DELETE FROM local_config WHERE key = ?`).run(config.key);
          }
        } catch {
          this.db.prepare(`DELETE FROM local_config WHERE key = ?`).run(config.key);
        }
      }

      this.logger.info({ count: this.pendingCodes.size }, 'Loaded persisted pairing codes');
    } catch (err) {
      this.logger.warn({ err }, 'Failed to load persisted pairing codes');
    }
  }

  private startCleanupInterval(): void {
    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [code, pairingCode] of this.pendingCodes.entries()) {
        if (new Date(pairingCode.expiresAt).getTime() < now) {
          this.pendingCodes.delete(code);
          try {
            this.deletePersistedCode(code);
          } catch (err) {
            this.logger.error({ err, code }, 'Failed to delete expired pairing code');
          }
        }
      }
    }, 60_000);
    // Do not keep process alive solely for cleanup
    if (typeof this.cleanupTimer.unref === 'function') {
      this.cleanupTimer.unref();
    }
  }
}
