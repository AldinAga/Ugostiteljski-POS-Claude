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
function gateway(rootKeySet = double.rootKeySet(), heartbeatIntervalMs?: number) {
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
    heartbeatIntervalMs,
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

describe('a clock that was set ahead and then corrected', () => {
  it('is unlocked by a newer licence revision (issued_at above maxIssuedAt)', async () => {
    const g = await activated();
    const t0 = nowMs;

    // Clock set 20 days ahead: the watermark follows it.
    nowMs = t0 + 20 * DAY;
    expect(g.licence.evaluate().state).toBe('VALID');
    expect(g.store.getMemory().highestNow).toBe(new Date(t0 + 20 * DAY).toISOString());

    // Corrected a day after activation: locked by the watermark, as it should be.
    nowMs = t0 + DAY;
    expect(g.licence.evaluate()).toMatchObject({ state: 'INVALID', reason: 'clock_rollback' });

    // Centralni admin issues a newer revision; the kit lowers the watermark for it, so must we.
    double.reissue();
    await g.licence.refreshLicence();
    expect(g.licence.evaluate().state).toBe('VALID');
    expect(g.store.getMemory().highestNow).toBe(new Date(t0 + DAY).toISOString());
    expect(await g.hardLock.forceRefresh()).toMatchObject({ isLocked: false });
  });

  it('applyEnvelope: a licence issued after everything seen unlocks, one issued at the same time does not', async () => {
    const g = await activated();
    const installationId = g.store.getInstallationId()!;
    const t0 = nowMs;
    nowMs = t0 + 20 * DAY;
    g.licence.evaluate();
    nowMs = t0 + DAY;
    expect(await g.hardLock.forceRefresh()).toMatchObject({
      isLocked: true,
      reasonCode: 'CLOCK_TAMPER_SUSPECTED',
    });

    // Control: a higher revision signed at the very time of the stored one (issued_at == maxIssuedAt)
    // does not end the watermark: the kit still reads it as a clock set back, so it is refused
    // and the stored licence stays.
    nowMs = t0;
    const same = double.signFor(installationId, {}, 2);
    nowMs = t0 + DAY;
    expect(await g.licence.applyEnvelope(same)).toBe('invalid');
    expect(g.store.getEnvelope()!.payload.revision).toBe(1);
    expect(g.licence.evaluate()).toMatchObject({ state: 'INVALID', reason: 'clock_rollback' });
    expect(await g.hardLock.forceRefresh()).toMatchObject({
      isLocked: true,
      reasonCode: 'CLOCK_TAMPER_SUSPECTED',
    });

    // A licence issued after everything seen before, through the same apply path the heartbeat uses.
    const newer = double.signFor(installationId, {}, 3);
    expect(await g.licence.applyEnvelope(newer)).toBe('applied');
    expect(g.licence.evaluate().state).toBe('VALID');
    expect(g.store.getMemory().highestNow).toBe(new Date(t0 + DAY).toISOString());
    expect(await g.hardLock.forceRefresh()).toMatchObject({ isLocked: false });
  });

  it('the lock text says a new licence needs an internet connection to be fetched', async () => {
    const g = await activated();
    const t0 = nowMs;
    nowMs = t0 + 20 * DAY;
    g.licence.evaluate();
    nowMs = t0 + DAY;
    const state = await g.hardLock.forceRefresh();
    expect(state.reasonCode).toBe('CLOCK_TAMPER_SUSPECTED');
    // The till can only get the new licence from Centralni admin, so it has to be online.
    expect(state.reason).toMatch(/internet/i);
    expect(state.reason).toMatch(/novu licencu/);
    expect(state.reason).toMatch(/podršci/);
  });

  // saveLicence is the real caller of mergeMemory on the licence path. The re-apply test below is
  // refused by the evaluation before it gets there, so it cannot prove the merge; these two do.
  it('saveLicence never lowers the watermark for the same licence', async () => {
    const g = await activated();
    const t0 = nowMs;
    nowMs = t0 + 20 * DAY;
    g.licence.evaluate();
    const high = new Date(t0 + 20 * DAY).toISOString();
    const stored = g.store.getMemory();
    expect(stored.highestNow).toBe(high);
    expect(stored.maxIssuedAt).not.toBeNull();

    g.store.saveLicence(g.store.getEnvelope()!, {
      ...stored,
      highestNow: new Date(t0 + DAY).toISOString(),
    });
    expect(g.store.getMemory().highestNow).toBe(high);
  });

  it('saveLicence gives the watermark to the side with the later maxIssuedAt, in both directions', async () => {
    const g = await activated();
    const t0 = nowMs;
    nowMs = t0 + 20 * DAY;
    g.licence.evaluate();
    const high = new Date(t0 + 20 * DAY).toISOString();
    const low = new Date(t0 + DAY).toISOString();
    const older = g.store.getMemory();
    const newerIssuedAt = new Date(Date.parse(older.maxIssuedAt!) + DAY).toISOString();

    // A newer licence arrives with its own, lower watermark: that one wins.
    g.store.saveLicence(g.store.getEnvelope()!, {
      ...older,
      maxIssuedAt: newerIssuedAt,
      highestNow: low,
    });
    expect(g.store.getMemory()).toMatchObject({ maxIssuedAt: newerIssuedAt, highestNow: low });

    // A slower writer still holding the older licence's memory cannot put the high one back.
    g.store.saveLicence(g.store.getEnvelope()!, { ...older, highestNow: high });
    expect(g.store.getMemory()).toMatchObject({ maxIssuedAt: newerIssuedAt, highestNow: low });
  });

  it('is not unlocked by re-applying the licence it already holds', async () => {
    const g = await activated();
    const t0 = nowMs;
    nowMs = t0 + 20 * DAY;
    g.licence.evaluate();
    nowMs = t0 + DAY;
    await g.licence.applyEnvelope(g.store.getEnvelope());
    expect(g.licence.evaluate()).toMatchObject({ state: 'INVALID', reason: 'clock_rollback' });
    expect(g.store.getMemory().highestNow).toBe(new Date(t0 + 20 * DAY).toISOString());
  });
});

describe('mergeMemory and highestNow', () => {
  it('takes the incoming watermark when the incoming memory has a newer licence, and only then', () => {
    const at = (maxIssuedAt: string | null, highestNow: string | null) => ({
      highestRevision: 1,
      maxIssuedAt,
      lastServerTime: null,
      highestNow,
    });
    const old = '2026-10-01T00:00:00.000Z';
    const newer = '2026-10-02T00:00:00.000Z';
    const high = '2026-12-01T00:00:00.000Z';
    const low = '2026-10-05T00:00:00.000Z';
    // Newer licence on the incoming side: its (lower) watermark replaces the stored one.
    expect(mergeMemory(at(old, high), at(newer, low)).highestNow).toBe(low);
    // Newer licence already stored, stale writer with the old licence: the stored one stays.
    expect(mergeMemory(at(newer, low), at(old, high)).highestNow).toBe(low);
    // Same licence: max, either way round.
    expect(mergeMemory(at(old, high), at(old, low)).highestNow).toBe(high);
    expect(mergeMemory(at(old, low), at(old, high)).highestNow).toBe(high);
  });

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

  const expiredRoot = () => ({
    ...double.rootKeySet(),
    expires_at: new Date(nowMs - DAY).toISOString(),
  });

  it('a newer licence arriving under an expired set fetches the keys and is applied', async () => {
    await activated();
    const restarted = gateway(expiredRoot());
    double.rotateKey();
    double.reissue();
    await restarted.licence.refreshLicence();
    expect(restarted.store.getEnvelope()!.payload.revision).toBe(2);
    expect(restarted.licence.evaluate().state).toBe('VALID');
  });

  it('the next tick fetches the keys at once, not at the hourly sync', async () => {
    await activated();
    const restarted = gateway(expiredRoot());
    double.rotateKey();
    (restarted.licence as any).lastKeySyncAt = nowMs; // the hourly sync is not due
    restarted.licence.start();
    try {
      await vi.waitFor(() => {
        expect(double.calls.some((c) => c.path === '/v1/keys')).toBe(true);
        expect(restarted.licence.evaluate().state).toBe('VALID');
      });
    } finally {
      restarted.licence.stop();
    }
  });
});

describe('key chain walk', () => {
  it('does not stop at a set that has expired by now: root, B (expired), C all chain', async () => {
    await activated();
    const restarted = gateway();
    double.rotateKey({ expiresAt: new Date(nowMs + 60 * 60 * 1000) }); // B
    nowMs += 2 * 60 * 60 * 1000; // B's own end has passed
    double.rotateKey(); // C, no end
    double.reissue(); // signed by C
    await restarted.licence.refreshLicence();
    expect(restarted.store.getEnvelope()!.payload.revision).toBe(2);
    expect(restarted.store.getKeySet()!.issued_at).toBe(
      double.latestKeySetEnvelope().payload.issued_at
    );
    expect(restarted.licence.evaluate().state).toBe('VALID');
  });
});

describe('the refresh tick', () => {
  it('still sends the heartbeat when the local evaluation fails (SQLITE_BUSY)', async () => {
    const g = await activated();
    double.calls.length = 0;
    vi.spyOn(g.licence as any, 'runEvaluation').mockImplementation(() => {
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    });
    g.licence.start();
    try {
      await vi.waitFor(() => {
        expect(double.calls.some((c) => c.path === '/v1/heartbeat')).toBe(true);
      });
    } finally {
      g.licence.stop();
    }
  });

  it('still sends the heartbeat when the key sync throws, and the next tick runs normally', async () => {
    await activated();
    const g = gateway(double.rootKeySet(), 400);
    double.calls.length = 0;
    logger.warn.mockClear();
    const sync = vi
      .spyOn(g.licence, 'syncKeys')
      .mockRejectedValueOnce(
        Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
      );
    const heartbeats = () => double.calls.filter((c) => c.path === '/v1/heartbeat').length;
    g.licence.start();
    try {
      // The first tick's sync is due (never ran) and throws. Its own heartbeat must still go out,
      // well before the second tick (400 ms); the second tick then sends another one.
      await vi.waitFor(() => expect(heartbeats()).toBe(1), { timeout: 250 });
      expect(sync).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(heartbeats()).toBeGreaterThanOrEqual(2), { timeout: 2000 });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ err: expect.objectContaining({ code: 'SQLITE_BUSY' }) }),
        expect.stringMatching(/key sync/i)
      );
    } finally {
      g.licence.stop();
    }
  });
});
