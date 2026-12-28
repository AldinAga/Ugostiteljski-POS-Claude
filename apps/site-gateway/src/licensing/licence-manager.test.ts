import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPrivateKey, sign } from 'node:crypto';
import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmployeeAssertionVerifier } from '../core/employee-assertion.js';
import { makeKeyPair } from '../test-support/employee-assertion.js';
import { registerFiscalRoutes } from '../components/fiscal/fiscal-routes.js';
import { FiscalizationService } from '../components/fiscal/fiscalization.service.js';
import { FiscalProviderError } from '../components/fiscal/types.js';
import {
  EMPTY_MEMORY,
  acceptKeySet,
  canonicalize,
  evaluateLicense,
  generateSigningKeyPair,
  signKeySet,
  toBase64Url,
} from '@platform/licensing';
import { runMigrations } from '../database/migrate.js';
import { ParentDouble } from '../test-support/parent-double.js';
import { HardLockManager, hardLockAllowlist } from '../components/hard-lock.js';
import { ModuleAccessResolver } from '../components/module-access-resolver.js';
import type { Config } from '../config/index.js';
import {
  LicenceStore,
  INSTALLATION_KEY_FILENAME,
  PROTECTED_CONFIG_KEYS,
  REVOCATION_VERDICTS_KEY,
} from './licence-store.js';
import { LicenceClient } from './licence-client.js';
import {
  LicenceManager,
  REVOCATION_CONFIRM_COUNT,
  REVOCATION_CONFIRM_SPAN_MS,
  REVOCATION_MAX_GAP_MS,
  loadRootKeySet,
  parseRootKeySet,
} from './licence-manager.js';
import { TrustedClock } from './trusted-clock.js';

/**
 * The site gateway as an on-prem installation of Centralni admin (phase 2, Task 10). The parent
 * here is ParentDouble: licences and key sets are signed with the real SDK and every
 * signed request is verified with the SDK's verifier, so "VALID" below means a real Ed25519
 * signature checked out, not a mock that said so.
 */

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
const config = {} as Config;

let dataDir: string;
let db: Database.Database;
let double: ParentDouble;
let nowMs: number;
const now = () => new Date(nowMs);

beforeEach(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'licence-'));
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

function gateway(
  opts: {
    fetchImpl?: typeof fetch;
    rootKeySet?: ReturnType<ParentDouble['rootKeySet']> | null;
    rootKeySetError?: string | null;
    clock?: () => Date;
    database?: Database.Database;
  } = {}
) {
  const clockFn = opts.clock ?? now;
  const database = opts.database ?? db;
  const store = new LicenceStore(database, dataDir);
  const client = new LicenceClient({
    baseUrl: double.baseUrl,
    fetchImpl: opts.fetchImpl ?? double.fetch,
    now: clockFn,
  });
  const licence = new LicenceManager({
    store,
    client,
    rootKeySet: opts.rootKeySet === undefined ? double.rootKeySet() : opts.rootKeySet,
    rootKeySetError: opts.rootKeySetError,
    logger,
    version: '1.4.0',
    now: clockFn,
  });
  const clock = new TrustedClock(database, { memory: () => store.getMemory(), now: clockFn });
  const hardLock = new HardLockManager(config, { licence, clock }, logger);
  const modules = new ModuleAccessResolver(config, licence);
  return { store, client, licence, clock, hardLock, modules };
}

async function activated() {
  const g = gateway();
  const code = double.issueActivationCode();
  const outcome = await g.licence.activate(code);
  expect(outcome).toMatchObject({ ok: true });
  return g;
}

describe('pairing activates the installation', () => {
  it('activates with a fresh key pair and stores the signed licence', async () => {
    const g = await activated();

    const [inst] = [...double.installations.values()];
    expect(g.store.getInstallationId()).toBe(inst.id);
    expect(g.store.getEnvelope()?.payload.installation_id).toBe(inst.id);
    expect(g.licence.evaluate()).toMatchObject({
      state: 'VALID',
      modules: expect.arrayContaining(['orders', 'kds']),
    });
    // The private half matches the registered public key: a signed heartbeat is accepted.
    await g.licence.heartbeat();
    expect(double.calls.at(-1)).toMatchObject({ path: '/v1/heartbeat', status: 200 });
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(false);
  });

  it('keeps the private key out of the database, in a file only the gateway can read', async () => {
    const g = await activated();
    const secret = JSON.parse(
      fs.readFileSync(path.join(dataDir, INSTALLATION_KEY_FILENAME), 'utf8')
    );
    expect(secret.privateKey).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(secret.pendingActivationCode ?? null).toBeNull();
    const dump = JSON.stringify(db.prepare('SELECT * FROM installation_licence').all());
    expect(dump).not.toContain(secret.privateKey);
    if (process.platform !== 'win32') {
      expect(fs.statSync(path.join(dataDir, INSTALLATION_KEY_FILENAME)).mode & 0o077).toBe(0);
    }
    expect(g.store.getInstallationId()).toBeTruthy();
  });

  it('refuses to activate without a pinned root key set, and keeps the code for later', async () => {
    const g = gateway({ rootKeySet: null });
    const code = double.issueActivationCode();
    const outcome = await g.licence.activate(code);
    expect(outcome).toMatchObject({
      ok: false,
      message: expect.stringMatching(/CENTRAL_ADMIN_ROOT_KEYSET/),
    });
    // The parent was never asked, so the 72 h code is not burned.
    expect(double.calls).toHaveLength(0);
    expect(double.activationCodes.get(code)?.used).toBe(false);
    const state = await g.hardLock.forceRefresh();
    expect(state).toMatchObject({ isLocked: true, reasonCode: 'ENTITLEMENT_MISSING' });
    expect(state.reason).toMatch(/Licenca nije aktivirana/);
  });

  it('stays hard-locked with "licenca nije aktivirana" when the parent is unreachable, and retries', async () => {
    double.offline = true;
    const g = gateway();
    const code = double.issueActivationCode();
    const outcome = await g.licence.activate(code);
    expect(outcome).toMatchObject({ ok: false, retryable: true });
    const locked = await g.hardLock.forceRefresh();
    expect(locked.isLocked).toBe(true);
    expect(locked.reason).toMatch(/Licenca nije aktivirana/);

    double.offline = false;
    await g.licence.retryPendingActivation();
    expect(g.licence.evaluate().state).toBe('VALID');
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(false);
  });

  it('records a refused code in Serbian and stops retrying it', async () => {
    const code = double.issueActivationCode();
    double.activationCodes.get(code)!.used = true;
    const g = gateway();
    const outcome = await g.licence.activate(code);
    expect(outcome).toMatchObject({ ok: false, retryable: false });
    expect(outcome.ok === false && outcome.message).toMatch(/već iskorišćen/);
    const calls = double.calls.length;
    await g.licence.retryPendingActivation();
    expect(double.calls.length).toBe(calls);
    expect((await g.hardLock.forceRefresh()).reason).toMatch(/već iskorišćen/);
  });
});

describe('offline operation on the stored licence', () => {
  it('a restarted gateway with no network still runs on the stored, signed licence', async () => {
    await activated();

    const restarted = gateway({
      fetchImpl: (async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch,
    });
    await restarted.licence.heartbeat();
    await restarted.licence.refreshLicence();

    expect(restarted.licence.evaluate().state).toBe('VALID');
    expect((await restarted.hardLock.forceRefresh()).isLocked).toBe(false);
  });

  it('keeps working through grace while the parent is down, then hard-locks (Review Focus 2)', async () => {
    const g = await activated();
    double.offline = true;

    nowMs += 33 * DAY; // past valid_until (30 d), inside grace (37 d)
    expect(g.licence.evaluate().state).toBe('GRACE');
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(false);

    nowMs += 5 * DAY; // past grace
    const state = await g.hardLock.forceRefresh();
    expect(state).toMatchObject({ isLocked: true, reasonCode: 'ENTITLEMENT_EXPIRED' });
    // The legal allow-list keeps working in hard lock.
    expect(g.hardLock.isActionAllowed('close_order')).toBe(true);
    expect(g.hardLock.isActionAllowed('create_orders')).toBe(false);
  });
});

describe('clock rollback', () => {
  it('a clock set back behind the last server time is CLOCK_TAMPER_SUSPECTED', async () => {
    const g = await activated();
    await g.licence.heartbeat(); // records serverTime as lastServerTime
    expect(g.store.getMemory().lastServerTime).toBe(now().toISOString());

    const rolledBack = gateway({ clock: () => new Date(nowMs - 2 * HOUR) });
    expect(rolledBack.licence.evaluate()).toMatchObject({
      state: 'INVALID',
      reason: 'clock_rollback',
    });
    const state = await rolledBack.hardLock.forceRefresh();
    expect(state).toMatchObject({ isLocked: true, reasonCode: 'CLOCK_TAMPER_SUSPECTED' });
  });

  it('a rollback inside the trusted clock slack is still caught by the licence verifier', async () => {
    await activated(); // activation heartbeats, recording serverTime
    // 30 minutes back: beyond the SDK's 10-minute tolerance, inside the trusted clock's hour.
    const rolledBack = gateway({ clock: () => new Date(nowMs - 30 * 60 * 1000) });
    expect(rolledBack.clock.isRollbackSuspected()).toBe(false);
    const state = await rolledBack.hardLock.forceRefresh();
    expect(state).toMatchObject({ isLocked: true, reasonCode: 'CLOCK_TAMPER_SUSPECTED' });
  });
});

/** Three revoked verdicts 31 minutes apart: the confirmation a mis-set address can not fake in one go. */
async function confirmRevocation(g: Awaited<ReturnType<typeof activated>>) {
  for (let i = 0; i < REVOCATION_CONFIRM_COUNT; i++) {
    if (i > 0) nowMs += 31 * 60 * 1000;
    await g.licence.heartbeat();
  }
}

/** The same confirmation through refreshLicence(), the call the till-facing tests use. */
async function confirmRevocationRefreshes(g: Awaited<ReturnType<typeof activated>>) {
  for (let i = 0; i < REVOCATION_CONFIRM_COUNT; i++) {
    if (i > 0) nowMs += 31 * 60 * 1000;
    await g.licence.refreshLicence();
  }
}

describe('revoked installation (Review Focus 5)', () => {
  // The 403 body is not signed, so one answer from a mis-set CENTRAL_ADMIN_URL must not lock for good.
  it('one or two unsigned 403 installation_revoked do not lock; the till keeps working', async () => {
    const g = await activated();
    double.revoke(g.store.getInstallationId()!);

    await g.licence.heartbeat();
    nowMs += 31 * 60 * 1000;
    await g.licence.heartbeat();

    expect(g.store.getRecord().revokedAt).toBeNull();
    expect(await g.hardLock.forceRefresh()).toMatchObject({ isLocked: false });
    expect(g.licence.evaluate().lastRefreshError).toMatch(/opozvana/);
  });

  it('three 403s inside one hour do not lock either (they must span more than an hour)', async () => {
    const g = await activated();
    double.revoke(g.store.getInstallationId()!);
    for (let i = 0; i < 5; i++) {
      await g.licence.heartbeat();
      nowMs += 5 * 60 * 1000;
    }
    expect(g.store.getRecord().revokedAt).toBeNull();
  });

  it('an answer that is not a revocation starts the count again', async () => {
    const g = await activated();
    const id = g.store.getInstallationId()!;
    double.revoke(id);
    await g.licence.heartbeat();
    nowMs += 31 * 60 * 1000;
    await g.licence.heartbeat();
    // The parent now knows the installation again (the address was fixed): a normal answer.
    double.reinstate(id);
    await g.licence.heartbeat();
    double.revoke(id);
    nowMs += 31 * 60 * 1000;
    await g.licence.heartbeat();
    nowMs += 31 * 60 * 1000;
    await g.licence.heartbeat();
    expect(g.store.getRecord().revokedAt).toBeNull();
  });

  const MIN = 60 * 1000;

  // This one is held by the gap rule: a 90-minute pause ends the streak, so the second answer is a
  // new first. The count is not what stops it.
  it('two verdicts far apart never lock: the pause ends the streak', async () => {
    const g = await activated();
    double.revoke(g.store.getInstallationId()!);
    await g.licence.heartbeat();
    nowMs += 90 * MIN;
    await g.licence.heartbeat();
    expect(g.store.getRecord().revokedAt).toBeNull();
    expect(g.store.getRevocationVerdicts()).toMatchObject({ count: 1 });
  });

  // REVOCATION_CONFIRM_COUNT cannot be tested on its own: with the gap bound, a streak of two spans
  // at most one gap, and no streak of two can be "more than an hour" long. So the count is implied
  // by the other two rules (kept as a plain safety net), and this pins the numbers that make it
  // so. Lowering the count to 2 changes no behaviour; breaking these two inequalities does.
  it('the count rule is implied by gap and span: two verdicts cannot span an hour, three can', () => {
    expect(REVOCATION_MAX_GAP_MS).toBeLessThanOrEqual(REVOCATION_CONFIRM_SPAN_MS);
    expect(2 * REVOCATION_MAX_GAP_MS).toBeGreaterThan(REVOCATION_CONFIRM_SPAN_MS);
    // A change detector, not a guard: it only notices the constant being edited. The gap and span
    // rules above are what keep a short streak from locking.
    expect(REVOCATION_CONFIRM_COUNT).toBe(3);
  });

  it('the third verdict locks once the first is more than an hour old, each following the last within the gap bound', async () => {
    const g = await activated();
    double.revoke(g.store.getInstallationId()!);
    await g.licence.heartbeat();
    nowMs += 1 * MIN;
    await g.licence.heartbeat();
    nowMs += 40 * MIN;
    await g.licence.heartbeat();
    expect(g.store.getRecord().revokedAt).toBeNull(); // 41 minutes after the first: not yet
    nowMs += 20 * MIN; // a fourth, 61 minutes after the first
    await g.licence.heartbeat();
    expect(g.store.getRecord().revokedAt).not.toBeNull();
  });

  it('a pause longer than the gap bound ends the streak: false answers around an outage never add up', async () => {
    const g = await activated();
    double.revoke(g.store.getInstallationId()!);
    await g.licence.heartbeat();
    nowMs += REVOCATION_MAX_GAP_MS + MIN; // an outage, then two more within minutes of each other
    await g.licence.heartbeat();
    nowMs += 5 * MIN;
    await g.licence.heartbeat();
    nowMs += 5 * MIN;
    await g.licence.heartbeat();
    expect(g.store.getRecord().revokedAt).toBeNull();
    expect(g.store.getRevocationVerdicts()).toMatchObject({ count: 3 });
    // The streak that started after the pause does lock once it spans more than an hour.
    for (let i = 0; i < 12; i++) {
      nowMs += 5 * MIN;
      await g.licence.heartbeat();
    }
    expect(g.store.getRecord().revokedAt).not.toBeNull();
  });

  it('a verdict exactly one hour after the first is not yet "more than an hour"', async () => {
    const g = await activated();
    double.revoke(g.store.getInstallationId()!);
    await g.licence.heartbeat();
    nowMs += 30 * MIN;
    await g.licence.heartbeat();
    nowMs += 30 * MIN;
    await g.licence.heartbeat();
    expect(g.store.getRecord().revokedAt).toBeNull();
  });

  it('a restart does not reset the count: the verdicts are kept in the database', async () => {
    const first = await activated();
    double.revoke(first.store.getInstallationId()!);
    await first.licence.heartbeat();
    nowMs += 31 * MIN;
    await first.licence.heartbeat();
    expect(first.store.getRevocationVerdicts()).toMatchObject({ count: 2 });

    // The service restarts: new store and manager on the same database.
    const restarted = gateway();
    nowMs += 31 * MIN;
    await restarted.licence.heartbeat();
    expect(restarted.store.getRecord().revokedAt).not.toBeNull();
  });

  it('a successful heartbeat clears the stored count', async () => {
    const g = await activated();
    const id = g.store.getInstallationId()!;
    double.revoke(id);
    await g.licence.heartbeat();
    expect(g.store.getRevocationVerdicts()).toMatchObject({ count: 1 });
    double.reinstate(id);
    await g.licence.heartbeat();
    expect(g.store.getRevocationVerdicts()).toBeNull();
  });

  it('a successful licence fetch clears the count', async () => {
    const g = await activated();
    const id = g.store.getInstallationId()!;
    double.revoke(id);
    await g.licence.refreshLicence();
    nowMs += 31 * MIN;
    await g.licence.refreshLicence();
    double.reinstate(id);
    await g.licence.refreshLicence();
    expect(g.store.getRevocationVerdicts()).toBeNull();
    double.revoke(id);
    await g.licence.refreshLicence();
    nowMs += 90 * MIN;
    await g.licence.refreshLicence();
    expect(g.store.getRecord().revokedAt).toBeNull(); // 2 verdicts since the reset, not 4
  });

  // The real parent (Admin Panel, apps/admin-api) runs one InstallationAuthGuard in front of every
  // /v1 installation route, so a revoked installation gets the same 403 installation_revoked on
  // POST /v1/heartbeat and on GET /v1/license. The gateway alternates the two calls, and the count
  // must survive that: each call adds a verdict, neither one resets the other's.
  it('heartbeat and licence fetch answer alike for a revoked installation: alternating calls still lock', async () => {
    const g = await activated();
    double.revoke(g.store.getInstallationId()!);
    await g.licence.heartbeat();
    nowMs += 31 * MIN;
    await g.licence.refreshLicence();
    expect(g.store.getRevocationVerdicts()).toMatchObject({ count: 2 });
    expect(g.store.getRecord().revokedAt).toBeNull();
    nowMs += 31 * MIN;
    await g.licence.heartbeat();
    expect(g.store.getRecord().revokedAt).not.toBeNull();
  });

  it('a different refusal from the parent clears the count', async () => {
    let refuse = false;
    const g = gateway({
      fetchImpl: (async (input: any, init: any) =>
        refuse
          ? new Response(JSON.stringify({ code: 'request_unauthenticated', message: 'x' }), {
              status: 401,
              headers: { 'content-type': 'application/json' },
            })
          : double.fetch(input, init)) as typeof fetch,
    });
    expect(await g.licence.activate(double.issueActivationCode())).toMatchObject({ ok: true });
    double.revoke(g.store.getInstallationId()!);
    await g.licence.heartbeat();
    nowMs += 31 * MIN;
    await g.licence.heartbeat();
    refuse = true;
    await g.licence.heartbeat();
    expect(g.store.getRevocationVerdicts()).toBeNull();
    refuse = false;
    nowMs += 31 * MIN;
    await g.licence.heartbeat();
    nowMs += 90 * MIN;
    await g.licence.heartbeat();
    expect(g.store.getRecord().revokedAt).toBeNull();
  });

  // licence-client.ts turns a 4xx into a refusal (which resets the count) only when the body has a
  // string `code`; anything else, a 429 without one or a 5xx, is "parent unavailable" and leaves it.
  it.each([
    ['429 with a string code', 429, { code: 'too_many_requests', message: 'slow down' }, null],
    ['429 without a code', 429, { message: 'slow down' }, { count: 2 }],
    ['503 without a code', 503, { message: 'maintenance' }, { count: 2 }],
  ])('%s: the count after it', async (_name, status, body, expected) => {
    let answer = false;
    const g = gateway({
      fetchImpl: (async (input: any, init: any) =>
        answer
          ? new Response(JSON.stringify(body), {
              status,
              headers: { 'content-type': 'application/json' },
            })
          : double.fetch(input, init)) as typeof fetch,
    });
    expect(await g.licence.activate(double.issueActivationCode())).toMatchObject({ ok: true });
    double.revoke(g.store.getInstallationId()!);
    await g.licence.heartbeat();
    nowMs += 31 * MIN;
    await g.licence.heartbeat();
    answer = true;
    await g.licence.heartbeat();
    if (expected) expect(g.store.getRevocationVerdicts()).toMatchObject(expected);
    else expect(g.store.getRevocationVerdicts()).toBeNull();
  });

  it('a database error on the counter neither crashes nor unlocks early; the count goes on in memory', async () => {
    const g = await activated();
    double.revoke(g.store.getInstallationId()!);
    const broken = () => {
      throw new Error('database is locked');
    };
    vi.spyOn(g.store, 'getRevocationVerdicts').mockImplementation(broken);
    vi.spyOn(g.store, 'saveRevocationVerdicts').mockImplementation(broken);
    vi.spyOn(g.store, 'clearRevocationVerdicts').mockImplementation(broken);

    await expect(g.licence.heartbeat()).resolves.toBeUndefined();
    expect(g.store.getRecord().revokedAt).toBeNull();
    nowMs += 31 * MIN;
    await g.licence.heartbeat();
    expect(g.store.getRecord().revokedAt).toBeNull();
    nowMs += 31 * MIN;
    await g.licence.heartbeat();
    expect(g.store.getRecord().revokedAt).not.toBeNull();
  });

  it('a counter that cannot be written (reads work) still advances in memory and locks', async () => {
    const g = await activated();
    double.revoke(g.store.getInstallationId()!);
    vi.spyOn(g.store, 'saveRevocationVerdicts').mockImplementation(() => {
      throw new Error('disk full');
    });
    for (let i = 0; i < REVOCATION_CONFIRM_COUNT; i++) {
      if (i > 0) nowMs += 31 * MIN;
      await g.licence.heartbeat();
    }
    expect(g.store.getRecord().revokedAt).not.toBeNull();
  });

  it('activation clears verdicts left by an earlier installation', async () => {
    // The follow-up heartbeat cannot reach the parent, so only the clear in activate() can empty it.
    const g = gateway({
      fetchImpl: (async (input: any, init: any) => {
        if (!String(input).includes('/v1/installations/activate')) throw new TypeError('offline');
        return double.fetch(input, init);
      }) as typeof fetch,
    });
    g.store.saveRevocationVerdicts({ firstAt: nowMs - 2 * HOUR, lastAt: nowMs, count: 2 });
    expect(await g.licence.activate(double.issueActivationCode())).toMatchObject({ ok: true });
    expect(g.store.getRevocationVerdicts()).toBeNull();
  });

  it('PUT /api/config refuses the counter key', () => {
    expect(PROTECTED_CONFIG_KEYS).toContain(REVOCATION_VERDICTS_KEY);
  });

  it('a 403 installation_revoked on the next refresh hard-locks with a Serbian reason', async () => {
    const g = await activated();
    double.revoke(g.store.getInstallationId()!);

    await confirmRevocation(g);

    const state = await g.hardLock.forceRefresh();
    expect(state).toMatchObject({ isLocked: true, reasonCode: 'INSTALLATION_REVOKED' });
    expect(state.reason).toMatch(/opozvana/);
    expect(g.licence.evaluate()).toMatchObject({
      state: 'INVALID',
      reason: 'installation_revoked',
    });

    // Survives a restart: a revoked box must not come back unlocked from its stored licence.
    const restarted = gateway();
    expect((await restarted.hardLock.forceRefresh()).reasonCode).toBe('INSTALLATION_REVOKED');
  });

  it('the till sees the revocation reason on a refused business write', async () => {
    const g = await activated();
    double.revoke(g.store.getInstallationId()!);
    await confirmRevocationRefreshes(g);

    let status = 0;
    let body: any;
    const reply = {
      code: (n: number) => ({
        send: (b: unknown) => {
          status = n;
          body = b;
        },
      }),
    };
    await g.hardLock.hardLockMiddleware({ method: 'POST', url: '/api/orders', headers: {} }, reply);
    expect(status).toBe(423);
    expect(body).toMatchObject({
      reasonCode: 'INSTALLATION_REVOKED',
      reason: expect.stringMatching(/opozvana/),
    });
  });
});

describe('fiscalization under a hard lock', () => {
  /** What the till would see for one request, from the real middleware on a revoked installation. */
  async function lockedAnswer(
    method: string,
    url: string,
    extra: { routePattern?: string; action?: string } = {}
  ) {
    const g = await activated();
    double.revoke(g.store.getInstallationId()!);
    await confirmRevocationRefreshes(g);
    let status = 0;
    let body: any;
    const reply = {
      code: (n: number) => ({
        send: (b: unknown) => {
          status = n;
          body = b;
        },
      }),
    };
    await g.hardLock.hardLockMiddleware(
      {
        method,
        url,
        headers: extra.action ? { 'x-action': extra.action } : {},
        routeOptions: { url: extra.routePattern ?? url },
      },
      reply
    );
    return { status, body };
  }

  // POST /fiscal/invoices is not here: an accepted bill still gets its receipt, so the door lets it
  // through and FiscalizationService.issue decides (tests below and fiscal-issue-under-lock.test.ts).
  it.each([
    ['refund', '/fiscal/invoices/abc/refund', '/fiscal/invoices/:id/refund'],
    ['copy', '/fiscal/invoices/abc/copy', '/fiscal/invoices/:id/copy'],
    ['resend', '/fiscal/invoices/abc/resend', '/fiscal/invoices/:id/resend'],
    ['profile write', '/fiscal/profiles', '/fiscal/profiles'],
  ])(
    'a %s is refused outright with the lock reason, never queued or faked',
    async (_name, url, pattern) => {
      const { status, body } = await lockedAnswer('POST', url, { routePattern: pattern });
      expect(status).toBe(423);
      expect(body).toMatchObject({
        error: 'Locked',
        reasonCode: 'INSTALLATION_REVOKED',
        reason: expect.stringMatching(/opozvana/),
      });
      expect(body.message).toMatch(/zaključan/);
    }
  );

  // The owner's decision: a bill already open can still be paid and closed under a lock. These are
  // the real routes, sent the way the till sends them, with no X-Action header to lean on.
  // The till pays through the gateway (POST /orders/:id/payments); cloud-api's POST /orders/:id/close
  // is never called by it, so it is not on the route table and stays locked (hard-lock.ts).
  it('taking a payment on an open bill stays allowed', async () => {
    const { status } = await lockedAnswer('POST', '/orders/o-1/payments', {
      routePattern: '/orders/:id/payments',
    });
    expect(status).toBe(0);
  });

  it('closing a bill through the cloud route is not on the route table and stays locked', async () => {
    const { status } = await lockedAnswer('POST', '/api/backend/orders/o-1/close', {
      routePattern: '/api/backend/orders/:id/close',
    });
    expect(status).toBe(423);
  });

  it('issuing a fiscal invoice passes the door of a locked gateway; the service decides', async () => {
    const { status } = await lockedAnswer('POST', '/fiscal/invoices', {
      routePattern: '/fiscal/invoices',
    });
    expect(status).toBe(0);
  });

  it('a locked gateway keeps sending an accepted document, says so, and refuses a new one with 423', async () => {
    const g = await activated();
    const warn = vi.fn();
    const logger = { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } as any;
    const fdb = new Database(':memory:');
    runMigrations(fdb);
    let failFirst = true;
    const service = new FiscalizationService(fdb, logger, {
      baseBackoffMs: 0,
      lockState: () => g.hardLock.getHardLockState(),
      provider: {
        issueInvoice: async () => {
          if (failFirst) {
            failFirst = false;
            throw new FiscalProviderError('PFR privremeno nedostupan', true);
          }
          return {
            invoiceNumber: 'REAL-1',
            verificationUrl: 'https://example.invalid/v',
            qrCodeBase64: 'qr',
            signature: 'sig',
            taxItems: [],
            invoiceImageBase64: 'img',
            sdcDateTime: '2026-12-21T10:00:00.0000000+01:00',
            totalAmount: 0,
          };
        },
      },
    });
    service.upsertProfile({
      id: 'p-1',
      tenant_id: 't',
      location_id: 'l',
      provider: 'mock',
      base_url: null,
      api_key_ref: null,
      pfr_type: 'LPFR',
      business_name: null,
      tin: null,
      active: 1,
      fiscal_compliance_mode: 'optional',
    });
    // Accepted while unlocked: the first send fails, so the document waits for the worker.
    const waiting = await service.issue({
      tenantId: 't',
      locationId: 'l',
      orderId: 'o-1',
      totalAmountMinor: 100,
      items: [
        { name: 'Kafa', taxLabel: 'Đ', totalAmountMinor: 100, unitPriceMinor: 100, quantity: 1 },
      ],
      payments: [{ amountMinor: 100, paymentType: 'Cash' }],
    });
    expect(waiting.status).toBe('failed_retryable');

    double.revoke(g.store.getInstallationId()!);
    await confirmRevocationRefreshes(g);
    // The state was read once already (while unlocked), so drop the cached answer.
    await g.hardLock.forceRefresh();
    fdb.prepare(`UPDATE fiscal_documents SET next_attempt_at = NULL WHERE id = ?`).run(waiting.id);
    await service.tick();
    await service.lockNoteSettled();

    // The worker sent it and logged why it is still working.
    expect(service.getById(waiting.id)!.invoice_number).toBe('REAL-1');
    expect(service.drainStatus()).toMatchObject({
      locked: true,
      reasonCode: 'INSTALLATION_REVOKED',
    });
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ reasonCode: 'INSTALLATION_REVOKED', waiting: 1 }),
      expect.stringMatching(/ispražnjavam 1/)
    );

    // ...while a new document is refused at the door and nothing is written.
    const app = Fastify();
    app.addHook('onRequest', async (request) => {
      (request as any).tenantId = 't';
      (request as any).locationId = 'l';
    });
    app.addHook('onRequest', async (request, reply) => {
      await g.hardLock.hardLockMiddleware(request as any, reply as any);
    });
    registerFiscalRoutes(
      app,
      service,
      logger,
      new EmployeeAssertionVerifier({
        publicKey: makeKeyPair().publicKey,
        now: () => new Date(),
        logger,
        observeIssuedAt: () => {},
      })
    );
    // The door lets POST /fiscal/invoices through; the service refuses an order it never saw.
    const res = await app.inject({
      method: 'POST',
      url: '/fiscal/invoices',
      payload: {
        orderId: 'made-up',
        totalAmountMinor: 100,
        items: [
          { name: 'Kafa', taxLabel: 'Đ', totalAmountMinor: 100, unitPriceMinor: 100, quantity: 1 },
        ],
        payments: [{ amountMinor: 100, paymentType: 'Cash' }],
      },
    });
    expect(res.statusCode).toBe(423);
    expect(res.json()).toMatchObject({ reasonCode: 'INSTALLATION_REVOKED' });
    expect((fdb.prepare('SELECT COUNT(*) AS c FROM fiscal_documents').get() as any).c).toBe(1);
    await app.close();
    fdb.close();
  });

  // End to end with the real HardLockManager and its persisted lockedAt (no stub of the state):
  // the till was last seen unlocked at 10:00:00, then the installation is revoked.
  it('a locked gateway fiscalizes a bill paid before the lock and refuses the one from the lock second', async () => {
    const g = await activated();
    const mgr = new HardLockManager(config, { licence: g.licence, clock: g.clock, db }, logger);
    expect((await mgr.getHardLockState()).isLocked).toBe(false);

    const fdb = new Database(':memory:');
    runMigrations(fdb);
    const service = new FiscalizationService(fdb, logger, {
      lockState: () => mgr.getHardLockState(),
      provider: {
        issueInvoice: async () => ({
          invoiceNumber: 'REAL-2',
          verificationUrl: 'https://example.invalid/v',
          qrCodeBase64: 'qr',
          signature: 'sig',
          taxItems: [],
          invoiceImageBase64: 'img',
          sdcDateTime: '2026-10-13T10:00:00.0000000+02:00',
          totalAmount: 0,
        }),
      },
    });
    service.upsertProfile({
      id: 'p-1',
      tenant_id: 't',
      location_id: 'l',
      provider: 'mock',
      base_url: null,
      api_key_ref: null,
      pfr_type: 'LPFR',
      business_name: null,
      tin: null,
      active: 1,
      fiscal_compliance_mode: 'optional',
    });
    // Paid orders; created_at is SQLite's own format: UTC, no zone, second precision.
    for (const [id, createdAt] of [
      ['before', '2026-10-13 09:59:58'],
      ['lock-second', '2026-10-13 10:00:00'],
    ]) {
      fdb
        .prepare(
          `INSERT INTO local_orders (id, tenant_id, location_id, business_date, local_sequence, created_at)
           VALUES (?, 't', 'l', '2026-10-13', 1, ?)`
        )
        .run(id, createdAt);
      fdb
        .prepare(
          `INSERT INTO local_order_items (id, local_order_id, product_name, quantity, unit_price_minor, line_total_minor)
           VALUES (?, ?, 'Kafa', 1, 100, 100)`
        )
        .run(`item-${id}`, id);
      fdb
        .prepare(
          `INSERT INTO local_payments (id, local_order_id, tenant_id, location_id, amount_minor, status)
           VALUES (?, ?, 't', 'l', 100, 'captured')`
        )
        .run(`pay-${id}`, id);
    }

    double.revoke(g.store.getInstallationId()!);
    await confirmRevocationRefreshes(g);
    await mgr.forceRefresh();
    expect(await mgr.getHardLockState()).toMatchObject({
      isLocked: true,
      lockedAt: '2026-10-13T10:00:00.000Z',
    });

    const app = Fastify();
    app.addHook('onRequest', async (request) => {
      (request as any).tenantId = 't';
      (request as any).locationId = 'l';
    });
    app.addHook('onRequest', async (request, reply) => {
      await mgr.hardLockMiddleware(request as any, reply as any);
    });
    registerFiscalRoutes(
      app,
      service,
      logger,
      new EmployeeAssertionVerifier({
        publicKey: makeKeyPair().publicKey,
        now: () => new Date(),
        logger,
        observeIssuedAt: () => {},
      })
    );
    const post = (orderId: string) =>
      app.inject({
        method: 'POST',
        url: '/fiscal/invoices',
        payload: {
          orderId,
          totalAmountMinor: 100,
          items: [
            {
              name: 'Kafa',
              taxLabel: 'Đ',
              totalAmountMinor: 100,
              unitPriceMinor: 100,
              quantity: 1,
            },
          ],
          payments: [{ amountMinor: 100, paymentType: 'Cash' }],
        },
      });

    expect((await post('before')).statusCode).toBeLessThan(300);
    expect((await post('lock-second')).statusCode).toBe(423);
    expect((await post('made-up')).statusCode).toBe(423);
    expect((fdb.prepare('SELECT COUNT(*) AS c FROM fiscal_documents').get() as any).c).toBe(1);
    await app.close();
    fdb.close();
  });

  it('is quiet when the gateway is not locked', async () => {
    const g = await activated();
    const warn = vi.fn();
    const fdb = new Database(':memory:');
    runMigrations(fdb);
    const service = new FiscalizationService(
      fdb,
      { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } as any,
      { lockState: () => g.hardLock.getHardLockState() }
    );
    await service.tick();
    expect(service.drainStatus()).toEqual({ locked: false, waiting: 0 });
    expect(warn).not.toHaveBeenCalled();
    fdb.close();
  });

  it('the allow-list carries no fiscal action by default', () => {
    // Adding one would let a locked gateway keep issuing fiscal documents.
    const list = hardLockAllowlist({});
    expect(list.length).toBeGreaterThan(0);
    expect(list.filter((a) => /fiscal/i.test(a))).toEqual([]);
  });
});

/**
 * A RULE, decided by the owner (27.12.2026, his answer verbatim: "Da, ostaje"): a restaurant whose
 * licence does not include the fiscalization module CAN still issue fiscal receipts. The module is
 * answered by ModuleAccessResolver (GET /api/entitlement/module/:id), but no fiscal or print route
 * asks it; the only thing that stops them is the hard lock, which looks at the licence STATE and not
 * at modules. So a missing module never costs a restaurant its receipts. A change that gates a fiscal
 * route on the module breaks this block on purpose and needs a new decision from the owner.
 * Also covered: an installation with no entitlement at all (never activated), which is locked like
 * any other lock (refund, copy, resend and profile write 423; issue and payment pass the door).
 */
describe('a licence without the fiscalization module, and no entitlement', () => {
  async function doorAnswer(
    g: ReturnType<typeof gateway>,
    method: string,
    url: string,
    routePattern: string
  ) {
    let status = 0;
    const reply = {
      code: (n: number) => ({
        send: () => {
          status = n;
        },
      }),
    };
    await g.hardLock.hardLockMiddleware(
      { method, url, headers: {}, routeOptions: { url: routePattern } },
      reply
    );
    return status;
  }

  const FISCAL_AND_PRINT: Array<[string, string, string]> = [
    ['POST', '/fiscal/invoices', '/fiscal/invoices'],
    ['POST', '/fiscal/invoices/abc/refund', '/fiscal/invoices/:id/refund'],
    ['POST', '/fiscal/invoices/abc/copy', '/fiscal/invoices/:id/copy'],
    ['POST', '/fiscal/invoices/abc/resend', '/fiscal/invoices/:id/resend'],
    ['POST', '/fiscal/profiles', '/fiscal/profiles'],
    ['POST', '/print/jobs', '/print/jobs'],
    ['POST', '/orders/o-1/payments', '/orders/:id/payments'],
  ];

  it('the module is reported as not licensed, and the licence itself stays VALID and unlocked', async () => {
    const g = await activated();
    double.reissue({ modules: ['identity', 'tenancy', 'modules', 'subscription', 'orders'] });
    await g.licence.heartbeat();

    expect(g.modules.resolve({ tenantId: 't', moduleKey: 'fiscalization' })).toMatchObject({
      enabled: false,
      reason: 'MODULE_DISABLED_BY_CENTRAL',
    });
    expect(g.licence.evaluate().state).toBe('VALID');
    expect(await g.hardLock.getHardLockState()).toMatchObject({
      isLocked: false,
      reasonCode: 'OK',
    });
  });

  it.each(FISCAL_AND_PRINT)(
    'without the module, %s %s still passes the door (no route asks the module; only the lock gates)',
    async (method, url, pattern) => {
      const g = await activated();
      double.reissue({ modules: ['identity', 'tenancy', 'modules', 'subscription', 'orders'] });
      await g.licence.heartbeat();
      expect(await doorAnswer(g, method, url, pattern)).toBe(0);
    }
  );

  it('with no entitlement at all (never activated) the lock is ENTITLEMENT_MISSING', async () => {
    const g = gateway();
    expect(await g.hardLock.getHardLockState()).toMatchObject({
      isLocked: true,
      reasonCode: 'ENTITLEMENT_MISSING',
    });
  });

  it.each([
    ['POST', '/fiscal/invoices/abc/refund', '/fiscal/invoices/:id/refund'],
    ['POST', '/fiscal/invoices/abc/copy', '/fiscal/invoices/:id/copy'],
    ['POST', '/fiscal/invoices/abc/resend', '/fiscal/invoices/:id/resend'],
    ['POST', '/fiscal/profiles', '/fiscal/profiles'],
  ])('with no entitlement, %s %s is 423', async (method, url, pattern) => {
    const g = gateway();
    expect(await doorAnswer(g, method, url, pattern)).toBe(423);
  });

  it.each([
    ['POST', '/fiscal/invoices', '/fiscal/invoices'],
    ['POST', '/orders/o-1/payments', '/orders/:id/payments'],
  ])(
    'with no entitlement, %s %s passes the door like under any other lock (the service decides who may be issued)',
    async (method, url, pattern) => {
      const g = gateway();
      expect(await doorAnswer(g, method, url, pattern)).toBe(0);
    }
  );
});

describe('licence refresh', () => {
  it('a module switched off in a new revision is refused after the refresh', async () => {
    const g = await activated();
    expect(g.modules.resolve({ tenantId: 't', moduleKey: 'kds' }).enabled).toBe(true);

    double.reissue({ modules: ['identity', 'tenancy', 'modules', 'subscription', 'orders'] });
    // The heartbeat reports a newer revision, which pulls the licence.
    await g.licence.heartbeat();

    expect(g.store.getEnvelope()?.payload.revision).toBe(2);
    expect(g.modules.resolve({ tenantId: 't', moduleKey: 'kds' })).toMatchObject({
      enabled: false,
      reason: 'MODULE_DISABLED_BY_CENTRAL',
    });
    expect(g.modules.resolve({ tenantId: 't', moduleKey: 'orders' }).enabled).toBe(true);
  });

  it('asks with If-None-Match and keeps the licence on 304', async () => {
    const g = await activated();
    await g.licence.refreshLicence();
    expect(double.calls.at(-1)).toMatchObject({ path: '/v1/license', status: 304 });
    expect(g.licence.evaluate().state).toBe('VALID');
  });

  it('persists the verifier memory after every evaluation', async () => {
    const g = await activated();
    const issuedAt = g.store.getEnvelope()!.payload.issued_at;
    // Wipe what activation stored (raw, past the store's never-lower merge), so only
    // evaluate() itself can bring it back.
    db.prepare('UPDATE installation_licence SET memory = NULL').run();
    g.licence.evaluate();
    expect(g.store.getMemory()).toMatchObject({ highestRevision: 1, maxIssuedAt: issuedAt });

    nowMs += HOUR;
    double.reissue({});
    await g.licence.refreshLicence();
    g.licence.evaluate();
    expect(g.store.getMemory()).toMatchObject({
      highestRevision: 2,
      maxIssuedAt: new Date(nowMs).toISOString(),
    });
  });

  it('refuses a licence issued to another installation and keeps its own', async () => {
    const g = await activated();
    const foreign = double.signFor('99999999-9999-4999-8999-999999999999', {}, 5);

    expect(await g.licence.applyEnvelope(foreign)).toBe('invalid');
    expect(g.store.getEnvelope()?.payload.revision).toBe(1);
    expect(g.licence.evaluate().state).toBe('VALID');
  });

  it('a stored licence for another installation evaluates INVALID and locks', async () => {
    const g = await activated();
    const foreign = double.signFor('99999999-9999-4999-8999-999999999999', {}, 1);
    // As if the database had been copied from another restaurant's gateway.
    db.prepare('UPDATE installation_licence SET envelope = ?').run(JSON.stringify(foreign));

    expect(g.licence.evaluate()).toMatchObject({ state: 'INVALID', reason: 'wrong_installation' });
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(true);
  });

  it('acknowledges an older revision without applying it', async () => {
    const g = await activated();
    double.reissue({});
    await g.licence.refreshLicence();
    const old = double.signFor(g.store.getInstallationId()!, {}, 1);
    expect(await g.licence.applyEnvelope(old)).toBe('stale');
    expect(g.store.getEnvelope()?.payload.revision).toBe(2);
  });

  it('walks the key chain when a licence is signed by a key it does not trust yet', async () => {
    const g = await activated();
    nowMs += HOUR;
    double.rotateKey();
    double.reissue({});

    await g.licence.refreshLicence();

    expect(g.store.getEnvelope()?.payload.revision).toBe(2);
    expect(g.store.getKeySet()?.keys.map((k) => k.key_id)).toContain('key-2');
    expect(g.licence.evaluate().state).toBe('VALID');
  });
});

// ---- Task 10 review, fix round 1 ------------------------------------------------------------

describe('concurrent licence applies (review I1)', () => {
  it('two applies racing through the key walk end on the newer revision; server time is not lowered', async () => {
    const g = await activated();
    nowMs += HOUR;
    double.rotateKey();
    const installationId = g.store.getInstallationId()!;
    const rev6 = double.signFor(installationId, {}, 6);
    const rev5 = double.signFor(installationId, {}, 5);

    // Hold the second key request (the rev-5 apply's walk) until the rev-6 apply has finished.
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    double.keysHook = async (n) => {
      if (n === 1) await held;
    };

    const apply6 = g.licence.applyEnvelope(rev6);
    const apply5 = g.licence.applyEnvelope(rev5);
    expect(await apply6).toBe('applied');
    // A heartbeat lands while the rev-5 apply is still walking.
    const serverTime = new Date(nowMs + 60_000).toISOString();
    g.store.raiseLastServerTime(serverTime);
    release();
    expect(await apply5).toBe('stale');

    expect(g.store.getEnvelope()?.payload.revision).toBe(6);
    expect(g.store.getMemory()).toMatchObject({ highestRevision: 6, lastServerTime: serverTime });
  });

  it('the store never replaces a newer licence with an older one, and never lowers memory', async () => {
    const g = await activated();
    const installationId = g.store.getInstallationId()!;
    const rev3 = double.signFor(installationId, {}, 3);
    const rev2 = double.signFor(installationId, {}, 2);
    g.store.saveLicence(rev3, {
      highestRevision: 3,
      maxIssuedAt: rev3.payload.issued_at,
      lastServerTime: null,
    });
    g.store.saveLicence(rev2, { highestRevision: 2, maxIssuedAt: null, lastServerTime: null });
    expect(g.store.getEnvelope()?.payload.revision).toBe(3);
    expect(g.store.getMemory()).toMatchObject({
      highestRevision: 3,
      maxIssuedAt: rev3.payload.issued_at,
    });
  });
});

describe('activation key set (review M1)', () => {
  it('a key set in the activation response signed by an unrelated key is not trusted', async () => {
    double.forgeNextActivation();
    const g = gateway();
    const outcome = await g.licence.activate(double.issueActivationCode());

    expect(outcome).toMatchObject({ ok: false });
    expect(g.store.getKeySet()?.keys.map((k) => k.key_id)).not.toContain('attacker');
    expect(g.store.getKeySet()?.issued_at).toBe(double.rootKeySet().issued_at);
    expect(g.licence.evaluate().state).toBe('INVALID');
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(true);
  });
});

describe('transport hardening (review M2)', () => {
  it('refuses a plain-http Centralni admin address except localhost or the staging flag', () => {
    expect(() => new LicenceClient({ baseUrl: 'http://192.168.1.199:4100' })).toThrow(
      /CENTRAL_ADMIN_ALLOW_INSECURE/
    );
    expect(() => new LicenceClient({ baseUrl: 'https://centralni.example.rs' })).not.toThrow();
    expect(() => new LicenceClient({ baseUrl: 'http://localhost:4100' })).not.toThrow();
    expect(() => new LicenceClient({ baseUrl: 'http://127.0.0.1:4100' })).not.toThrow();
    expect(() => new LicenceClient({ baseUrl: 'http://[::1]:4100' })).not.toThrow();
    expect(
      () => new LicenceClient({ baseUrl: 'http://192.168.1.199:4100', allowInsecure: true })
    ).not.toThrow();
  });

  it('ignores a heartbeat serverTime more than 24 h ahead, so a glitch cannot brick the clock floor', async () => {
    const g = await activated();
    const before = g.store.getMemory().lastServerTime;
    double.serverTimeOverride = new Date(nowMs + 3 * DAY).toISOString();

    await g.licence.heartbeat();

    expect(g.store.getMemory().lastServerTime).toBe(before);
    expect(g.licence.evaluate().state).toBe('VALID');
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(false);
  });

  it('still takes a serverTime that is ahead but within 24 h', async () => {
    const g = await activated();
    const ahead = new Date(nowMs + 2 * HOUR).toISOString();
    double.serverTimeOverride = ahead;
    await g.licence.heartbeat();
    expect(g.store.getMemory().lastServerTime).toBe(ahead);
  });
});

describe('stored state hardening (review M3, M4, M8)', () => {
  it('a corrupt key file fails with a generic error that quotes none of its content', () => {
    const store = new LicenceStore(db, dataDir);
    fs.writeFileSync(
      path.join(dataDir, INSTALLATION_KEY_FILENAME),
      '{"privateKey":"SECRETSEEDVALUE'
    );
    let message = '';
    try {
      store.readSecret();
    } catch (err) {
      message = String((err as Error).message) + String((err as any).cause ?? '');
    }
    expect(message).toMatch(/installation-key\.json/);
    expect(message).not.toContain('SECRETSEEDVALUE');
  });

  it('re-validates a stored key set against the pinned root at startup', async () => {
    const g = await activated();
    const installationId = g.store.getInstallationId()!;
    // Someone with write access to the database swaps in their own key and licence.
    const forger = new ParentDouble(now());
    const forged = forger.signFor(installationId, { modules: ['everything'] }, 9);
    db.prepare('UPDATE installation_licence SET key_set = ?, envelope = ?').run(
      JSON.stringify(forger.rootKeySet()),
      JSON.stringify(forged)
    );

    const restarted = gateway();

    expect(restarted.licence.evaluate().state).toBe('INVALID');
    // Both sets name their key "root-1"; only the public key tells the forger's from the root.
    expect(restarted.store.getKeySet()?.keys[0].public_key).toBe(
      double.rootKeySet().keys[0].public_key
    );
    expect((await restarted.hardLock.forceRefresh()).isLocked).toBe(true);
  });

  it('a legitimately rotated key set survives the startup re-validation', async () => {
    const g = await activated();
    nowMs += HOUR;
    double.rotateKey();
    double.reissue({});
    await g.licence.refreshLicence();
    expect(g.licence.evaluate().state).toBe('VALID');

    const restarted = gateway({
      fetchImpl: (async () => {
        throw new TypeError('fetch failed');
      }) as unknown as typeof fetch,
    });
    expect(restarted.store.getKeySet()?.keys.map((k) => k.key_id)).toContain('key-2');
    expect(restarted.licence.evaluate().state).toBe('VALID');
  });

  it('unreadable stored licence JSON locks as verifier_state_corrupt instead of throwing', async () => {
    const g = await activated();
    db.prepare("UPDATE installation_licence SET envelope = '{not json'").run();

    expect(g.licence.evaluate()).toMatchObject({
      state: 'INVALID',
      reason: 'verifier_state_corrupt',
    });
    expect((await g.hardLock.forceRefresh()).isLocked).toBe(true);
  });
});

describe('hard lock unlocks only on explicit states (review M6)', () => {
  it('an unrecognised licence state locks', async () => {
    const licence = {
      evaluate: () =>
        ({
          state: 'SOMETHING_NEW',
          modules: [],
          activated: true,
          revoked: false,
          centralAdminReachable: true,
        }) as any,
    };
    const clock = { isRollbackSuspected: () => false, getLastTrustedTime: () => null };
    const lock = new HardLockManager(config, { licence, clock }, logger);
    expect((await lock.forceRefresh()).isLocked).toBe(true);
  });
});

describe('an invalid pinned root key set', () => {
  const ERROR = 'CENTRAL_ADMIN_ROOT_KEYSET nije ispravan skup ključeva (potpis: bad_signature).';

  it('locks an activated gateway as root_keyset_invalid, with a message that names the setting', async () => {
    await activated();
    const restarted = gateway({ rootKeySet: null, rootKeySetError: ERROR });
    expect(restarted.licence.evaluate()).toMatchObject({
      state: 'INVALID',
      reason: 'root_keyset_invalid',
    });
    const lock = await restarted.hardLock.forceRefresh();
    expect(lock.isLocked).toBe(true);
    expect(lock.reason).toMatch(/CENTRAL_ADMIN_ROOT_KEYSET/);
  });

  it('keeps no_trusted_keys for a pin that was never set', async () => {
    await activated();
    const restarted = gateway({ rootKeySet: null });
    expect(restarted.licence.evaluate().reason).toBe('no_trusted_keys');
  });

  it('tells activation why the pin was refused, and keeps the code', async () => {
    const g = gateway({ rootKeySet: null, rootKeySetError: ERROR });
    const outcome = await g.licence.activate(double.issueActivationCode());
    expect(outcome).toEqual({ ok: false, retryable: true, message: ERROR });
    expect(double.calls).toHaveLength(0);
  });
});

describe('parseRootKeySet', () => {
  it('accepts the GET /v1/keys output as is, raw JSON or base64', () => {
    const envelope = double.rootKeySetEnvelope();
    const expected = double.rootKeySet();
    expect(parseRootKeySet(JSON.stringify(envelope))).toEqual(expected);
    expect(parseRootKeySet(Buffer.from(JSON.stringify(envelope)).toString('base64'))).toEqual(
      expected
    );
    expect(parseRootKeySet(JSON.stringify(expected))).toEqual(expected);
  });

  it('refuses something that is not a key set', () => {
    expect(() => parseRootKeySet('{"hello":1}')).toThrow(/CENTRAL_ADMIN_ROOT_KEYSET/);
    expect(parseRootKeySet(undefined)).toBeNull();
    expect(parseRootKeySet('  ')).toBeNull();
  });

  describe('a pin copied from /v1/keys after a rotation', () => {
    // The newest set is signed by the previous key, which that same set already retires.
    const rotated = () => {
      double.rotateKey();
      return JSON.parse(JSON.stringify(double.latestKeySetEnvelope()));
    };

    it('is accepted: its signer is a key of the set itself', () => {
      const envelope = rotated();
      expect(
        envelope.payload.keys.find((k: any) => k.key_id === envelope.key_id).active_until
      ).not.toBeNull();
      expect(parseRootKeySet(JSON.stringify(envelope))).toEqual({
        issued_at: envelope.payload.issued_at,
        keys: envelope.payload.keys,
      });
    });

    it('lets the gateway activate and run a VALID licence', async () => {
      const g = gateway({ rootKeySet: parseRootKeySet(JSON.stringify(rotated())) });
      expect(await g.licence.activate(double.issueActivationCode())).toMatchObject({ ok: true });
      expect(g.licence.evaluate().state).toBe('VALID');
    });

    it('is refused when signed by a key that is not in the set', () => {
      const envelope = rotated();
      const forger = generateSigningKeyPair();
      const forged = signKeySet(envelope.payload, {
        keyId: 'forger',
        privateKeyPem: forger.privateKeyPem,
      });
      expect(() => parseRootKeySet(JSON.stringify(forged))).toThrow(/unknown_key/);
    });

    it('is refused when the signature was made by another key than the named signer', () => {
      const envelope = rotated();
      const forger = generateSigningKeyPair();
      const forged = signKeySet(envelope.payload, {
        keyId: envelope.key_id,
        privateKeyPem: forger.privateKeyPem,
      });
      expect(() => parseRootKeySet(JSON.stringify(forged))).toThrow(/bad_signature/);
    });

    it('is refused when the signature is damaged', () => {
      const envelope = rotated();
      const sig: string = envelope.signature;
      envelope.signature = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
      expect(() => parseRootKeySet(JSON.stringify(envelope))).toThrow(/bad_signature/);
    });

    it('is refused when the content was changed after signing', () => {
      const envelope = rotated();
      envelope.payload.keys[envelope.payload.keys.length - 1].public_key =
        generateSigningKeyPair().publicKey;
      expect(() => parseRootKeySet(JSON.stringify(envelope))).toThrow(/bad_signature/);
    });
  });
});

describe('a bare { issued_at, keys } pin after a key change', () => {
  const INSTALLATION = '99999999-9999-4999-8999-999999999999';
  const verdict = (pin: unknown, envelope: ReturnType<ParentDouble['signFor']>) =>
    evaluateLicense({
      envelope,
      installationId: INSTALLATION,
      keySet: parseRootKeySet(JSON.stringify(pin))!,
      memory: EMPTY_MEMORY,
      now: now(),
    });
  const bare = (set: { payload: { issued_at: string; keys: unknown } }) => ({
    issued_at: set.payload.issued_at,
    keys: set.payload.keys,
  });

  it('after a rotation: validates the licence signed by the old key and the one by the new', () => {
    const a = double.signFor(INSTALLATION);
    nowMs += HOUR;
    double.rotateKey();
    const b = double.signFor(INSTALLATION);
    const pin = bare(double.latestKeySetEnvelope());
    expect(verdict(pin, a).state).toBe('VALID');
    expect(verdict(pin, b).state).toBe('VALID');
  });

  it('after a revocation: the new key validates, a licence issued after the old key ended is unknown_key', () => {
    const a = double.signFor(INSTALLATION);
    nowMs += HOUR;
    double.rotateKey();
    const b = double.signFor(INSTALLATION);
    const pin = bare(double.latestKeySetEnvelope()) as { issued_at: string; keys: any[] };
    // Revoked: the old key stopped signing before licence A was issued.
    const revoked = {
      ...pin,
      keys: pin.keys.map((k) =>
        k.active_until === null
          ? k
          : { ...k, active_until: new Date(Date.parse(a.payload.issued_at) - HOUR).toISOString() }
      ),
    };
    expect(verdict(revoked, b).state).toBe('VALID');
    expect(verdict(revoked, a)).toMatchObject({ state: 'INVALID', reason: 'unknown_key' });
  });

  it('keeps a retired key retired: the pin is returned as given, nothing is reopened', () => {
    double.rotateKey();
    const pin = bare(double.latestKeySetEnvelope()) as { issued_at: string; keys: any[] };
    expect(pin.keys.some((k: any) => k.active_until !== null)).toBe(true);
    expect(parseRootKeySet(JSON.stringify(pin))).toEqual(pin);
  });

  it('refuses a pin whose every key is retired, so no later set could ever be accepted', () => {
    double.rotateKey();
    const pin = bare(double.latestKeySetEnvelope()) as { issued_at: string; keys: any[] };
    const allRetired = {
      ...pin,
      keys: pin.keys.map((k) => ({ ...k, active_until: k.active_until ?? pin.issued_at })),
    };
    expect(() => parseRootKeySet(JSON.stringify(allRetired))).toThrow(/nema otvorenog ključa/);
  });
});

describe('main.ts hands the pin outcome to the LicenceManager', () => {
  // Structural check, not a boot: bootstrap() needs the database, the network and the process.
  // It fails when the call is deleted or either value stops being passed on.
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.ts'), 'utf8');
  const options = main.slice(main.indexOf('new LicenceManager({'));
  const block = options.slice(0, options.indexOf('});'));

  it('reads the pin with loadRootKeySet from CENTRAL_ADMIN_ROOT_KEYSET', () => {
    expect(main).toMatch(/loadRootKeySet\(\s*config\.CENTRAL_ADMIN_ROOT_KEYSET\s*\)/);
  });

  it('passes both the key set and the error into new LicenceManager', () => {
    expect(block).toMatch(/\brootKeySet,/);
    expect(block).toMatch(/\brootKeySetError,/);
  });
});

describe('a bare { issued_at, keys } set is a pin shape, never an incoming set', () => {
  // Rewrites one JSON response of the parent; everything else passes through untouched.
  const tampering = (rewrite: (path: string, body: any) => unknown | undefined): typeof fetch =>
    (async (input: any, init?: any) => {
      const res = await double.fetch(input, init);
      const out = rewrite(new URL(String(input)).pathname, await res.clone().json());
      if (out === undefined) return res;
      return new Response(JSON.stringify(out), {
        status: res.status,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
  const bare = (set: { payload: { issued_at: string; keys: unknown } }) => ({
    issued_at: set.payload.issued_at,
    keys: set.payload.keys,
  });
  // Everything the gateway persists about trust: raw row plus the two store views.
  const trustState = (g: ReturnType<typeof gateway>) => ({
    row: db.prepare('SELECT * FROM installation_licence').all(),
    keySet: g.store.getKeySet(),
    chain: g.store.getKeyChain(),
  });
  const rotated = async () => {
    const g = await activated();
    nowMs += HOUR;
    double.rotateKey();
    return g;
  };

  it('syncKeys: a signed envelope from /v1/keys is accepted (control)', async () => {
    const g = await rotated();
    await g.licence.syncKeys();
    expect(g.store.getKeySet()?.keys.map((k) => k.key_id)).toContain('key-2');
    expect(g.store.getKeyChain()).toHaveLength(1);
  });

  it('syncKeys: the same set stripped to a bare { issued_at, keys } is refused and the store is untouched', async () => {
    const g = await rotated();
    const before = trustState(g);
    const fetched = double.latestKeySetEnvelope();
    const tampered = gateway({
      fetchImpl: tampering((path) =>
        path === '/v1/keys' ? { keySets: [bare(fetched)] } : undefined
      ),
    });

    await tampered.licence.syncKeys();

    expect(double.calls.filter((c) => c.path === '/v1/keys').length).toBeGreaterThan(0);
    expect(trustState(tampered)).toEqual(before);
    expect(tampered.store.getKeySet()?.keys.map((k) => k.key_id)).not.toContain('key-2');
  });

  it('activation: a bare set in response.keySet does not make a forged licence VALID, and nothing of it is stored', async () => {
    double.forgeNextActivation();
    const g = gateway({
      fetchImpl: tampering((path, body) =>
        path === '/v1/installations/activate' ? { ...body, keySet: bare(body.keySet) } : undefined
      ),
    });

    const outcome = await g.licence.activate(double.issueActivationCode());

    expect(outcome).toMatchObject({ ok: false });
    expect(g.store.getKeySet()).toEqual(double.rootKeySet());
    expect(g.store.getKeyChain()).toEqual([]);
    expect(g.licence.evaluate().state).toBe('INVALID');
  });

  it('opposite direction: the signed envelope is accepted incoming, and as a pin it still goes through parseRootKeySet', async () => {
    const g = await rotated();
    await g.licence.syncKeys();
    const envelope = JSON.parse(JSON.stringify(double.latestKeySetEnvelope()));
    expect(g.store.getKeyChain().at(-1)).toEqual(envelope);

    expect(parseRootKeySet(JSON.stringify(envelope))).toEqual(bare(envelope));
  });
});

describe('loadRootKeySet (what main.ts hands the LicenceManager)', () => {
  it('turns a broken pin into root_keyset_invalid with a message naming the setting', async () => {
    await activated();
    const envelope = JSON.parse(JSON.stringify(double.rootKeySetEnvelope()));
    envelope.payload.keys[0].public_key = generateSigningKeyPair().publicKey;
    const loaded = loadRootKeySet(JSON.stringify(envelope));
    expect(loaded.keySet).toBeNull();
    expect(loaded.error).toMatch(/CENTRAL_ADMIN_ROOT_KEYSET/);

    const restarted = gateway({ rootKeySet: loaded.keySet, rootKeySetError: loaded.error });
    expect(restarted.licence.evaluate()).toMatchObject({
      state: 'INVALID',
      reason: 'root_keyset_invalid',
    });
    expect((await restarted.hardLock.forceRefresh()).reason).toMatch(/CENTRAL_ADMIN_ROOT_KEYSET/);
  });

  it('reports no error for an unset pin and the parsed set for a good one', () => {
    expect(loadRootKeySet(undefined)).toEqual({ keySet: null, error: null });
    const good = loadRootKeySet(JSON.stringify(double.rootKeySetEnvelope()));
    expect(good).toEqual({ keySet: double.rootKeySet(), error: null });
  });
});

describe('the chain continues from a pin taken after a rotation', () => {
  const T0 = '2026-10-12T10:00:00.000Z';
  const T1 = '2026-10-13T10:00:00.000Z';
  const T2 = '2026-10-14T10:00:00.000Z';
  const pair1 = generateSigningKeyPair();
  const pair2 = generateSigningKeyPair();
  const pair3 = generateSigningKeyPair();
  const entry = (id: string, pub: string, until: string | null) => ({
    key_id: id,
    public_key: pub,
    active_from: T0,
    active_until: until,
  });
  const { privateKeyPem: pem1 } = pair1;
  // Set 2 is what GET /v1/keys prints after one rotation: signed by key-1, which it retires.
  const set2 = signKeySet(
    {
      type: 'keyset',
      issued_at: T1,
      keys: [entry('key-1', pair1.publicKey, T1), entry('key-2', pair2.publicKey, null)],
    },
    // Destructured first: passing the generated key inline trips the secret scanner's
    // generic-api-key rule although the key is created at runtime.
    { keyId: 'key-1', privateKeyPem: pem1 }
  );
  const next = (signer: { id: string; pem: string }) =>
    signKeySet(
      {
        type: 'keyset',
        issued_at: T2,
        keys: [
          entry('key-1', pair1.publicKey, T1),
          entry('key-2', pair2.publicKey, T2),
          entry('key-3', pair3.publicKey, null),
        ],
      },
      { keyId: signer.id, privateKeyPem: signer.pem }
    );

  it('refuses the next set when a RETIRED key signed it', () => {
    const pin = parseRootKeySet(JSON.stringify(set2))!;
    expect(acceptKeySet(next({ id: 'key-1', pem: pair1.privateKeyPem }), pin)).toMatchObject({
      ok: false,
      reason: 'unknown_key',
    });
  });

  it('accepts the next set when the open-ended key signed it', () => {
    const pin = parseRootKeySet(JSON.stringify(set2))!;
    expect(acceptKeySet(next({ id: 'key-2', pem: pair2.privateKeyPem }), pin)).toMatchObject({
      ok: true,
    });
  });
});

describe('a pinned set is checked the same way in both shapes', () => {
  const NOW = new Date('2026-10-13T10:00:00.000Z');
  const AT = '2026-10-13T09:00:00.000Z';
  const FROM = '2026-10-01T00:00:00.000Z';
  const kp = generateSigningKeyPair();
  const good = (id: string, until: string | null = null) => ({
    key_id: id,
    public_key: kp.publicKey,
    active_from: FROM,
    active_until: until,
  });
  const other = () => ({ ...good('key-2'), public_key: generateSigningKeyPair().publicKey });
  const shapes = (keys: any[], issuedAt = AT) => {
    const bare = JSON.stringify({ issued_at: issuedAt, keys });
    // signKeySet refuses to sign a malformed set, but an attacker or a buggy server is not bound
    // by the SDK's signer. Sign the canonical bytes directly, as signPayload does, so the signed
    // shape reaches checkShape with a VALID signature and only the structure is wrong.
    const payload = { type: 'keyset', issued_at: issuedAt, keys };
    const signature = sign(
      null,
      Buffer.from(canonicalize(payload), 'utf8'),
      createPrivateKey(kp.privateKeyPem)
    );
    const signed = JSON.stringify({
      format: 1,
      key_id: keys[0].key_id,
      payload,
      signature: toBase64Url(signature),
    });
    return { bare, signed };
  };
  const refused = (keys: any[], why: RegExp) => {
    const { bare, signed } = shapes(keys);
    expect(() => parseRootKeySet(bare, NOW)).toThrow(why);
    expect(() => parseRootKeySet(signed, NOW)).toThrow(why);
  };

  it('accepts a sound set in both shapes', () => {
    const { bare, signed } = shapes([good('key-1')]);
    expect(parseRootKeySet(bare, NOW)).toBeTruthy();
    expect(parseRootKeySet(signed!, NOW)).toBeTruthy();
  });

  it('refuses a duplicate key_id', () => {
    refused([good('key-1'), { ...other(), key_id: 'key-1' }], /duplikat key_id key-1/);
  });

  it('refuses active_from after active_until', () => {
    refused(
      [good('key-1', '2026-09-01T00:00:00.000Z'), other()],
      /active_from\/active_until od key-1/
    );
  });

  it('refuses a public_key that is not base64url of 32 bytes', () => {
    refused([good('key-1'), { ...other(), public_key: 'AAAA' }], /public_key od key-2/);
  });

  it('refuses a set with no open-ended key', () => {
    refused([good('key-1', '2026-10-02T00:00:00.000Z')], /otvoren/);
  });

  it('reports a set with no open-ended key as root_keyset_invalid', () => {
    const { bare } = shapes([good('key-1', '2026-10-02T00:00:00.000Z')]);
    const loaded = loadRootKeySet(bare, NOW);
    expect(loaded.keySet).toBeNull();
    expect(loaded.error).toMatch(/CENTRAL_ADMIN_ROOT_KEYSET/);
  });

  it('refuses a pin issued more than 24 h in the future, accepts one within', () => {
    const future = (h: number) =>
      shapes([good('key-1')], new Date(NOW.getTime() + h * 3600_000).toISOString());
    for (const h of [25]) {
      expect(() => parseRootKeySet(future(h).bare, NOW)).toThrow(/issued_at/);
      expect(() => parseRootKeySet(future(h).signed!, NOW)).toThrow(/issued_at/);
    }
    expect(parseRootKeySet(future(23).bare, NOW)).toBeTruthy();
    expect(parseRootKeySet(future(23).signed!, NOW)).toBeTruthy();
  });

  it('puts the 24 h limit exactly at 24 h: allowed at the limit, refused 1 ms past it', () => {
    const at = (offsetMs: number) =>
      shapes([good('key-1')], new Date(NOW.getTime() + 24 * 3600_000 + offsetMs).toISOString());
    expect(parseRootKeySet(at(0).bare, NOW)).toBeTruthy();
    expect(parseRootKeySet(at(0).signed!, NOW)).toBeTruthy();
    expect(() => parseRootKeySet(at(1).bare, NOW)).toThrow(/issued_at je više od 24 h/);
    expect(() => parseRootKeySet(at(1).signed!, NOW)).toThrow(/issued_at je više od 24 h/);
  });
});

// ---- Licensing matrix B4: a revoked installation and a rotated key, restarted with no network ----

describe('revoked and rotated keys across an offline restart', () => {
  const offlineFetch = (async () => {
    throw new TypeError('fetch failed');
  }) as unknown as typeof fetch;

  it('a revocation that arrived after a key rotation is still a lock after an offline restart, and the new key does not lift it', async () => {
    const g = await activated();
    nowMs += HOUR;
    double.rotateKey();
    double.reissue({});
    await g.licence.refreshLicence();
    expect(g.store.getKeySet()?.keys.map((k) => k.key_id)).toContain('key-2');
    expect(g.licence.evaluate().state).toBe('VALID');

    double.revoke(g.store.getInstallationId()!);
    await confirmRevocation(g);
    expect((await g.hardLock.forceRefresh()).reasonCode).toBe('INSTALLATION_REVOKED');

    const restarted = gateway({ fetchImpl: offlineFetch });
    expect(restarted.store.getKeySet()?.keys.map((k) => k.key_id)).toContain('key-2');
    expect(restarted.licence.evaluate()).toMatchObject({
      state: 'INVALID',
      reason: 'installation_revoked',
    });
    expect(await restarted.hardLock.forceRefresh()).toMatchObject({
      isLocked: true,
      reasonCode: 'INSTALLATION_REVOKED',
    });
    // A fresh licence signed by the new key, put in by hand or by the inbox, is not applied either.
    expect(await restarted.licence.applyEnvelope(double.reissue({}))).toBe('invalid');
    expect(restarted.licence.evaluate().reason).toBe('installation_revoked');
    // Offline there is nothing that can lift it: a heartbeat that cannot reach the parent changes nothing.
    await restarted.licence.heartbeat();
    expect((await restarted.hardLock.forceRefresh()).reasonCode).toBe('INSTALLATION_REVOKED');
  });

  it('a licence under a key the gateway never learned locks after an offline restart, and unlocks when the parent is back and the keys are fetched', async () => {
    const g = await activated();
    nowMs += HOUR;
    double.rotateKey();
    const next = double.reissue({});
    // The newer licence reached the database before its key did.
    db.prepare('UPDATE installation_licence SET envelope = ?').run(JSON.stringify(next));

    const restarted = gateway({ fetchImpl: offlineFetch });
    expect(restarted.licence.evaluate()).toMatchObject({ state: 'INVALID', reason: 'unknown_key' });
    expect(await restarted.hardLock.forceRefresh()).toMatchObject({
      isLocked: true,
      reasonCode: 'ENTITLEMENT_MISSING',
    });

    const back = gateway();
    expect(back.licence.evaluate().reason).toBe('unknown_key');
    await back.licence.syncKeys();
    expect(back.licence.evaluate().state).toBe('VALID');
    expect((await back.hardLock.forceRefresh()).isLocked).toBe(false);
    void g;
  });

  it('after an offline restart a revoked installation stays locked, and a reinstated one does not unlock without a new activation', async () => {
    const g = await activated();
    expect(g.licence.evaluate().state).toBe('VALID');
    double.revoke(g.store.getInstallationId()!);
    await confirmRevocation(g);

    const restarted = gateway({ fetchImpl: offlineFetch });
    expect(await restarted.hardLock.forceRefresh()).toMatchObject({
      isLocked: true,
      reasonCode: 'INSTALLATION_REVOKED',
    });
    // A confirmed revocation is stored and never lifts by itself: even when the parent reinstates the
    // installation and is reachable again, the till stays locked until the box is activated anew.
    double.reinstate(g.store.getInstallationId()!);
    const back = gateway();
    await back.licence.refreshLicence();
    expect((await back.hardLock.forceRefresh()).reasonCode).toBe('INSTALLATION_REVOKED');
  });
});
