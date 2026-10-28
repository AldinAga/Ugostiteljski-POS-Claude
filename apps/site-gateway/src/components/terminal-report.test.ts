import Database from 'better-sqlite3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import {
  OFFLINE_LINK_MAX_MISSES,
  applyLinkedOfflineTerminals,
  applyRevokedTerminals,
  applyUnlinkedOfflineTerminals,
  buildTerminalReport,
  offlineLinkMisses,
} from './terminal-report.js';

const CLOUD_ID = '11111111-1111-4111-8111-111111111111';
const CLOUD_ID_2 = '22222222-2222-4222-8222-222222222222';
const LOCAL_UUID = '33333333-3333-4333-8333-333333333333';

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
}

function insert(
  db: Database.Database,
  row: {
    id: string;
    origin?: 'local' | 'cloud';
    type?: 'pos' | 'kds' | null;
    name?: string | null;
    lastSeen?: string | null;
    version?: string | null;
    cloudId?: string | null;
    status?: string;
  }
): void {
  db.prepare(
    `INSERT INTO device (id, site_id, name, tenant_id, status, device_type, origin,
                         cloud_device_id, last_seen_at, app_version)
     VALUES (?, 'site-1', ?, 'tenant-a', ?, ?, ?, ?, ?, ?)`
  ).run(
    row.id,
    row.name === undefined ? row.id : row.name,
    row.status ?? 'active',
    row.type ?? null,
    row.origin ?? 'local',
    row.cloudId ?? null,
    row.lastSeen ?? null,
    row.version ?? null
  );
}

describe('buildTerminalReport', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });

  it('splits cloud, offline-paired and untyped legacy rows', () => {
    insert(db, {
      id: CLOUD_ID,
      origin: 'cloud',
      type: 'pos',
      cloudId: CLOUD_ID,
      lastSeen: '2026-10-25T10:00:00.000Z',
      version: '1.4.0',
    });
    insert(db, { id: LOCAL_UUID, origin: 'local', type: 'kds', name: 'Kitchen 1' });
    insert(db, { id: 'dev-0123456789abcdef', origin: 'local', type: null, name: 'Old till' });
    insert(db, { id: 'dev-fedcba9876543210', origin: 'local', type: null, name: 'Old KDS' });

    const report = buildTerminalReport(db, makeLogger());

    expect(report.legacyTerminalCount).toBe(2);
    expect(report.terminals).toEqual([
      { id: CLOUD_ID, lastSeenAt: '2026-10-25T10:00:00.000Z', appVersion: '1.4.0' },
      {
        id: LOCAL_UUID,
        lastSeenAt: null,
        appVersion: null,
        offlinePaired: { deviceType: 'kds', name: 'Kitchen 1' },
      },
    ]);
  });

  it('carries the till approver of an offline-paired row, and never a non-UUID one', () => {
    const APPROVER = '44444444-4444-4444-8444-444444444444';
    const OTHER = '55555555-5555-4555-8555-555555555555';
    insert(db, { id: LOCAL_UUID, origin: 'local', type: 'pos', name: 'Kasa 3' });
    insert(db, { id: OTHER, origin: 'local', type: 'pos', name: 'Kasa 4' });
    insert(db, { id: CLOUD_ID, origin: 'cloud', type: 'pos', cloudId: CLOUD_ID });
    const setApprover = db.prepare('UPDATE device SET approved_by_employee_id = ? WHERE id = ?');
    setApprover.run(APPROVER, LOCAL_UUID);
    // A malformed id would fail the cloud's validation and cost the whole heartbeat.
    setApprover.run('emp-not-a-uuid', OTHER);
    setApprover.run(APPROVER, CLOUD_ID);

    const byId = Object.fromEntries(
      buildTerminalReport(db, makeLogger()).terminals.map((t) => [t.id, t])
    );
    expect(byId[LOCAL_UUID]!.offlinePaired).toEqual({
      deviceType: 'pos',
      name: 'Kasa 3',
      approvedByEmployeeId: APPROVER,
    });
    expect(byId[OTHER]!.offlinePaired).toEqual({ deviceType: 'pos', name: 'Kasa 4' });
    // A cloud terminal is never offlinePaired; the cloud audited its approval itself.
    expect(byId[CLOUD_ID]).not.toHaveProperty('offlinePaired');
  });

  it('counts a typed local row with a non-UUID id as legacy instead of sending it', () => {
    insert(db, { id: 'dev-0123456789abcdef', origin: 'local', type: 'pos', name: 'Till' });
    const report = buildTerminalReport(db, makeLogger());
    expect(report.terminals).toEqual([]);
    expect(report.legacyTerminalCount).toBe(1);
  });

  it('does not report revoked rows', () => {
    insert(db, {
      id: CLOUD_ID,
      origin: 'cloud',
      type: 'pos',
      cloudId: CLOUD_ID,
      status: 'revoked',
    });
    insert(db, { id: 'dev-0123456789abcdef', status: 'revoked' });
    expect(buildTerminalReport(db, makeLogger())).toEqual({
      terminals: [],
      legacyTerminalCount: 0,
    });
  });

  it('counts a typed local row without a name as legacy rather than inventing one', () => {
    insert(db, { id: LOCAL_UUID, origin: 'local', type: 'pos', name: '' });
    const report = buildTerminalReport(db, makeLogger());
    expect(report.terminals).toEqual([]);
    expect(report.legacyTerminalCount).toBe(1);
  });

  it('caps terminals at 100, most recently seen first, null last, and warns', () => {
    const logger = makeLogger();
    const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
    for (let i = 1; i <= 101; i++) {
      insert(db, {
        id: uuid(i),
        origin: 'cloud',
        type: 'pos',
        cloudId: uuid(i),
        // Row 101 was never seen; the rest were seen at different minutes.
        lastSeen: i === 101 ? null : `2026-10-25T10:${String(i % 60).padStart(2, '0')}:00.000Z`,
      });
    }
    // One clearly newest row.
    db.prepare('UPDATE device SET last_seen_at = ? WHERE id = ?').run(
      '2026-10-25T23:59:00.000Z',
      uuid(7)
    );

    const report = buildTerminalReport(db, logger);

    expect(report.terminals).toHaveLength(100);
    expect(report.terminals[0]!.id).toBe(uuid(7));
    expect(report.terminals.map((t) => t.id)).not.toContain(uuid(101)); // the never-seen one is cut
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  it('clamps the legacy count to 500', () => {
    const insertLegacy = db.prepare(
      `INSERT INTO device (id, site_id, name, tenant_id) VALUES (?, 'site-1', 'x', 'tenant-a')`
    );
    db.transaction(() => {
      for (let i = 0; i < 520; i++) insertLegacy.run(`dev-${i}`);
    })();
    expect(buildTerminalReport(db, makeLogger()).legacyTerminalCount).toBe(500);
  });
});

describe('applyRevokedTerminals', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });

  it('removes rows matched by id or by cloud_device_id and ignores unknown ids', async () => {
    insert(db, { id: CLOUD_ID, origin: 'cloud', type: 'pos', cloudId: CLOUD_ID });
    insert(db, { id: 'dev-0123456789abcdef', cloudId: CLOUD_ID_2 });
    const removeDevice = vi.fn().mockResolvedValue(true);

    await applyRevokedTerminals(db, { removeDevice }, makeLogger(), [
      CLOUD_ID,
      CLOUD_ID_2,
      '99999999-9999-4999-8999-999999999999',
    ]);

    expect(removeDevice.mock.calls.map((c) => c[0]).sort()).toEqual(
      [CLOUD_ID, 'dev-0123456789abcdef'].sort()
    );
  });

  it('logs a failed removal and still removes the rest', async () => {
    insert(db, { id: CLOUD_ID, origin: 'cloud', type: 'pos', cloudId: CLOUD_ID });
    insert(db, { id: CLOUD_ID_2, origin: 'cloud', type: 'pos', cloudId: CLOUD_ID_2 });
    const logger = makeLogger();
    const removeDevice = vi
      .fn()
      .mockRejectedValueOnce(new Error('disk I/O'))
      .mockResolvedValueOnce(true);

    await expect(
      applyRevokedTerminals(db, { removeDevice }, logger, [CLOUD_ID, CLOUD_ID_2])
    ).resolves.toBeUndefined();

    expect(removeDevice).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});

describe('applyUnlinkedOfflineTerminals', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });

  it('counts each beat that reported an unlinked local row without the cloud listing it', () => {
    insert(db, { id: LOCAL_UUID, origin: 'local', type: 'pos' });
    expect(offlineLinkMisses(db, LOCAL_UUID)).toBe(0);
    applyUnlinkedOfflineTerminals(db, makeLogger(), [LOCAL_UUID]);
    applyUnlinkedOfflineTerminals(db, makeLogger(), [LOCAL_UUID]);
    expect(offlineLinkMisses(db, LOCAL_UUID)).toBe(2);
    expect(OFFLINE_LINK_MAX_MISSES).toBe(3);
  });

  it('ignores a linked row, a cloud-origin row and an id this gateway does not have', () => {
    insert(db, { id: LOCAL_UUID, origin: 'local', type: 'pos', cloudId: LOCAL_UUID });
    insert(db, { id: CLOUD_ID, origin: 'cloud', type: 'pos', cloudId: CLOUD_ID });
    applyUnlinkedOfflineTerminals(db, makeLogger(), [LOCAL_UUID, CLOUD_ID, CLOUD_ID_2]);
    expect(offlineLinkMisses(db, LOCAL_UUID)).toBe(0);
    expect(offlineLinkMisses(db, CLOUD_ID)).toBe(0);
    expect(offlineLinkMisses(db, CLOUD_ID_2)).toBe(0);
  });

  it('forgets the count once the row is linked', () => {
    insert(db, { id: LOCAL_UUID, origin: 'local', type: 'pos' });
    applyUnlinkedOfflineTerminals(db, makeLogger(), [LOCAL_UUID]);
    applyLinkedOfflineTerminals(db, makeLogger(), [LOCAL_UUID]);
    expect(offlineLinkMisses(db, LOCAL_UUID)).toBe(0);
  });
});

describe('applyLinkedOfflineTerminals', () => {
  let db: Database.Database;
  const cloudIdOf = (id: string) =>
    (db.prepare('SELECT cloud_device_id AS c FROM device WHERE id = ?').get(id) as any).c;
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
  });

  it('sets cloud_device_id to the row id for a listed local row', () => {
    insert(db, { id: LOCAL_UUID, origin: 'local', type: 'pos' });
    applyLinkedOfflineTerminals(db, makeLogger(), [LOCAL_UUID]);
    expect(cloudIdOf(LOCAL_UUID)).toBe(LOCAL_UUID);
  });

  it('leaves unlisted rows alone, and ignores a listed id this gateway does not have', () => {
    insert(db, { id: LOCAL_UUID, origin: 'local', type: 'pos' });
    insert(db, { id: CLOUD_ID_2, origin: 'local', type: 'kds' });
    applyLinkedOfflineTerminals(db, makeLogger(), [LOCAL_UUID, CLOUD_ID]);
    expect(cloudIdOf(LOCAL_UUID)).toBe(LOCAL_UUID);
    // Control: the listed row above did link, so this refusal is the missing listing at work.
    expect(cloudIdOf(CLOUD_ID_2)).toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS n FROM device').get()).toEqual({ n: 2 });
  });

  it('never rewrites a cloud-origin row, an already linked row or a revoked row', () => {
    insert(db, { id: CLOUD_ID, origin: 'cloud', type: 'pos', cloudId: null });
    insert(db, { id: CLOUD_ID_2, origin: 'local', type: 'pos', cloudId: 'other-cloud-id' });
    insert(db, { id: LOCAL_UUID, origin: 'local', type: 'pos', status: 'revoked' });
    applyLinkedOfflineTerminals(db, makeLogger(), [CLOUD_ID, CLOUD_ID_2, LOCAL_UUID]);
    expect(cloudIdOf(CLOUD_ID)).toBeNull();
    expect(cloudIdOf(CLOUD_ID_2)).toBe('other-cloud-id');
    expect(cloudIdOf(LOCAL_UUID)).toBeNull();
  });
});
