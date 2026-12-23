import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { inFlightWork } from '../core/in-flight.js';
import { ParentDouble, type LicenceTerms } from '../test-support/parent-double.js';
import { HardLockManager, hardLockAllowlist, installHardLock } from '../components/hard-lock.js';
import { judgeKdsLicence } from '../components/kds/kds-licence-gate.js';
import { registerHealthRoutes } from '../api/health.js';
import type { Config } from '../config/index.js';
import { LicenceStore } from './licence-store.js';
import { LicenceClient } from './licence-client.js';
import { LicenceManager } from './licence-manager.js';
import { TrustedClock } from './trusted-clock.js';

/**
 * The whole offline-first life of one licence, in one continuous story per test, the way a
 * restaurant lives it: activation, normal days, the WAN goes down for days, the licence passes
 * valid_until into grace and then past grace_until (hard lock, plain expiry), the line comes back
 * and the renewed licence is accepted WITHOUT a restart and survives one.
 *
 * What is real: the licence and key sets are signed with the kit (ParentDouble, pinned root,
 * @platform/licensing), every signed request is verified, the database is a SQLite FILE that
 * "restart" closes and reopens, and the process timers are the production ones (licence.start()).
 * What is faked: only the clock (vi fake Date, performance and setInterval, so one hour of the
 * story costs milliseconds; nothing sleeps) and the network (the double answers or throws).
 * The till is asked over real HTTP (Fastify inject) through the production hard-lock hooks.
 *
 * The licence in the story: valid_until = 72 h after the line went down, grace_until = 96 h after.
 * The gateway has no offline window of its own; the only clock a licence carries is valid_until
 * and grace_until, so those are what the story crosses.
 */

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
const config = {} as Config;

const T0 = Date.parse('2026-10-13T08:00:00.000Z'); // activation
const LOSS = T0 + 2 * HOUR; // the line goes down
const hoursAfterLoss = (h: number) => LOSS + h * HOUR;
const STORY_TERMS: Partial<LicenceTerms> = {
  validUntil: new Date(hoursAfterLoss(72)),
  graceUntil: new Date(hoursAfterLoss(96)),
};

interface Gw {
  store: LicenceStore;
  licence: LicenceManager;
  hardLock: HardLockManager;
  app: FastifyInstance;
}

let dataDir: string;
let db: Database.Database;
let double: ParentDouble;
let gw: Gw;
/** Every request the gateway tried, offline ones included. */
let attempts: string[];
/** When set, a GET /v1/license is answered with this licence instead of the parent's. */
let replay: unknown | null;
const timeline: Array<Record<string, unknown>> = [];

const clock = () => new Date();

const fetchImpl = (async (input: any, init?: any) => {
  const url = new URL(String(input));
  const method = String(init?.method ?? 'GET').toUpperCase();
  attempts.push(`${method} ${url.pathname}`);
  if (replay && method === 'GET' && url.pathname === '/v1/license' && !double.offline) {
    return new Response(JSON.stringify(replay), {
      status: 200,
      headers: { 'content-type': 'application/json', etag: '"1"' },
    });
  }
  return double.fetch(input, init);
}) as typeof fetch;

function openDb(): Database.Database {
  const opened = new Database(path.join(dataDir, 'site-gateway.db'));
  runMigrations(opened);
  return opened;
}

async function boot(): Promise<Gw> {
  const store = new LicenceStore(db, dataDir);
  const client = new LicenceClient({ baseUrl: double.baseUrl, fetchImpl, now: clock });
  const licence = new LicenceManager({
    store,
    client,
    rootKeySet: double.rootKeySet(),
    logger,
    version: '1.4.0',
    safeModeAllowed: hardLockAllowlist(config),
    now: clock,
  });
  const trusted = new TrustedClock(db, { memory: () => store.getMemory(), now: clock });
  const hardLock = new HardLockManager(config, { licence, clock: trusted, db }, logger);
  const app = Fastify();
  installHardLock(app, hardLock);
  registerHealthRoutes(app, config, hardLock, { getSiteId: () => 'site-1' } as any);
  app.post('/api/orders', async () => ({ ok: true }));
  app.post('/orders/:id/payments', async () => ({ ok: true }));
  app.get('/api/menu', async () => ({ ok: true }));
  app.patch('/api/backend/kds/items/:id/bump', async () => ({ ok: true }));
  await app.ready();
  return { store, licence, hardLock, app };
}

async function shutdown(): Promise<void> {
  gw.licence.stop();
  await inFlightWork.settled();
  await gw.app.close();
  db.close();
}

/** A process restart: everything in memory is gone, only the SQLite file and the key file stay. */
async function restart(): Promise<void> {
  await shutdown();
  db = openDb();
  gw = await boot();
}

/** Moves the fake clock on; the production heartbeat timer fires on the way. */
async function advance(ms: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  await inFlightWork.settled();
}
const advanceTo = (ms: number) => advance(ms - Date.now());

/** A fresh world: activated on the story's licence, heartbeat timer running, line up. */
async function world(terms: Partial<LicenceTerms> = STORY_TERMS): Promise<void> {
  vi.useFakeTimers({
    now: T0,
    toFake: ['Date', 'performance', 'setInterval', 'clearInterval'],
  });
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'licence-lifecycle-'));
  db = openDb();
  attempts = [];
  replay = null;
  double = new ParentDouble(new Date(T0));
  double.now = clock;
  double.announceRevision = false; // the real Center announces nothing in the heartbeat
  Object.assign(double.terms, terms);
  gw = await boot();
  const outcome = await gw.licence.activate(double.issueActivationCode());
  expect(outcome).toMatchObject({ ok: true });
  gw.licence.start();
  await advance(0);
}

/** Heartbeat, licence and key requests made since the last call, then reset. */
function takeCounts() {
  const c = {
    heartbeats: attempts.filter((a) => a === 'POST /v1/heartbeat').length,
    licenceGets: attempts.filter((a) => a === 'GET /v1/license').length,
    total: attempts.length,
  };
  attempts = [];
  return c;
}

/** What the till and the status screen see right now, over HTTP, with no forced refresh. */
async function probe() {
  const post = (url: string) => gw.app.inject({ method: 'POST', url, payload: {} });
  const write = await post('/api/orders');
  const pay = await post('/orders/o-1/payments');
  const read = await gw.app.inject({ method: 'GET', url: '/api/menu' });
  const bump = await gw.app.inject({
    method: 'PATCH',
    url: '/api/backend/kds/items/i-1/bump',
    payload: {},
  });
  const status = (await gw.app.inject({ method: 'GET', url: '/hard-lock/status' })).json();
  const state = await gw.hardLock.getHardLockState();
  return {
    state: status.licence.state as string,
    revision: status.licence.revision as number,
    reachable: status.licence.centralAdminReachable as boolean | null,
    error: status.licence.lastRefreshError as string | null,
    contactAt: status.licence.lastContactAt as string | null,
    locked: status.isLocked as boolean,
    reasonCode: status.reasonCode as string,
    reason: status.reason as string,
    plainExpiry: state.plainExpiry,
    lockedAt: state.lockedAt,
    write: write.statusCode,
    writeBody: write.statusCode === 423 ? write.json() : null,
    pay: pay.statusCode,
    read: read.statusCode,
    bump: bump.statusCode,
  };
}
type Probe = Awaited<ReturnType<typeof probe>>;

function note(phase: string, p: Probe): void {
  timeline.push({
    phase,
    at: new Date(Date.now()).toISOString(),
    afterLossH: (Date.now() - LOSS) / HOUR,
    state: p.state,
    locked: p.locked,
    reasonCode: p.reasonCode,
    plainExpiry: p.plainExpiry ?? null,
    newOrder: p.write,
    payment: p.pay,
    read: p.read,
  });
}

/** Steps a minute at a time; returns the minutes until the till is unlocked (null = never). */
async function minutesUntilUnlocked(maxMinutes: number): Promise<number | null> {
  for (let m = 1; m <= maxMinutes; m++) {
    await advance(MIN);
    if (!(await gw.hardLock.getHardLockState()).isLocked) return m;
  }
  return null;
}

const renewal = () => ({
  validUntil: new Date(Date.now() + 30 * DAY),
  graceUntil: new Date(Date.now() + 37 * DAY),
});

const UNREACHABLE = /nije dostupan/;
const LONG = { timeout: 120_000 };

beforeEach(() => {
  timeline.length = 0;
});
afterEach(async () => {
  gw.licence.stop();
  await inFlightWork.settled();
  await gw.app.close().catch(() => undefined);
  db.close();
  vi.useRealTimers();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('licence lifecycle, offline first: activation to renewal in one story', () => {
  it(
    'activates, runs, loses the line for 96 h, goes through grace into expiry, renews without a restart and keeps it across one',
    LONG,
    async () => {
      await world();

      // (1) ACTIVATION: a real signed licence, chained from the pinned root, for this installation.
      const envelope = gw.store.getEnvelope()!;
      expect(envelope.payload.installation_id).toBe(gw.store.getInstallationId());
      expect(envelope.payload).toMatchObject({ revision: 1, subscription_status: 'active' });
      expect(gw.licence.evaluate()).toMatchObject({
        state: 'VALID',
        revision: 1,
        validUntil: new Date(hoursAfterLoss(72)).toISOString(),
        graceUntil: new Date(hoursAfterLoss(96)).toISOString(),
      });

      // (2) NORMAL OPERATION for two hours: heartbeats succeed, nothing is locked, the till works.
      await advanceTo(LOSS);
      const normal = await probe();
      note('normal operation', normal);
      expect(normal).toMatchObject({
        state: 'VALID',
        reachable: true,
        error: null,
        locked: false,
        reasonCode: 'OK',
        write: 200,
        pay: 200,
        read: 200,
        bump: 200,
      });
      expect(gw.licence.decide('orders')).toEqual({ allowed: true, reason: 'ok' });
      // 5-minute heartbeat: 24 in two hours (+1 for the immediate first tick), the licence GET hourly.
      const warm = takeCounts();
      expect(warm.heartbeats).toBeGreaterThanOrEqual(24);
      expect(warm.heartbeats).toBeLessThanOrEqual(26);
      expect(warm.licenceGets).toBe(2);

      // (3) CONNECTION LOSS: 72 hours, hour by hour. Nothing may break or lock because the parent
      // is silent while valid_until has not passed; the heartbeat retries on its 5-minute rhythm.
      double.offline = true;
      for (let h = 1; h <= 72; h++) {
        await advanceTo(hoursAfterLoss(h));
        const p = await probe();
        const c = takeCounts();
        const label = `hour ${h} of the outage`;
        expect(p, label).toMatchObject({
          state: 'VALID',
          revision: 1,
          reachable: false,
          locked: false,
          reasonCode: 'OK',
          plainExpiry: false,
          write: 200,
          pay: 200,
          read: 200,
          bump: 200,
        });
        expect(p.error, label).toMatch(UNREACHABLE);
        expect(p.reason, label).toBe('OK');
        // No tight loop: one heartbeat per 5 minutes (12 an hour) and the hourly key sync; no licence
        // GET is even tried while the heartbeat itself cannot get through.
        expect(c.heartbeats, label).toBeGreaterThanOrEqual(11);
        expect(c.heartbeats, label).toBeLessThanOrEqual(13);
        expect(c.licenceGets, label).toBe(0);
        expect(c.total, label).toBeLessThanOrEqual(14);
        // The last successful contact is the moment the line went down, and does not move.
        expect(Date.parse(p.contactAt!), label).toBeLessThanOrEqual(LOSS);
        expect(Date.parse(p.contactAt!), label).toBeGreaterThanOrEqual(LOSS - 5 * MIN);
        if ([1, 24, 48, 72].includes(h)) note(`outage, valid licence (h ${h})`, p);
      }
      // valid_until is the boundary instant itself: still VALID, not yet GRACE.
      expect(gw.licence.evaluate().state).toBe('VALID');
      expect(gw.licence.decide('kds')).toEqual({ allowed: true, reason: 'ok' });
      expect(judgeKdsLicence(await gw.hardLock.getHardLockState(), { kind: 'read' })).toEqual({
        allow: true,
        licenceLock: null,
      });

      // (4) GRACE: valid_until passed. Same weekend, same till, a banner text, no lock.
      for (let h = 73; h <= 96; h++) {
        await advanceTo(hoursAfterLoss(h));
        const p = await probe();
        const c = takeCounts();
        const label = `hour ${h} of the outage (grace)`;
        expect(p, label).toMatchObject({
          state: 'GRACE',
          reachable: false,
          locked: false,
          reasonCode: 'OK',
          write: 200,
          pay: 200,
          read: 200,
          bump: 200,
        });
        expect(p.reason, label).toMatch(/^Licenca je istekla .*; rad je dozvoljen do /);
        expect(c.heartbeats, label).toBeGreaterThanOrEqual(11);
        expect(c.heartbeats, label).toBeLessThanOrEqual(13);
        expect(c.licenceGets, label).toBe(0);
        if ([73, 96].includes(h)) note(`outage, GRACE (h ${h})`, p);
      }
      expect(gw.licence.decide('orders')).toEqual({ allowed: true, reason: 'grace' });
      expect(gw.licence.decide('kds')).toEqual({ allowed: true, reason: 'grace' });
      expect(judgeKdsLicence(await gw.hardLock.getHardLockState(), { kind: 'read' })).toEqual({
        allow: true,
        licenceLock: null,
      });

      // (5) EXPIRY: grace_until passed (the boundary instant above was still GRACE).
      await advance(5 * MIN);
      const expired = await probe();
      note('EXPIRED, hard lock (h 96+5min)', expired);
      expect(expired).toMatchObject({
        state: 'EXPIRED',
        reachable: false,
        locked: true,
        reasonCode: 'ENTITLEMENT_EXPIRED',
        plainExpiry: true,
        reason: 'Licenca je istekla. Obnovite pretplatu u Centralnom adminu.',
        // The lock is dated by the licence itself, not by when somebody first asked.
        lockedAt: new Date(hoursAfterLoss(96)).toISOString(),
        write: 423,
        pay: 200, // closing an open bill stays allowed
        read: 200, // a plain expiry keeps reads open
        bump: 200, // the kitchen may finish an item that exists
      });
      expect(expired.writeBody).toMatchObject({
        error: 'Locked',
        reasonCode: 'ENTITLEMENT_EXPIRED',
        plainExpiry: true,
        requestedAction: 'unmapped_route',
      });
      expect(expired.writeBody.allowlistedActions).toEqual(
        expect.arrayContaining(['close_order', 'print_receipt'])
      );
      expect(gw.licence.decide('orders')).toEqual({ allowed: false, reason: 'expired_hard_lock' });
      const lockState = await gw.hardLock.getHardLockState();
      expect(judgeKdsLicence(lockState, { kind: 'bump', itemExists: true })).toEqual({
        allow: true,
        licenceLock: 'expired',
      });
      expect(judgeKdsLicence(lockState, { kind: 'bump', itemExists: false })).toMatchObject({
        allow: false,
        status: 402,
      });
      // Three more hours locked, the heartbeat still on its 5-minute rhythm and still only knocking.
      takeCounts();
      for (let h = 1; h <= 3; h++) {
        await advance(HOUR);
        const p = await probe();
        const c = takeCounts();
        expect(p, `hour ${h} past expiry`).toMatchObject({
          locked: true,
          reasonCode: 'ENTITLEMENT_EXPIRED',
          plainExpiry: true,
          write: 423,
          pay: 200,
          lockedAt: new Date(hoursAfterLoss(96)).toISOString(),
        });
        expect(c.heartbeats).toBeGreaterThanOrEqual(11);
        expect(c.heartbeats).toBeLessThanOrEqual(13);
        expect(c.licenceGets).toBe(0);
      }

      // (6) RENEWAL WITHOUT RESTART: the line returns and the Center has a renewed licence (rev 2).
      double.offline = false;
      double.reissue(renewal());
      const minutes = await minutesUntilUnlocked(10);
      // The first heartbeat after the line returns pulls the licence (an outage is always longer
      // than the hourly interval): at most one 5-minute cycle, no restart, no operator action.
      expect(minutes).not.toBeNull();
      expect(minutes!).toBeLessThanOrEqual(5);
      const renewed = await probe();
      note(`RENEWED (${minutes} min after the line returned)`, renewed);
      expect(renewed).toMatchObject({
        state: 'VALID',
        revision: 2,
        reachable: true,
        error: null,
        locked: false,
        reasonCode: 'OK',
        reason: 'OK',
        plainExpiry: false,
        lockedAt: undefined,
        write: 200,
        pay: 200,
        read: 200,
      });
      expect(gw.licence.decide('orders')).toEqual({ allowed: true, reason: 'ok' });
      // The lock's own memory of the expiry is gone with it.
      expect(
        db.prepare(`SELECT value FROM local_config WHERE key = 'hard_lock_locked_at'`).get()
      ).toBeUndefined();

      // And all of it is persisted: restart on the same SQLite file, no network at all.
      attempts = [];
      await restart();
      const afterRestart = await probe();
      note('after a restart (stored licence, no network)', afterRestart);
      expect(afterRestart).toMatchObject({
        state: 'VALID',
        revision: 2,
        locked: false,
        reasonCode: 'OK',
        write: 200,
        error: null,
      });
      expect(gw.store.getMemory().highestRevision).toBe(2);
      expect(attempts).toEqual([]); // the verdict came from the stored licence alone
      expect(Date.parse(gw.licence.evaluate().validUntil!)).toBeGreaterThan(Date.now() + 29 * DAY);

      // LIFECYCLE_TABLE=<file> writes the story's timeline there (the PR notes' table is copied from it).
      if (process.env.LIFECYCLE_TABLE) {
        fs.writeFileSync(
          process.env.LIFECYCLE_TABLE,
          timeline.map((r) => JSON.stringify(r)).join('\n')
        );
      }
    }
  );
});

describe('licence lifecycle: variants that matter offline', () => {
  it(
    '(a) a restart during the outage reconstructs the same verdict from the file, with no network (hour 40, hour 80, after expiry)',
    LONG,
    async () => {
      await world();
      await advanceTo(LOSS);
      double.offline = true;

      const verdicts: Array<[number, Partial<Probe>]> = [
        [40, { state: 'VALID', locked: false, reasonCode: 'OK', write: 200 }],
        [
          80,
          {
            state: 'GRACE',
            locked: false,
            reasonCode: 'OK',
            write: 200,
          },
        ],
        [
          100,
          {
            state: 'EXPIRED',
            locked: true,
            reasonCode: 'ENTITLEMENT_EXPIRED',
            plainExpiry: true,
            write: 423,
            pay: 200,
            read: 200,
          },
        ],
      ];
      for (const [h, expected] of verdicts) {
        await advanceTo(hoursAfterLoss(h));
        const before = await probe();
        expect(before, `hour ${h} before the restart`).toMatchObject(expected);

        await restart(); // not started yet: nothing runs, nothing is asked of the network
        attempts = [];
        const after = await probe();
        expect(after, `hour ${h} after the restart`).toMatchObject(expected);
        expect(after.revision).toBe(1);
        // Persisted diagnosis: why the last refresh failed, when contact was last made, and the
        // moment the lock began; only the in-memory reachability is unknown until the first call.
        expect(after.error).toMatch(UNREACHABLE);
        expect(after.contactAt).toBe(before.contactAt);
        expect(after.lockedAt).toBe(before.lockedAt);
        expect(after.reachable).toBeNull();
        expect(attempts).toEqual([]);

        gw.licence.start(); // the next process life keeps knocking
        await advance(HOUR);
        expect((await probe()).reachable, `hour ${h} knocking again`).toBe(false);
      }
      // Restarted into the lock, the renewal still arrives on the first heartbeat after the line.
      double.offline = false;
      double.reissue(renewal());
      expect(await minutesUntilUnlocked(10)).toBeLessThanOrEqual(5);
      expect(await probe()).toMatchObject({ state: 'VALID', revision: 2, write: 200 });
    }
  );

  it(
    '(b) a clock stepped back a few minutes during the outage causes no lock; more than ten minutes does, and the lock lifts when the clock is right',
    LONG,
    async () => {
      await world();
      await advanceTo(LOSS);
      double.offline = true;

      for (const h of [40, 80]) {
        await advanceTo(hoursAfterLoss(h));
        vi.setSystemTime(Date.now() - 5 * MIN); // an NTP step, a DST mistake
        const p = await probe();
        expect(p, `5 minutes back at hour ${h}`).toMatchObject({
          locked: false,
          reasonCode: 'OK',
          write: 200,
        });
        expect(await gw.hardLock.getHardLockState()).toMatchObject({ clockTamperSuspected: false });
        await advance(HOUR);
        expect(await probe()).toMatchObject({ locked: false, write: 200 });
      }

      // The boundary. Offline, the kit's watermark (highestNow) is stored about once an hour and the
      // tolerance is 10 minutes, so a step back is only caught when it exceeds that: 2 hours always is.
      vi.setSystemTime(Date.now() - 2 * HOUR);
      const tamper = await probe();
      expect(tamper).toMatchObject({
        locked: true,
        reasonCode: 'CLOCK_TAMPER_SUSPECTED',
        write: 423,
      });
      vi.setSystemTime(Date.now() + 2 * HOUR); // the clock is set right again
      expect(await probe()).toMatchObject({ locked: false, reasonCode: 'OK', write: 200 });
    }
  );

  it(
    '(c) a renewal that arrives while still in grace never locks anything and clears the banner',
    LONG,
    async () => {
      await world();
      await advanceTo(LOSS);
      double.offline = true;
      const seen: boolean[] = [];
      for (let h = 1; h <= 80; h++) {
        await advanceTo(hoursAfterLoss(h));
        seen.push((await probe()).locked);
      }
      const grace = await probe();
      expect(grace).toMatchObject({ state: 'GRACE', locked: false });
      expect(grace.reason).toMatch(/rad je dozvoljen do/);

      double.offline = false;
      double.reissue(renewal());
      await advance(5 * MIN);
      const renewed = await probe();
      expect(renewed).toMatchObject({
        state: 'VALID',
        revision: 2,
        reachable: true,
        error: null,
        locked: false,
        reason: 'OK',
        write: 200,
      });
      expect(seen.every((locked) => locked === false)).toBe(true);
      expect(
        db.prepare(`SELECT value FROM local_config WHERE key = 'hard_lock_locked_at'`).get()
      ).toBeUndefined();
    }
  );

  it(
    '(d) a renewal signed by a rotated key after expiry is accepted: the key chain is walked on the first cycle',
    LONG,
    async () => {
      await world();
      await advanceTo(LOSS);
      double.offline = true;
      await advanceTo(hoursAfterLoss(100));
      expect(await probe()).toMatchObject({ locked: true, reasonCode: 'ENTITLEMENT_EXPIRED' });

      // While the gateway was away the Center rotated its signing key and signed the renewal with it.
      double.rotateKey();
      const renewalEnvelope = double.reissue(renewal());
      expect(renewalEnvelope.key_id).toBe('key-2');
      expect(gw.store.getKeySet()!.keys.map((k) => k.key_id)).toEqual(['root-1']);

      double.offline = false;
      expect(await minutesUntilUnlocked(10)).toBeLessThanOrEqual(5);
      expect(gw.store.getKeySet()!.keys.map((k) => k.key_id)).toEqual(['root-1', 'key-2']);
      expect(await probe()).toMatchObject({
        state: 'VALID',
        revision: 2,
        locked: false,
        write: 200,
      });

      await restart(); // the chain is replayed from the pinned root on start and still holds
      expect(await probe()).toMatchObject({
        state: 'VALID',
        revision: 2,
        locked: false,
        write: 200,
      });
    }
  );

  it(
    '(e) a replayed older licence (lower revision, longer term) is refused during renewal, also after a restart; the lock stays until the real renewal',
    LONG,
    async () => {
      // rev 1 is a long licence; rev 2 (plan shortened) is what the gateway lives on.
      await world({ validUntil: new Date(T0 + 30 * DAY), graceUntil: new Date(T0 + 37 * DAY) });
      const longOld = double.currentLicence()!;
      double.reissue(STORY_TERMS);
      await advanceTo(LOSS);
      expect(gw.store.getEnvelope()!.payload.revision).toBe(2);
      double.offline = true;
      await advanceTo(hoursAfterLoss(100));
      expect(await probe()).toMatchObject({ locked: true, reasonCode: 'ENTITLEMENT_EXPIRED' });

      // The line returns, but what answers GET /v1/license is the old licence (a stale cache, a replay).
      double.offline = false;
      replay = longOld;
      await advance(30 * MIN);
      const refused = await probe();
      expect(refused).toMatchObject({
        state: 'EXPIRED',
        revision: 2,
        locked: true,
        reasonCode: 'ENTITLEMENT_EXPIRED',
        write: 423,
      });
      expect(refused.error).toMatch(/nije prošla proveru/);
      expect(gw.store.getMemory().highestRevision).toBe(2);

      await restart(); // the guard lives in the file, not in the process
      gw.licence.start();
      await advance(30 * MIN);
      expect(await probe()).toMatchObject({ revision: 2, locked: true, write: 423 });

      // The genuine renewal (rev 3) is still accepted.
      replay = null;
      double.reissue(renewal());
      expect(await minutesUntilUnlocked(10)).toBeLessThanOrEqual(5);
      expect(await probe()).toMatchObject({
        state: 'VALID',
        revision: 3,
        locked: false,
        write: 200,
      });
    }
  );

  it(
    '(f) while online, a renewal that reaches an already locked till is picked up on the next 5-minute cycle, not after up to an hour',
    LONG,
    async () => {
      // Online all along, a short licence: valid 48 h, grace 1 h. The hourly licence GET runs on the
      // hour, so the lock (49 h + 1 ms) falls just after one; the owner pays 15 minutes later.
      await world({ validUntil: new Date(T0 + 48 * HOUR), graceUntil: new Date(T0 + 49 * HOUR) });
      await advanceTo(T0 + 49 * HOUR + 15 * MIN);
      expect(await probe()).toMatchObject({ state: 'EXPIRED', locked: true, reachable: true });

      double.reissue(renewal()); // the Center signs it on the next GET; the heartbeat does not say so
      const minutes = await minutesUntilUnlocked(70);
      expect(minutes).not.toBeNull();
      expect(minutes!).toBeLessThanOrEqual(5);
      expect(await probe()).toMatchObject({
        state: 'VALID',
        revision: 2,
        locked: false,
        write: 200,
      });
    }
  );
});
