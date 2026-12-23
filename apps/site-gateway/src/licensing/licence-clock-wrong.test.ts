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
import { LicenceManager } from './licence-manager.js';
import { TrustedClock } from './trusted-clock.js';

/**
 * The Centralni admin refuses every signed request whose timestamp is more than 5 minutes off
 * its own clock with 401 request_unauthenticated, and that answer carries no serverTime, only the
 * HTTP Date header. A device whose clock is the cause must say so ("Sat uređaja nije tačan")
 * instead of a generic refusal or "nema veze"; this is a diagnosis only: nothing is signed with
 * the server time, the clock is never set, and the licence is neither altered nor locked.
 */

const MIN = 60 * 1000;
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

let dataDir: string;
let db: Database.Database;
let double: ParentDouble;
/** The Center's (true) time. */
let realMs: number;
/** What the gateway's own clock says, and what it signs with. */
let gwMs: number;
/** Set to answer the next GET /v1/license with this exact 401 instead of asking the double. */
let forced401: { body: unknown; date: string | null } | null;
let clockReads: number;
/** How many licence GETs the forced 401 answered. */
let forcedHits: number;

const gwNow = () => {
  clockReads++;
  return new Date(gwMs);
};

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'licence-clock-wrong-'));
  db = new Database(path.join(dataDir, 'site-gateway.db'));
  runMigrations(db);
  realMs = Date.parse('2026-10-13T10:00:00.000Z');
  gwMs = realMs;
  forced401 = null;
  clockReads = 0;
  forcedHits = 0;
  double = new ParentDouble(new Date(realMs));
  double.now = () => new Date(realMs);
});
afterEach(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const fetchImpl = (async (input: any, init?: any) => {
  const url = new URL(String(input));
  if (forced401 && url.pathname === '/v1/license') {
    forcedHits++;
    const { body, date } = forced401;
    return new Response(JSON.stringify(body), {
      status: 401,
      headers: { 'content-type': 'application/json', ...(date ? { date } : {}) },
    });
  }
  return double.fetch(input, init);
}) as typeof fetch;

function gateway() {
  const store = new LicenceStore(db, dataDir);
  const client = new LicenceClient({ baseUrl: double.baseUrl, fetchImpl, now: gwNow });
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
  expect(await g.licence.activate(double.issueActivationCode())).toMatchObject({ ok: true });
  return g;
}

/** The gateway clock `minutes` away from the Center's (positive = ahead). */
function skewGateway(minutes: number) {
  gwMs = realMs + minutes * MIN;
}

const CLOCK_WRONG = /Sat uređaja nije tačan/;

describe('clock-wrong diagnosis on a signature refusal', () => {
  it.each([
    ['10 minutes ahead', 10],
    ['10 minutes behind', -10],
  ])('device clock %s: status says the clock is wrong, not "nije dostupan"', async (_n, min) => {
    const g = await activated();
    skewGateway(min);
    await g.licence.heartbeat();

    expect(double.calls.at(-1)).toMatchObject({ path: '/v1/heartbeat', status: 401 });
    const snap = g.licence.evaluate();
    expect(snap.clockWrong).toBe(true);
    expect(snap.clockSkewSeconds).toBe(min * 60);
    expect(snap.lastRefreshError).toMatch(CLOCK_WRONG);
    expect(snap.lastRefreshError).toMatch(/vreme/);
    expect(snap.lastRefreshError).not.toMatch(/nije dostupan/);
    // The Center did answer: this is not an outage.
    expect(snap.centralAdminReachable).toBe(true);
  });

  it('a skew of 3 minutes (inside the 4-minute bar) keeps the generic refusal text', async () => {
    const g = await activated();
    skewGateway(10); // the Center refuses ...
    double.dateHeader = new Date(gwMs - 3 * MIN).toUTCString(); // ... but its Date says 3 min off
    await g.licence.heartbeat();
    const snap = g.licence.evaluate();
    expect(snap.clockWrong).toBe(false);
    expect(snap.clockSkewSeconds).toBeNull();
    expect(snap.lastRefreshError).not.toMatch(CLOCK_WRONG);
    expect(snap.lastRefreshError).toMatch(/potpis/);
  });

  it('a skew the Center would still accept (4:30, inside its 5-minute window) is never blamed on the clock', async () => {
    const g = await activated();
    skewGateway(10); // the Center refuses for some other reason ...
    double.dateHeader = new Date(gwMs - (4 * MIN + 30_000)).toUTCString(); // ... Date says 4:30 off
    await g.licence.heartbeat();
    const snap = g.licence.evaluate();
    expect(snap.clockWrong).toBe(false);
    expect(snap.lastRefreshError).not.toMatch(CLOCK_WRONG);
  });

  it('the bar is the Center window plus the request latency margin: 5:15 is not enough, 5:30 is', async () => {
    const g = await activated();
    skewGateway(10);
    double.dateHeader = new Date(gwMs - (5 * MIN + 15_000)).toUTCString();
    await g.licence.heartbeat();
    expect(g.licence.evaluate().clockWrong).toBe(false);
    double.dateHeader = new Date(gwMs - (5 * MIN + 30_000)).toUTCString();
    await g.licence.heartbeat();
    expect(g.licence.evaluate()).toMatchObject({ clockWrong: true, clockSkewSeconds: 330 });
  });

  it.each([
    ['no Date header', null],
    ['an unparseable Date header', 'not a date'],
  ])('%s: the generic refusal text, no clock claim', async (_n, header) => {
    const g = await activated();
    skewGateway(10);
    double.dateHeader = header;
    await g.licence.heartbeat();
    const snap = g.licence.evaluate();
    expect(snap.clockWrong).toBe(false);
    expect(snap.lastRefreshError).not.toMatch(CLOCK_WRONG);
    expect(snap.lastRefreshError).toMatch(/potpis/);
  });

  it('only request_unauthenticated counts: another 401 code with a big skew is left alone', async () => {
    const g = await activated();
    skewGateway(10);
    forced401 = {
      body: { code: 'token_expired', message: 'Isteklo.' },
      date: new Date(realMs).toUTCString(),
    };
    await g.licence.refreshLicence();
    const snap = g.licence.evaluate();
    expect(snap.clockWrong).toBe(false);
    expect(snap.lastRefreshError).not.toMatch(CLOCK_WRONG);
    expect(snap.lastRefreshError).toMatch(/token_expired/);
  });

  it('a 401 with no readable code (a proxy page) stays a plain unavailable answer', async () => {
    const g = await activated();
    skewGateway(10);
    forced401 = { body: '<html>', date: new Date(realMs).toUTCString() };
    await g.licence.refreshLicence();
    const snap = g.licence.evaluate();
    expect(snap.clockWrong).toBe(false);
    expect(snap.lastRefreshError).toMatch(/HTTP 401/);
  });

  it('a refusal on the licence GET is diagnosed the same way (shared client path)', async () => {
    const g = await activated();
    skewGateway(10);
    await g.licence.refreshLicence();
    expect(double.calls.at(-1)).toMatchObject({ path: '/v1/license', status: 401 });
    expect(g.licence.evaluate()).toMatchObject({ clockWrong: true, clockSkewSeconds: 600 });
  });

  it('inside the clock-rollback lock the every-cycle licence pull is refused for skew: diagnosed, lock unchanged', async () => {
    const g = await activated();
    // The rollback scenario of licence-rollback-refresh.test.ts: the Center accepts the gateway's
    // signatures (its checking clock follows the gateway), serverTime is the true time.
    realMs += 5 * MIN;
    gwMs = realMs - 30 * MIN;
    double.now = () => new Date(gwMs);
    double.serverTimeOverride = new Date(realMs).toISOString();
    // Only the licence GET is refused, with a Date 30 minutes ahead of the gateway clock.
    forced401 = {
      body: { code: 'request_unauthenticated', message: 'x' },
      date: new Date(realMs).toUTCString(),
    };

    await g.licence.heartbeat(); // heartbeat succeeds, the rollback lock pulls the licence at once

    expect(forcedHits).toBe(1); // the pull really happened in this very cycle
    const snap = g.licence.evaluate();
    expect(snap).toMatchObject({ state: 'INVALID', reason: 'clock_rollback' }); // the lock is on
    expect(snap).toMatchObject({ clockWrong: true, clockSkewSeconds: -1800 });
    expect(snap.lastRefreshError).toMatch(CLOCK_WRONG);
    expect(await g.hardLock.forceRefresh()).toMatchObject({ reasonCode: 'CLOCK_TAMPER_SUSPECTED' });
  });
});

describe('the flag is a diagnosis only', () => {
  it('clears on the next successful call', async () => {
    const g = await activated();
    skewGateway(10);
    await g.licence.heartbeat();
    expect(g.licence.evaluate().clockWrong).toBe(true);

    skewGateway(0); // the operator fixed the clock
    await g.licence.heartbeat();
    const snap = g.licence.evaluate();
    expect(snap.clockWrong).toBe(false);
    expect(snap.clockSkewSeconds).toBeNull();
    expect(snap.lastRefreshError).toBeNull();
  });

  it('clears when a later refusal shows only a small skew', async () => {
    const g = await activated();
    skewGateway(10);
    await g.licence.heartbeat();
    expect(g.licence.evaluate().clockWrong).toBe(true);
    double.dateHeader = new Date(gwMs - MIN).toUTCString();
    await g.licence.heartbeat();
    expect(g.licence.evaluate().clockWrong).toBe(false);
  });

  it('does not touch the licence, lock it, or change the clock the requests are signed with', async () => {
    const g = await activated();
    const before = {
      envelope: g.store.getEnvelope(),
      record: { ...g.store.getRecord() },
      eval: g.licence.evaluate(),
    };
    skewGateway(10);
    const signedAt = gwMs;
    await g.licence.heartbeat();
    await g.licence.heartbeat(); // still refused: it is still signed with the device's own time

    expect(double.calls.filter((c) => c.status === 401)).toHaveLength(2);
    expect(gwMs).toBe(signedAt); // the gateway never moved its own clock
    expect(g.store.getEnvelope()).toEqual(before.envelope);
    const after = g.store.getRecord();
    expect(after.revokedAt).toBeNull();
    expect(after.installationId).toBe(before.record.installationId);
    const snap = g.licence.evaluate();
    expect(snap.state).toBe(before.eval.state);
    expect(snap.revision).toBe(before.eval.revision);
    expect(snap.revoked).toBe(false);
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(false);
    expect(clockReads).toBeGreaterThan(0);
    // A skew refusal is not a revocation verdict: no count towards the lock, nothing stored.
    expect(g.store.getRevocationVerdicts()).toBeNull();
  });

  it('a real revocation verdict is still counted (so the "no count on skew" check above bites)', async () => {
    const g = await activated();
    double.revoke(g.store.getInstallationId()!);
    await g.licence.heartbeat();
    expect(g.store.getRevocationVerdicts()).toMatchObject({ count: 1 });
    expect(g.licence.evaluate()).toMatchObject({ clockWrong: false, revoked: false });
  });

  it('a successful licence GET clears the flag by itself, without a heartbeat', async () => {
    const g = await activated();
    skewGateway(10);
    await g.licence.heartbeat();
    expect(g.licence.evaluate().clockWrong).toBe(true);
    skewGateway(0);
    await g.licence.refreshLicence();
    expect(double.calls.at(-1)).toMatchObject({ path: '/v1/license', status: 304 });
    expect(g.licence.evaluate()).toMatchObject({ clockWrong: false, clockSkewSeconds: null });
  });

  it('a revoked installation never reports a stale clock diagnosis', async () => {
    const g = await activated();
    skewGateway(10);
    await g.licence.heartbeat();
    expect(g.licence.evaluate().clockWrong).toBe(true);
    g.store.markRevoked(gwNow().toISOString());
    expect(g.licence.evaluate()).toMatchObject({ revoked: true, clockWrong: false });
  });
});
