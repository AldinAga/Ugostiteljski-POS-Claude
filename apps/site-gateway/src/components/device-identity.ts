import type Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import type { Logger } from '../core/logger.js';

export interface DeviceIdentity {
  id: string;
  siteId: string;
  name?: string;
  createdAt: string;
  updatedAt: string;
}

export class DeviceManager {
  private db: Database.Database;
  private logger: Logger;
  private cachedIdentity: DeviceIdentity | null = null;

  constructor(db: Database.Database, logger: Logger) {
    this.db = db;
    this.logger = logger;
  }

  getIdentity(): DeviceIdentity | null {
    if (this.cachedIdentity) {
      return this.cachedIdentity;
    }

    const row = this.db.prepare('SELECT * FROM device LIMIT 1').get() as any;

    if (!row) {
      return null;
    }

    this.cachedIdentity = {
      id: row.id,
      siteId: row.site_id,
      name: row.name,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };

    return this.cachedIdentity;
  }

  register(siteId: string, name?: string): DeviceIdentity {
    const existing = this.getIdentity();
    if (existing) {
      throw new Error('Device already registered');
    }

    const id = uuidv4();

    this.db
      .prepare(
        `
      INSERT INTO device (id, site_id, name)
      VALUES (?, ?, ?)
    `
      )
      .run(id, siteId, name || null);

    this.logger.info({ deviceId: id, siteId }, 'Device registered');

    this.cachedIdentity = {
      id,
      siteId,
      name,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    return this.cachedIdentity;
  }

  updateName(name: string): void {
    const identity = this.getIdentity();
    if (!identity) {
      throw new Error('Device not registered');
    }

    this.db
      .prepare(
        `
      UPDATE device SET name = ?, updated_at = datetime('now')
    `
      )
      .run(name);

    this.cachedIdentity = { ...this.cachedIdentity!, name, updatedAt: new Date().toISOString() };
  }

  clearCache(): void {
    this.cachedIdentity = null;
  }
}
