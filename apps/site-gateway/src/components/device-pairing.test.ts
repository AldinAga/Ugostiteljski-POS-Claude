import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { DevicePairingService } from './device-pairing.js';
import { buildTerminalReport } from './terminal-report.js';
import type { Config } from '../config/index.js';

/**
 * A terminal a manager approved on a till while the internet was down (mintLocalTerminal). The
 * cloud learns about it later from the heartbeat, so the row has to carry what that report needs:
 * the UUID it was minted under, its type, and origin 'local'.
 */

const logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as any;

function makeConfig(): Config {
  return {
    SITE_ID: 'site-test',
    TENANT_ID: 'tenant-a',
    LOCATION_ID: 'loc-a',
    dataDir: '.',
  } as unknown as Config;
}

describe('a terminal approved offline', () => {
  let db: Database.Database;
  let pairing: DevicePairingService;

  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    pairing = new DevicePairingService(makeConfig(), db, logger);
  });

  afterEach(() => {
    pairing.stop();
    db.close();
  });

  const rows = () => db.prepare('SELECT * FROM device').all() as any[];

  it('keeps its id and type, and is reported to the cloud as offlinePaired', () => {
    const deviceId = randomUUID();
    const { device, credential } = pairing.mintLocalTerminal({
      deviceId,
      deviceType: 'kds',
      name: 'Šank',
    });

    expect(device.id).toBe(deviceId);
    expect(credential).toMatch(/^[0-9a-f]{64}$/);
    const [row] = rows();
    expect(rows()).toHaveLength(1);
    expect(row).toMatchObject({ id: deviceId, device_type: 'kds', origin: 'local' });
    expect(row.cloud_device_id).toBeNull();
    // Only the digest is stored.
    expect(row.credential_hash).not.toBe(credential);

    const report = buildTerminalReport(db, logger);
    expect(report.legacyTerminalCount).toBe(0);
    expect(report.terminals).toEqual([
      expect.objectContaining({ id: deviceId, offlinePaired: { deviceType: 'kds', name: 'Šank' } }),
    ]);
  });
});

describe('6-digit codes left over from an older gateway build', () => {
  it('are removed from local_config at start, and nothing else is', () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const put = db.prepare(`INSERT INTO local_config (key, value) VALUES (?, ?)`);
    put.run('pairing_code_123456', JSON.stringify({ code: '123456', deviceType: 'pos' }));
    put.run('pairing_code_654321', 'not json');
    put.run('cloud_link', JSON.stringify({ linked: true }));

    const pairing = new DevicePairingService(makeConfig(), db, logger);
    const keys = (db.prepare('SELECT key FROM local_config').all() as { key: string }[]).map(
      (r) => r.key
    );
    expect(keys).toEqual(['cloud_link']);
    pairing.stop();
    db.close();
  });
});
