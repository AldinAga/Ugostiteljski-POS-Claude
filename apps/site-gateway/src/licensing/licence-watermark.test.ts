import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { ParentDouble } from '../test-support/parent-double.js';
import { HardLockManager, hardLockAllowlist } from '../components/hard-lock.js';
import type { Config } from '../config/index.js';
import { LicenceStore, mergeMemory } from './licence-store.js';
import { LicenceClient } from './licence-client.js';
import { LicenceManager } from './licence-manager.js';
import { TrustedClock } from './trusted-clock.js';

/**
 * The clock watermark (`highestNow`, @platform/licensing 0.8+). The kit raises it on every
 * evaluation; the gateway's job is to keep it. Before this, mergeMemory copied three fields and
 * dropped the fourth, so a till whose clock was set back after the licence ran out got the
 * licence back. These tests use real signatures (ParentDouble) and a real SQLite file.
 */

const DAY = 24 * 60 * 60 * 1000;
const config = {} as Config;

let dataDir: string;
let dbFile: string;
let db: Database.Database;
let double: ParentDouble;
let nowMs: number;
const now = () => new Date(nowMs);
const logger = {
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
} as any;

beforeEach(() => {
  logger.error.mockClear();
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'licence-watermark-'));
  dbFile = path.join(dataDir, 'site-gateway.db');
  db = new Database(dbFile);
  runMigrations(db);
  nowMs = Date.parse('2026-10-13T10:00:00.000Z');
  double = new ParentDouble(now());
  double.now = now;
});
afterEach(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** A gateway process over the database: calling it again is a restart over the same file. */
function gateway(rootKeySet = double.rootKeySet()) {
  const store = new LicenceStore(db, dataDir);
  const client = new LicenceClient({ baseUrl: double.baseUrl, fetchImpl: double.fetch, now });
  const licence = new LicenceManager({
    store,
    client,
    rootKeySet,
    logger,
    version: '1.4.0',
    safeModeAllowed: hardLockAllowlist(config),
    now,
  });
  const clock = new TrustedClock(db, { memory: () => store.getMemory(), now });
  const hardLock = new HardLockManager(config, { licence, clock }, logger);
  return { store, licence, hardLock };
}

async function activated() {
  const g = gateway();
  expect(await g.licence.activate(double.issueActivationCode())).toMatchObject({ ok: true });
  return g;
}

describe('clock set back after the licence expired', () => {
  it('stays locked, and stays locked after a restart over the same database', async () => {
    const g = await activated();
    const grace = Date.parse(g.store.getEnvelope()!.payload.grace_until);

    // The gateway sees the licence run out: hard lock for expiry, watermark at the cap.
    nowMs = grace + 1;
    expect(g.licence.evaluate().state).toBe('EXPIRED');
    expect(await g.hardLock.forceRefresh()).toMatchObject({
      isLocked: true,
      reasonCode: 'ENTITLEMENT_EXPIRED',
    });
    expect(g.store.getMemory().highestNow).toBe(new Date(grace + 1).toISOString());

    // The device clock goes back a day before the end of grace: it must not revive the licence.
    nowMs = grace - DAY;
    expect(g.licence.evaluate()).toMatchObject({ state: 'INVALID', reason: 'clock_rollback' });
    expect(await g.hardLock.forceRefresh()).toMatchObject({
      isLocked: true,
      reasonCode: 'CLOCK_TAMPER_SUSPECTED',
    });

    // Restart: a new manager over the same file reads the persisted watermark.
    const restarted = gateway();
    expect(restarted.licence.evaluate()).toMatchObject({
      state: 'INVALID',
      reason: 'clock_rollback',
    });
    expect(await restarted.hardLock.forceRefresh()).toMatchObject({ isLocked: true });
    expect(restarted.licence.decide('orders').allowed).toBe(false);
  });
});

describe('mergeMemory and highestNow', () => {
  const base = { highestRevision: 1, maxIssuedAt: null, lastServerTime: null };

  it('keeps the later watermark whichever side carries it, and never lowers it', () => {
    const high = { ...base, highestNow: '2026-12-01T00:00:00.000Z' };
    const low = { ...base, highestNow: '2026-11-01T00:00:00.000Z' };
    expect(mergeMemory(high, low).highestNow).toBe(high.highestNow);
    expect(mergeMemory(low, high).highestNow).toBe(high.highestNow);
    expect(mergeMemory(high, base).highestNow).toBe(high.highestNow);
    expect(mergeMemory(base, high).highestNow).toBe(high.highestNow);
  });

  it('reads memory saved before the watermark existed as null', () => {
    expect(mergeMemory(base, base).highestNow).toBeNull();
  });
});

describe('LicenceStore memory writes', () => {
  const mem = (highestNow: string | null, lastServerTime: string | null = null) => ({
    highestRevision: 1,
    maxIssuedAt: null,
    lastServerTime,
    highestNow,
  });

  it('a slower writer holding an older copy cannot lower the watermark', () => {
    const store = new LicenceStore(db, dataDir);
    store.saveMemory(mem('2026-11-01T00:00:00.000Z'));
    const staleCopy = store.getMemory(); // writer B reads here ...
    store.saveMemory(mem('2026-12-01T00:00:00.000Z')); // ... writer A raises it ...
    store.saveMemory({ ...staleCopy, lastServerTime: '2026-11-02T00:00:00.000Z' }); // ... B writes
    expect(store.getMemory()).toMatchObject({
      highestNow: '2026-12-01T00:00:00.000Z',
      lastServerTime: '2026-11-02T00:00:00.000Z',
    });
  });

  it('raiseLastServerTime keeps the watermark', () => {
    const store = new LicenceStore(db, dataDir);
    store.saveMemory(mem('2026-12-01T00:00:00.000Z'));
    store.raiseLastServerTime('2026-11-02T00:00:00.000Z');
    expect(store.getMemory().highestNow).toBe('2026-12-01T00:00:00.000Z');
  });

  it('updateMemory writes the result of fn directly, so a proven lowering is possible', () => {
    const store = new LicenceStore(db, dataDir);
    store.saveMemory(mem('2026-12-01T00:00:00.000Z'));
    store.updateMemory((m) => ({ ...m, highestNow: '2026-11-15T00:00:00.000Z' }));
    expect(store.getMemory().highestNow).toBe('2026-11-15T00:00:00.000Z');
  });

  it('updateMemory holds the write lock from its read on (BEGIN IMMEDIATE)', () => {
    const store = new LicenceStore(db, dataDir);
    const other = new Database(dbFile, { timeout: 1 });
    try {
      let busy = '';
      store.updateMemory((m) => {
        try {
          other.exec('BEGIN IMMEDIATE');
          other.exec('ROLLBACK');
        } catch (err: any) {
          busy = String(err?.code);
        }
        return m;
      });
      expect(busy).toBe('SQLITE_BUSY');
    } finally {
      other.close();
    }
  });

  it('a failure inside updateMemory rolls back and leaves the stored memory as it was', () => {
    const store = new LicenceStore(db, dataDir);
    store.saveMemory(mem('2026-12-01T00:00:00.000Z'));
    expect(() =>
      store.updateMemory(() => {
        throw new Error('boom');
      })
    ).toThrow('boom');
    expect(store.getMemory().highestNow).toBe('2026-12-01T00:00:00.000Z');
  });
});

describe('memory stored before the watermark existed', () => {
  it('loads, evaluates as VALID and gets a watermark on the next evaluation', async () => {
    const g = await activated();
    const { highestNow: _dropped, ...legacy } = g.store.getMemory();
    db.prepare(`UPDATE installation_licence SET memory = ? WHERE id = 1`).run(
      JSON.stringify(legacy)
    );
    expect(JSON.parse(JSON.stringify(g.store.getMemory())).highestNow).toBeUndefined();

    const restarted = gateway();
    expect(restarted.licence.evaluate().state).toBe('VALID');
    expect(typeof restarted.store.getMemory().highestNow).toBe('string');
  });
});

describe('expired trusted key set (expired_keyset)', () => {
  it('is an alarm and a lock, not a verdict on the stored licence, and the alarm is throttled', async () => {
    const g = await activated();
    const expiredRoot = { ...double.rootKeySet(), expires_at: new Date(nowMs - DAY).toISOString() };
    const restarted = gateway(expiredRoot);

    expect(restarted.licence.evaluate()).toMatchObject({
      state: 'INVALID',
      reason: 'expired_keyset',
    });
    restarted.licence.evaluate();
    restarted.licence.evaluate();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(await restarted.hardLock.forceRefresh()).toMatchObject({ isLocked: true });
    // The licence itself is untouched: nothing was dropped or marked revoked.
    expect(restarted.store.getEnvelope()).toEqual(g.store.getEnvelope());
    expect(restarted.licence.evaluate().revoked).toBe(false);
  });
});
