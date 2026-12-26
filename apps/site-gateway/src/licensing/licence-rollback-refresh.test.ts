import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { ParentDouble } from '../test-support/parent-double.js';
import { HardLockManager } from '../components/hard-lock.js';
import type { Config } from '../config/index.js';
import { LicenceStore } from './licence-store.js';
import { LicenceClient } from './licence-client.js';
import { DEFAULT_LICENCE_INTERVAL_MS, LicenceManager } from './licence-manager.js';
import { TrustedClock } from './trusted-clock.js';

/**
 * After a clock rollback the Centralni admin re-signs a licence only on a GET /v1/license (the
 * heartbeat never announces a new revision), so while the rollback lock is on the gateway must
 * GET on every heartbeat cycle instead of waiting for the normal interval. Everything outside
 * the lock keeps the normal cadence (DEFAULT_LICENCE_INTERVAL_MS, 10 minutes).
 */

const MIN = 60 * 1000;
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

let dataDir: string;
let db: Database.Database;
let double: ParentDouble;
/** The true time. */
let realMs: number;
/** What the gateway's own clock says (set back in the rollback scenarios). */
let gwMs: number;
/** Every request the gateway tried, offline ones included. */
let attempts: string[];
/** When on, a GET /v1/license makes the parent sign a NEW revision at the true time first. */
let resignOnGet: boolean;
/** How long a GET /v1/license takes: the clock moves on while the gateway waits for the answer. */
let getTakesMs: number;

const gwNow = () => new Date(gwMs);
const licenceGets = () => attempts.filter((a) => a === 'GET /v1/license').length;
const heartbeats = () => attempts.filter((a) => a === 'POST /v1/heartbeat').length;

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'licence-rollback-'));
  db = new Database(path.join(dataDir, 'site-gateway.db'));
  runMigrations(db);
  realMs = Date.parse('2026-10-13T10:00:00.000Z');
  gwMs = realMs;
  attempts = [];
  resignOnGet = false;
  getTakesMs = 0;
  double = new ParentDouble(new Date(realMs));
  // The parent checks request timestamps against the gateway clock, so a set-back clock is not
  // refused as skew; its serverTime and a re-signed issued_at are the true time (see below).
  double.now = gwNow;
});
afterEach(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const fetchImpl = (async (input: any, init?: any) => {
  const url = new URL(String(input));
  const method = String(init?.method ?? 'GET').toUpperCase();
  attempts.push(`${method} ${url.pathname}`);
  if (method === 'GET' && url.pathname === '/v1/license' && resignOnGet && !double.offline) {
    const keep = double.now;
    resignOnGet = false; // once: the real parent re-signs only a licence older than an hour
    double.now = () => new Date(realMs); // a new revision, issued at the true time
    try {
      double.reissue();
    } finally {
      double.now = keep;
    }
  }
  const answer = await double.fetch(input, init);
  if (method === 'GET' && url.pathname === '/v1/license') {
    realMs += getTakesMs;
    gwMs += getTakesMs;
  }
  return answer;
}) as typeof fetch;

function gateway(opts: { client?: boolean } = {}) {
  const store = new LicenceStore(db, dataDir);
  const client =
    opts.client === false
      ? null
      : new LicenceClient({ baseUrl: double.baseUrl, fetchImpl, now: gwNow });
  const licence = new LicenceManager({
    store,
    client,
    rootKeySet: double.rootKeySet(),
    logger,
    version: '1.4.0',
    now: gwNow,
  });
  const clock = new TrustedClock(db, { memory: () => store.getMemory(), now: gwNow });
  const hardLock = new HardLockManager({} as Config, { licence, clock }, logger);
  return { store, licence, hardLock };
}

async function activated() {
  const g = gateway();
  const outcome = await g.licence.activate(double.issueActivationCode());
  expect(outcome).toMatchObject({ ok: true });
  attempts = []; // count from the first cycle after activation
  return g;
}

/** Moves true time on by `minutes` and sets the gateway clock `behindMinutes` behind it. */
function tick(minutes: number, behindMinutes = 0) {
  realMs += minutes * MIN;
  gwMs = realMs - behindMinutes * MIN;
  double.serverTimeOverride = new Date(realMs).toISOString();
}

describe('rollback lock: the licence is pulled on every heartbeat cycle', () => {
  it('GETs on the very next heartbeat although the heartbeat announces no new revision', async () => {
    const g = await activated();
    resignOnGet = true;
    tick(5, 30); // 30 minutes behind the server time the gateway saw at activation

    await g.licence.heartbeat();

    expect(heartbeats()).toBe(1);
    expect(licenceGets()).toBe(1);
    expect(g.licence.evaluate()).toMatchObject({ state: 'INVALID', reason: 'clock_rollback' });
    expect(await g.hardLock.forceRefresh()).toMatchObject({
      isLocked: true,
      reasonCode: 'CLOCK_TAMPER_SUSPECTED',
    });
  });

  it('never accepts the re-signed licence while the clock is still wrong, and takes it once it is right', async () => {
    const g = await activated();
    resignOnGet = true;
    tick(5, 30);
    await g.licence.heartbeat(); // GET: the parent signs revision 2, issued at the true time
    // The verifier refuses it (still clock_rollback), so revision 1 stays and the lock holds.
    expect(g.store.getEnvelope()?.payload.revision).toBe(1);
    expect(g.licence.evaluate().reason).toBe('clock_rollback');
    expect(g.licence.evaluate().lastRefreshError).toMatch(/nije prošla proveru/);

    tick(5, 0); // the operator fixes the clock
    await g.licence.heartbeat(); // the heartbeat now announces revision 2
    expect(g.store.getEnvelope()?.payload.revision).toBe(2);
    expect(g.licence.evaluate().state).toBe('VALID');
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(false);
  });

  it('asks once per cycle, every cycle, while the lock holds (no tight loop)', async () => {
    const g = await activated();
    for (let i = 1; i <= 4; i++) {
      tick(5, 30);
      await g.licence.heartbeat();
      expect(heartbeats()).toBe(i);
      expect(licenceGets()).toBe(i); // exactly one GET per heartbeat
    }
    expect(g.licence.evaluate().reason).toBe('clock_rollback');
  });

  it('a 304 each time keeps the lock, records no error and resumes the normal cadence once the clock is right', async () => {
    const g = await activated();
    for (let i = 1; i <= 3; i++) {
      tick(5, 30);
      await g.licence.heartbeat();
      expect(licenceGets()).toBe(i);
    }
    expect(double.calls.filter((c) => c.path === '/v1/license').map((c) => c.status)).toEqual([
      304, 304, 304,
    ]);
    expect(g.licence.evaluate()).toMatchObject({
      reason: 'clock_rollback',
      lastRefreshError: null,
    });

    // Clock fixed: it jumps 35 min forward on the gateway's own clock (30 back-set + 5), more than one
    // interval since the last 304, so the first corrected heartbeat asks once and the lock lifts.
    const before = licenceGets();
    tick(5, 0);
    await g.licence.heartbeat();
    expect(licenceGets()).toBe(before + 1);
    expect(g.licence.evaluate().state).toBe('VALID');
    // From there the normal cadence: 5 min after that GET nothing, one interval after it another.
    tick(5, 0);
    await g.licence.heartbeat();
    expect(licenceGets()).toBe(before + 1);
    tick(DEFAULT_LICENCE_INTERVAL_MS / 60_000 - 5, 0);
    await g.licence.heartbeat();
    expect(licenceGets()).toBe(before + 2);
  });
});

describe('outside the rollback lock the licence keeps its normal cadence', () => {
  it('GETs only when one interval has passed', async () => {
    const g = await activated();
    for (let i = 1; i <= 24; i++) {
      tick(5, 0);
      await g.licence.heartbeat();
    }
    // 24 heartbeats over two hours: one GET per interval (every second heartbeat), not one per heartbeat.
    expect(heartbeats()).toBe(24);
    expect(DEFAULT_LICENCE_INTERVAL_MS).toBe(10 * 60 * 1000); // the promise: a change reaches a till within 10 min
    expect(licenceGets()).toBe(12);
  });
});

describe('a licence GET that takes time does not push the next one to every third heartbeat', () => {
  it('with a 200 ms GET the licence is still asked on every second 5-minute heartbeat', async () => {
    const g = await activated();
    getTakesMs = 200;
    // Heartbeats start 5 minutes apart on the timer; a GET's 200 ms is spent inside its heartbeat.
    tick(5);
    await g.licence.heartbeat(); // 5 min after activation: not yet
    tick(5);
    await g.licence.heartbeat(); // 10 min: the first GET
    tick(5 - getTakesMs / MIN);
    await g.licence.heartbeat(); // 5 min later: no
    tick(5 - getTakesMs / MIN);
    await g.licence.heartbeat(); // 9 min 59.6 s after the last GET ended: still due
    expect(licenceGets()).toBe(2);
  });
});

describe('the existing guards still hold during a rollback', () => {
  it('an unreachable parent: one heartbeat attempt, no GET, the error is recorded', async () => {
    const g = await activated();
    tick(5, 30);
    double.offline = true;
    await g.licence.heartbeat();
    expect(attempts).toEqual(['POST /v1/heartbeat']);
    expect(g.licence.evaluate()).toMatchObject({
      centralAdminReachable: false,
      lastRefreshError: expect.stringMatching(/nije dostupan/),
    });
  });

  it('a revoked installation: no request at all', async () => {
    const g = await activated();
    g.store.markRevoked(gwNow().toISOString());
    tick(5, 30);
    await g.licence.heartbeat();
    expect(attempts).toEqual([]);
  });

  it('no client, or not activated: no GET', async () => {
    const noClient = gateway({ client: false });
    await noClient.licence.heartbeat();
    const fresh = gateway();
    tick(5, 30);
    await fresh.licence.heartbeat();
    expect(attempts).toEqual([]);
  });
});
