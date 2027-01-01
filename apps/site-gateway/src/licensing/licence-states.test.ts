import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runMigrations } from '../database/migrate.js';
import { ParentDouble, type LicenceTerms } from '../test-support/parent-double.js';
import {
  EXPIRY_WARNING_MS,
  HardLockManager,
  hardLockAllowlist,
  isBlockedLock,
} from '../components/hard-lock.js';
import { ModuleAccessResolver } from '../components/module-access-resolver.js';
import type { Config } from '../config/index.js';
import { LicenceStore } from './licence-store.js';
import { LicenceClient } from './licence-client.js';
import { LicenceManager } from './licence-manager.js';
import { TrustedClock } from './trusted-clock.js';

/**
 * One scenario per licence state, each checked end to end the way the till experiences it: the
 * licence evaluation, the hard-lock decision, the Serbian text the worker reads and the module
 * switches the till and the kitchen screen ask for. Boundaries (valid_until, grace_until) are
 * probed to the millisecond, because "the till stops mid-shift" is an off-by-one away.
 * Signatures are real (ParentDouble signs with the SDK); the clock is moved by hand.
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
// The production allow-list (ENTITLEMENT_HARD_LOCK_ACTIONS unset = defaults), so safe_mode and
// the hard-lock middleware see exactly what main.ts wires.
const config = {} as Config;

let dataDir: string;
let db: Database.Database;
let double: ParentDouble;
let nowMs: number;
const now = () => new Date(nowMs);

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'licence-states-'));
  db = new Database(path.join(dataDir, 'site-gateway.db'));
  runMigrations(db);
  nowMs = Date.parse('2026-10-13T10:00:00.000Z');
  double = new ParentDouble(now());
  double.now = now;
});
afterEach(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function gateway() {
  const store = new LicenceStore(db, dataDir);
  const client = new LicenceClient({ baseUrl: double.baseUrl, fetchImpl: double.fetch, now });
  const licence = new LicenceManager({
    store,
    client,
    rootKeySet: double.rootKeySet(),
    logger,
    version: '1.4.0',
    safeModeAllowed: hardLockAllowlist(config),
    now,
  });
  const clock = new TrustedClock(db, { memory: () => store.getMemory(), now });
  const hardLock = new HardLockManager(config, { licence, clock }, logger);
  const modules = new ModuleAccessResolver(config, licence);
  return { store, licence, hardLock, modules };
}

/** Activates a gateway on a licence with the given terms (the double's defaults otherwise). */
async function activated(terms: Partial<LicenceTerms> = {}) {
  Object.assign(double.terms, terms);
  const g = gateway();
  expect(await g.licence.activate(double.issueActivationCode())).toMatchObject({ ok: true });
  return g;
}

type Gw = Awaited<ReturnType<typeof activated>>;

function stamps(g: Gw) {
  const p = g.store.getEnvelope()!.payload;
  return { valid: Date.parse(p.valid_until), grace: Date.parse(p.grace_until) };
}

/**
 * The allow-listed routes that finish an open bill. The lock reads the action from the method and
 * path only (an X-Action header opens nothing), so the tests name the real route.
 */
const ROUTE_OF_ACTION: Record<string, { method: string; url: string }> = {
  close_order: { method: 'POST', url: '/orders/o-1/payments' },
  print_receipt: { method: 'POST', url: '/print/jobs' },
  kds_bump: { method: 'PATCH', url: '/api/backend/kds/items/i-1/bump' },
};

/** What the till gets back for a business write: null = let through, else the 423 body. */
async function write(g: Gw, action?: string): Promise<any | null> {
  let status = 0;
  let body: any = null;
  await g.hardLock.hardLockMiddleware(
    action
      ? { ...ROUTE_OF_ACTION[action]!, headers: {} }
      : { method: 'POST', url: '/api/orders', headers: {} },
    {
      code: (n: number) => ({
        send: (b: unknown) => {
          status = n;
          body = b;
        },
      }),
    }
  );
  return status === 423 ? body : null;
}

const sr = (iso: number) =>
  new Date(iso).toLocaleDateString('sr-Latn-RS', { timeZone: 'Europe/Belgrade' });

describe('state: active (VALID)', () => {
  it('lets the till and the kitchen work, with no warning text', async () => {
    const g = await activated();
    expect(g.licence.evaluate()).toMatchObject({ state: 'VALID', reason: undefined });
    expect(g.licence.decide('orders')).toEqual({ allowed: true, reason: 'ok' });
    expect(g.licence.decide('kds')).toEqual({ allowed: true, reason: 'ok' });
    expect(await g.hardLock.forceRefresh()).toMatchObject({
      isLocked: false,
      reasonCode: 'OK',
      reason: 'OK',
    });
    expect(await write(g)).toBeNull();
  });
});

describe('state: expires soon (still VALID)', () => {
  it('one hour before valid_until the till is unlocked and nothing is cut early', async () => {
    const g = await activated({ validUntil: new Date(nowMs + HOUR) });
    nowMs += HOUR - 1;
    expect(g.licence.evaluate().state).toBe('VALID');
    expect(await g.hardLock.forceRefresh()).toMatchObject({ isLocked: false, reasonCode: 'OK' });
    expect(g.modules.resolve({ tenantId: 't', moduleKey: 'kds' }).enabled).toBe(true);
  });

  it('tells the worker in Serbian that the licence ends, while `reason` stays OK and nothing is locked', async () => {
    const g = await activated({ validUntil: new Date(nowMs + HOUR) });
    nowMs += HOUR - 1;
    const state = await g.hardLock.forceRefresh();
    expect(state).toMatchObject({ isLocked: false, reasonCode: 'OK', reason: 'OK' });
    expect(state.warning).toBe(
      `Licenca ističe ${sr(stamps(g).valid)}; obnovite pretplatu u Centralnom adminu.`
    );
    expect(state.expiresAt).toBe(new Date(stamps(g).valid).toISOString());
    // The status routes (GET /api/hard-lock/status) are built from getStatus, not the raw state.
    expect(await g.hardLock.getStatus()).toMatchObject({
      warning: state.warning,
      expiresAt: state.expiresAt,
    });
    expect(await write(g)).toBeNull();
  });

  it('starts the warning exactly EXPIRY_WARNING_MS before valid_until, not a millisecond earlier', async () => {
    const g = await activated();
    const { valid } = stamps(g);
    nowMs = valid - EXPIRY_WARNING_MS - 1;
    expect((await g.hardLock.forceRefresh()).warning).toBeUndefined();
    nowMs = valid - EXPIRY_WARNING_MS;
    expect((await g.hardLock.forceRefresh()).warning).toMatch(/^Licenca ističe /);
  });

  it('says nothing in GRACE (the reason already does) and nothing once locked', async () => {
    const g = await activated();
    const { valid, grace } = stamps(g);
    nowMs = valid + 1;
    expect((await g.hardLock.forceRefresh()).warning).toBeUndefined();
    nowMs = grace + 1;
    expect((await g.hardLock.forceRefresh()).warning).toBeUndefined();
  });
});

describe('state: expired, inside grace (GRACE)', () => {
  it('flips to GRACE one millisecond after valid_until and not before', async () => {
    const g = await activated();
    const { valid } = stamps(g);
    nowMs = valid;
    expect(g.licence.evaluate().state).toBe('VALID');
    nowMs = valid + 1;
    expect(g.licence.evaluate().state).toBe('GRACE');
  });

  it('keeps writes, bill closing and the kitchen working, and tells the worker the dates in Serbian', async () => {
    const g = await activated();
    const { valid, grace } = stamps(g);
    nowMs = valid + 1;

    const state = await g.hardLock.forceRefresh();
    expect(state).toMatchObject({ isLocked: false, reasonCode: 'OK' });
    expect(state.reason).toBe(`Licenca je istekla ${sr(valid)}; rad je dozvoljen do ${sr(grace)}.`);
    expect(await write(g)).toBeNull();
    expect(g.licence.decide('orders')).toEqual({ allowed: true, reason: 'grace' });
    expect(g.licence.decide('kds')).toEqual({ allowed: true, reason: 'grace' });
    expect(g.modules.resolve({ tenantId: 't', moduleKey: 'orders' }).enabled).toBe(true);
    expect(g.modules.resolve({ tenantId: 't', moduleKey: 'kds' }).enabled).toBe(true);
  });

  it('is still GRACE at grace_until to the millisecond, so the shift is not cut early', async () => {
    const g = await activated();
    nowMs = stamps(g).grace;
    expect(g.licence.evaluate().state).toBe('GRACE');
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(false);
    expect(await write(g)).toBeNull();
  });
});

describe('state: past grace (hard lock)', () => {
  it('locks one millisecond after grace_until, with the expiry text in Serbian', async () => {
    const g = await activated();
    nowMs = stamps(g).grace + 1;

    const state = await g.hardLock.forceRefresh();
    expect(state).toMatchObject({
      isLocked: true,
      reasonCode: 'ENTITLEMENT_EXPIRED',
      reason: 'Licenca je istekla. Obnovite pretplatu u Centralnom adminu.',
    });
    expect(g.licence.evaluate().state).toBe('EXPIRED');
  });

  it('refuses a new order with a 423 the worker can read, but lets open bills be closed and printed', async () => {
    const g = await activated();
    nowMs = stamps(g).grace + 1;
    await g.hardLock.forceRefresh();

    const refused = await write(g);
    expect(refused).toMatchObject({
      error: 'Locked',
      message: 'Gateway je zaključan; dozvoljene su samo radnje sa liste.',
      reason: 'Licenca je istekla. Obnovite pretplatu u Centralnom adminu.',
      reasonCode: 'ENTITLEMENT_EXPIRED',
    });
    expect(await write(g, 'close_order')).toBeNull();
    expect(await write(g, 'print_receipt')).toBeNull();
  });

  it('switches the modules off with an expiry reason, not "disabled by central"', async () => {
    const g = await activated();
    nowMs = stamps(g).grace + 1;
    expect(g.licence.decide('orders')).toEqual({ allowed: false, reason: 'expired_hard_lock' });
    for (const moduleKey of ['orders', 'kds']) {
      expect(g.modules.resolve({ tenantId: 't', moduleKey })).toMatchObject({
        enabled: false,
        reason: 'ENTITLEMENT_EXPIRED',
      });
    }
  });

  it('a cancelled subscription says so in Serbian, even while valid_until is still ahead', async () => {
    const g = await activated();
    double.reissue({ subscriptionStatus: 'cancelled' });
    await g.licence.refreshLicence();
    expect(await g.hardLock.forceRefresh()).toMatchObject({
      isLocked: true,
      reasonCode: 'ENTITLEMENT_EXPIRED',
      reason: 'Pretplata je otkazana.',
    });
  });

  it('a suspended subscription says so in Serbian', async () => {
    const g = await activated();
    double.reissue({ subscriptionStatus: 'suspended' });
    await g.licence.refreshLicence();
    expect(await g.hardLock.forceRefresh()).toMatchObject({
      isLocked: true,
      reasonCode: 'ENTITLEMENT_SUSPENDED',
      reason: 'Pretplata je suspendovana.',
    });
    expect(g.modules.resolve({ tenantId: 't', moduleKey: 'orders' }).reason).toBe(
      'ENTITLEMENT_SUSPENDED'
    );
  });

  it('an expired safe_mode licence still allows the allow-listed actions through the SDK decision', async () => {
    const g = await activated({ expiryMode: 'safe_mode' });
    nowMs = stamps(g).grace + 1;
    expect(g.licence.decide('orders', 'close_order')).toEqual({
      allowed: true,
      reason: 'safe_mode_allowed',
    });
    expect(g.licence.decide('orders', 'create_order')).toEqual({
      allowed: false,
      reason: 'safe_mode_blocked',
    });
    expect((await g.hardLock.forceRefresh()).reasonCode).toBe('ENTITLEMENT_EXPIRED');
  });
});

describe('a shift that crosses the whole licence lifetime, gateway never restarted', () => {
  it('works through VALID and GRACE, then locks exactly once past grace, with Central Admin down all along', async () => {
    const g = await activated();
    double.offline = true;
    const { valid, grace } = stamps(g);
    const probe = async (at: number) => {
      nowMs = at;
      await g.licence.heartbeat(); // fails offline; must not change the verdict
      const state = await g.hardLock.forceRefresh();
      return { locked: state.isLocked, refused: await write(g) };
    };

    for (const at of [valid - HOUR, valid, valid + 1, valid + 3 * DAY, grace - 1, grace]) {
      expect(await probe(at), `at ${new Date(at).toISOString()}`).toEqual({
        locked: false,
        refused: null,
      });
    }
    const after = await probe(grace + 1);
    expect(after.locked).toBe(true);
    expect(after.refused).toMatchObject({ reasonCode: 'ENTITLEMENT_EXPIRED' });
  });
});

describe('state: Central Admin unavailable', () => {
  it('a valid licence keeps running and the gateway records why it could not refresh, in Serbian', async () => {
    const g = await activated();
    double.offline = true;
    nowMs += 2 * DAY;
    await g.licence.heartbeat();

    const snap = g.licence.evaluate();
    expect(snap).toMatchObject({ state: 'VALID', centralAdminReachable: false });
    expect(snap.lastRefreshError).toMatch(/nije dostupan/);
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(false);
    expect(await write(g)).toBeNull();
  });

  it('an unverifiable licence plus an unreachable parent locks as the OFFLINE variant', async () => {
    const g = await activated();
    double.offline = true;
    await g.licence.heartbeat();
    db.prepare('UPDATE installation_licence SET envelope = ?').run('{"garbage":true}');

    const state = await g.hardLock.forceRefresh();
    expect(state).toMatchObject({ isLocked: true, reasonCode: 'ENTITLEMENT_MISSING_OFFLINE' });
    expect(state.reason).toMatch(/^Licenca nije važeća/);
  });

  it('the parent coming back after the lock restores the till on the first good refresh', async () => {
    const g = await activated();
    nowMs = stamps(g).grace + 1;
    double.offline = true;
    await g.licence.heartbeat();
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(true);

    double.offline = false;
    double.reissue({
      validUntil: new Date(nowMs + 30 * DAY),
      graceUntil: new Date(nowMs + 37 * DAY),
    });
    await g.licence.heartbeat();
    expect(await g.hardLock.forceRefresh()).toMatchObject({ isLocked: false, reason: 'OK' });
    expect(await write(g)).toBeNull();
  });
});

describe('state: bad signature', () => {
  /** The stored licence with one field changed after signing, e.g. a hand-edited database. */
  function tamper(edit: (payload: any) => void) {
    const stored = JSON.parse(
      (db.prepare('SELECT envelope FROM installation_licence').get() as { envelope: string })
        .envelope
    );
    edit(stored.payload);
    db.prepare('UPDATE installation_licence SET envelope = ?').run(JSON.stringify(stored));
  }

  it('a licence edited after signing (valid_until pushed out) locks the till', async () => {
    const g = await activated();
    nowMs = stamps(g).grace + 1;
    tamper((p) => {
      p.valid_until = new Date(nowMs + 365 * DAY).toISOString();
      p.grace_until = new Date(nowMs + 370 * DAY).toISOString();
    });

    expect(g.licence.evaluate()).toMatchObject({ state: 'INVALID', reason: 'bad_signature' });
    const state = await g.hardLock.forceRefresh();
    expect(state).toMatchObject({ isLocked: true, reasonCode: 'ENTITLEMENT_MISSING' });
    expect(state.reason).toMatch(
      /^Licenca nije važeća .*potrebna je provera sa Centralnim adminom\.$/
    );
    expect(await write(g)).toMatchObject({ reasonCode: 'ENTITLEMENT_MISSING' });
    expect(await write(g, 'close_order')).toBeNull();
    expect(g.licence.decide('orders')).toEqual({ allowed: false, reason: 'invalid_license' });
    expect(g.modules.resolve({ tenantId: 't', moduleKey: 'orders' })).toMatchObject({
      enabled: false,
      reason: 'NO_VALID_ENTITLEMENT',
    });
  });

  it('extra modules added after signing are not granted', async () => {
    const g = await activated({ modules: ['orders'] });
    tamper((p) => p.modules.push('kds'));
    expect(g.licence.evaluate().state).toBe('INVALID');
    expect(g.modules.resolve({ tenantId: 't', moduleKey: 'kds' }).enabled).toBe(false);
  });

  // FINDING (wording, not safety): the lock text is Serbian but ends up quoting the internal
  // verifier code to the worker: "Licenca nije važeća (bad_signature); ...". A cashier cannot act
  // on "bad_signature"; the sentence should say what to do. Expected to fail until reworded.
  it.fails('does not show an internal verifier code to the worker', async () => {
    const g = await activated();
    tamper((p) => p.modules.push('extra'));
    const state = await g.hardLock.forceRefresh();
    expect(state.reason).not.toMatch(/bad_signature/);
  });
});

describe('state: rotated key', () => {
  it('a licence signed by a key the gateway has not seen yet is not trusted, and the old licence keeps the till running while the parent is away', async () => {
    const g = await activated();
    nowMs += HOUR;
    double.rotateKey();
    double.reissue({});
    double.offline = true;

    expect(await g.licence.applyEnvelope(double.currentLicence())).toBe('invalid');
    expect(g.store.getEnvelope()?.payload.revision).toBe(1);
    expect(g.licence.evaluate().state).toBe('VALID');
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(false);
  });

  it('a stored licence under an unknown key locks with a Serbian text, and the key walk after the parent returns unlocks it', async () => {
    const g = await activated();
    nowMs += HOUR;
    double.rotateKey();
    const next = double.reissue({});
    // The newer licence reached the database (inbox) before the gateway learned the new key.
    db.prepare('UPDATE installation_licence SET envelope = ?').run(JSON.stringify(next));

    expect(g.licence.evaluate()).toMatchObject({ state: 'INVALID', reason: 'unknown_key' });
    const locked = await g.hardLock.forceRefresh();
    expect(locked).toMatchObject({ isLocked: true, reasonCode: 'ENTITLEMENT_MISSING' });
    expect(locked.reason).toMatch(/^Licenca nije važeća/);
    expect(await write(g)).toMatchObject({ error: 'Locked' });

    await g.licence.syncKeys();
    expect(g.licence.evaluate().state).toBe('VALID');
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(false);
    expect(await write(g)).toBeNull();
  });

  it.each([
    ['suspended', true],
    ['cancelled', true],
    ['active', false],
  ] as const)(
    'a clock set back far over a %s licence: the stored signed status decides if reads stay locked',
    async (status, blocked) => {
      const g = await activated();
      double.reissue({ subscriptionStatus: status });
      await g.licence.refreshLicence();
      nowMs -= 3 * HOUR;
      // The SDK refuses the whole licence and drops its status; the stored one still carries it.
      expect(g.licence.evaluate()).toMatchObject({
        state: 'INVALID',
        reason: 'clock_rollback',
        subscriptionStatus: null,
        lastSignedSubscriptionStatus: status,
      });
      const state = await g.hardLock.forceRefresh();
      expect(state.reasonCode).toBe('CLOCK_TAMPER_SUSPECTED');
      expect(isBlockedLock(state)).toBe(blocked);
    }
  );

  it('a licence signed before the rotation by the retired key stays valid after the gateway learns the new key', async () => {
    const g = await activated();
    nowMs += HOUR;
    double.rotateKey();
    await g.licence.syncKeys();
    expect(g.store.getKeySet()?.keys.map((k) => k.key_id)).toContain('key-2');
    expect(g.licence.evaluate().state).toBe('VALID');
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(false);
  });
});

describe('state: trial follows the dates like an active subscription', () => {
  it('VALID inside the term and GRACE after valid_until: the till and the kitchen keep working', async () => {
    const g = await activated({ subscriptionStatus: 'trial' });
    expect(g.licence.evaluate()).toMatchObject({ state: 'VALID' });
    expect(g.licence.decide('orders')).toEqual({ allowed: true, reason: 'ok' });
    expect(g.licence.decide('kds')).toEqual({ allowed: true, reason: 'ok' });
    expect(await g.hardLock.forceRefresh()).toMatchObject({ isLocked: false, reasonCode: 'OK' });
    expect(await write(g)).toBeNull();

    const { valid, grace } = stamps(g);
    nowMs = valid + 1;
    expect(g.licence.evaluate().state).toBe('GRACE');
    expect(g.licence.decide('orders')).toEqual({ allowed: true, reason: 'grace' });
    const state = await g.hardLock.forceRefresh();
    expect(state).toMatchObject({ isLocked: false, reasonCode: 'OK' });
    expect(state.reason).toBe(`Licenca je istekla ${sr(valid)}; rad je dozvoljen do ${sr(grace)}.`);
    expect(await write(g)).toBeNull();
  });

  it('past grace_until it is a plain expiry, the same lock an active licence gets', async () => {
    const g = await activated({ subscriptionStatus: 'trial' });
    nowMs = stamps(g).grace + 1;
    expect(g.licence.evaluate().state).toBe('EXPIRED');
    expect(await g.hardLock.forceRefresh()).toMatchObject({
      isLocked: true,
      reasonCode: 'ENTITLEMENT_EXPIRED',
    });
    expect(await write(g)).toMatchObject({ reasonCode: 'ENTITLEMENT_EXPIRED' });
  });
});

describe('state: a licence the verifier refuses for another reason than its signature', () => {
  const installationId = (g: Gw) => g.store.getInstallationId()!;
  const store = (envelope: unknown) =>
    db.prepare('UPDATE installation_licence SET envelope = ?').run(JSON.stringify(envelope));

  const cases: Array<[string, (g: Gw) => Promise<unknown>]> = [
    [
      'bad_format',
      // A licence whose shape is wrong (modules is not a list): refused before any signature check.
      async (g) => {
        const env = JSON.parse(JSON.stringify(g.store.getEnvelope()));
        env.payload.modules = 'orders';
        return env;
      },
    ],
    [
      'bad_dates',
      // Signed by the real key, but the term runs 100 days from issue: past the kit's 90-day ceiling.
      async (g) =>
        double.signFor(installationId(g), {
          validUntil: new Date(nowMs + 100 * DAY),
          graceUntil: new Date(nowMs + 101 * DAY),
        }),
    ],
    [
      'stale_revision',
      // The old licence (revision 1) put back after revision 2 was accepted: a replay of the past.
      async (g) => {
        const old = JSON.parse(JSON.stringify(g.store.getEnvelope()));
        double.reissue({});
        await g.licence.refreshLicence();
        expect(g.store.getEnvelope()!.payload.revision).toBe(2);
        return old;
      },
    ],
  ];

  it.each(cases)(
    '%s locks the till, keeps closing an open bill open, and switches modules off',
    async (reason, make) => {
      const g = await activated();
      store(await make(g));

      expect(g.licence.evaluate()).toMatchObject({ state: 'INVALID', reason });
      const state = await g.hardLock.forceRefresh();
      expect(state).toMatchObject({ isLocked: true, reasonCode: 'ENTITLEMENT_MISSING' });
      expect(state.reason).toMatch(/^Licenca nije važeća/);
      expect(await write(g)).toMatchObject({ reasonCode: 'ENTITLEMENT_MISSING' });
      expect(await write(g, 'close_order')).toBeNull();
      expect(g.licence.decide('orders')).toEqual({ allowed: false, reason: 'invalid_license' });
      expect(g.modules.resolve({ tenantId: 't', moduleKey: 'kds' })).toMatchObject({
        enabled: false,
        reason: 'NO_VALID_ENTITLEMENT',
      });
    }
  );
});

describe('owner decision: an expired licence still lets an EXISTING bill be finished, in either expiry_mode', () => {
  // The kit answers expired_hard_lock for every action in hard_lock mode, but the gateway's write
  // gate does not read expiry_mode: the allow-list (close_order, print_receipt, kds_bump) passes
  // after grace_until in both modes, so a bill already on the table is never stranded. That is the
  // owner's decision. A new order is refused in both; if someone makes the gate follow expiry_mode,
  // this test must fail and the decision be taken again.
  it.each(['safe_mode', 'hard_lock'] as const)('%s', async (expiryMode) => {
    const g = await activated({ expiryMode });
    nowMs = stamps(g).grace + 1;
    expect(await g.hardLock.forceRefresh()).toMatchObject({
      isLocked: true,
      reasonCode: 'ENTITLEMENT_EXPIRED',
    });

    expect(await write(g)).toMatchObject({ reasonCode: 'ENTITLEMENT_EXPIRED' });
    expect(await write(g, 'close_order')).toBeNull();
    expect(await write(g, 'print_receipt')).toBeNull();
    expect(await write(g, 'kds_bump')).toBeNull();

    // The kit's own verdict does follow the mode (so the two layers differ on purpose, not by accident).
    expect(g.licence.decide('orders')).toEqual({
      allowed: false,
      reason: expiryMode === 'hard_lock' ? 'expired_hard_lock' : 'safe_mode_blocked',
    });
  });
});
