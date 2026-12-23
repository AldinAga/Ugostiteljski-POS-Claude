/**
 * The whole life of a restaurant's licence, end to end on a real database: Central Admin's
 * verdict arrives through ParentSyncService (the only writer of tenant_licence_state), is stored,
 * and then LicenceGuard + LicenceStatusService answer from that stored row for real controller
 * routes. Steps: never licensed -> activation -> grace -> expiry by date -> renewal -> suspension
 * -> reinstatement -> cancellation (the parent's 'none') -> reinstatement -> revocation.
 *
 * What is NOT here, on purpose: the signature of the licence. cloud-api never verifies a
 * signature; it trusts the authenticated HTTPS answer of the parent (HttpParentLinkClient, bearer
 * token). Signed licences are verified by the site gateway, which has its own tests.
 * Revocation is also not something the parent can send: its verdict statuses are only
 * active / expired / suspended / none (LICENCE_STATUSES in parent-link.client.ts). 'revoked'
 * reaches the code only as the defensive subscription_status branch, which is what the last
 * step drives.
 */
import { randomUUID } from 'node:crypto';
import { ExecutionContext, HttpException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { sql } from 'drizzle-orm';
import * as fs from 'fs';
import * as path from 'path';
import {
  ParentLinkClient,
  type LicenceVerdict,
} from '../../src/modules/parent-link/parent-link.client';
import { ParentSyncService } from '../../src/modules/parent-link/parent-sync.service';
import { LicenceGuard } from '../../src/modules/licence/licence.guard';
import { LicenceStateService } from '../../src/modules/licence/licence-state.service';
import { LicenceStatusService } from '../../src/modules/licence/licence-status.service';
import { closePostgresTestDb, getPostgresTestDb } from './db';

const DAY = 86_400_000;
const iso = (ms: number) => new Date(Date.now() + ms).toISOString();

class FakeParent extends ParentLinkClient {
  verdict: LicenceVerdict = { status: 'none', modules: [], limits: {} };
  async changes(): Promise<never> {
    throw new Error('not used');
  }
  async checkLicence(): Promise<LicenceVerdict> {
    return this.verdict;
  }
  async getClient(): Promise<never> {
    throw new Error('not used');
  }
  async requestInstallation(): Promise<never> {
    throw new Error('not used');
  }
  async getOwnerInvite(): Promise<never> {
    throw new Error('not used');
  }
  async claimOwnerInvite(): Promise<never> {
    throw new Error('not used');
  }
}

interface FoundRoute {
  controller: any;
  handler: (...args: unknown[]) => unknown;
}

/** Finds real controller routes by "METHOD /path", the way the route matrix does. */
function findRoutes(wanted: string[]): Map<string, FoundRoute> {
  const found = new Map<string, FoundRoute>();
  const walk = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) return walk(full);
      return e.name.endsWith('.controller.ts') ? [full] : [];
    });
  for (const file of walk(path.resolve(__dirname, '../../src/modules'))) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const exported = require(file) as Record<string, unknown>;
    for (const ctrl of Object.values(exported)) {
      if (typeof ctrl !== 'function' || Reflect.getMetadata(PATH_METADATA, ctrl) === undefined) {
        continue;
      }
      const base = String(Reflect.getMetadata(PATH_METADATA, ctrl));
      const proto = ctrl.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const fn = proto[name];
        if (name === 'constructor' || typeof fn !== 'function') continue;
        const sub = Reflect.getMetadata(PATH_METADATA, fn);
        if (sub === undefined) continue;
        const verb = RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn) as number];
        for (const s of Array.isArray(sub) ? sub : [sub]) {
          const parts = ['', base, String(s)]
            .map((p) => p.replace(/^\/+|\/+$/g, ''))
            .filter(Boolean);
          const id = `${verb} /${parts.join('/')}`;
          if (wanted.includes(id)) found.set(id, { controller: ctrl, handler: fn as any });
        }
      }
    }
  }
  return found;
}

const ROUTES = {
  till: 'POST /payments', // @AllowBlockedLicence: pay a bill that is already open
  tillList: 'GET /orders', // @AllowBlockedLicence: find the open bills
  kitchenRead: 'GET /kds/board', // @AllowLapsedLicence only: readable after a genuine expiry
  newOrder: 'POST /orders', // no marker: always locked when the licence is not valid
  menu: 'GET /catalog/categories', // till set + guest allowed
  status: 'GET /licence/status', // @SkipLicence: answers in every state
} as const;

describe('Licence lifecycle (Central Admin verdict -> stored row -> guard and status)', () => {
  let db: Awaited<ReturnType<typeof getPostgresTestDb>>;
  let parent: FakeParent;
  let sync: ParentSyncService;
  let guard: LicenceGuard;
  let status: LicenceStatusService;
  let routes: Map<string, FoundRoute>;
  let tenantId: string;
  const subscriptionId = randomUUID();

  beforeAll(async () => {
    db = await getPostgresTestDb();
    routes = findRoutes(Object.values(ROUTES));
    guard = new LicenceGuard(new Reflector(), new LicenceStateService(db));
    status = new LicenceStatusService(db);
    parent = new FakeParent();
    sync = new ParentSyncService(db as any, parent, null as any);
    tenantId = randomUUID();
    await db.execute(
      sql`insert into tenants (id, name, slug) values (${tenantId}, 'Lifecycle', ${'lifecycle-' + tenantId})`
    );
  });
  afterAll(async () => {
    await closePostgresTestDb();
  });

  /** Runs one real route through the real guard; undefined = it answered. */
  async function hit(id: string, guest = false): Promise<HttpException | undefined> {
    const route = routes.get(id);
    if (!route) throw new Error(`route not found: ${id}`);
    const request: any = { tenantId, headers: {}, ...(guest ? { guestTableId: 'tbl1' } : {}) };
    const context = {
      getHandler: () => route.handler,
      getClass: () => route.controller,
      switchToHttp: () => ({ getRequest: () => request }),
    } as unknown as ExecutionContext;
    try {
      await guard.canActivate(context);
      return undefined;
    } catch (e) {
      return e as HttpException;
    }
  }
  const body = (e: HttpException | undefined) => e?.getResponse() as any;

  /** The parent answers with `verdict`; the hourly sweep path stores it. */
  async function parentSays(verdict: LicenceVerdict) {
    parent.verdict = verdict;
    await new Promise((r) => setTimeout(r, 5)); // checked_at must move forward between steps
    await sync.refreshLicence(tenantId, subscriptionId);
  }

  const active = (periodEndMs: number, graceMs: number): LicenceVerdict => ({
    status: 'active',
    subscriptionStatus: 'active',
    modules: ['orders', 'payments', 'kds'],
    limits: { locations: 2 },
    currentPeriodEnd: iso(periodEndMs),
    graceUntil: iso(graceMs),
  });

  /** Everything answers: the restaurant is licensed and inside its period or grace. */
  async function expectAllOpen() {
    for (const id of Object.values(ROUTES)) expect([id, await hit(id)]).toEqual([id, undefined]);
    expect(await hit(ROUTES.menu, true)).toBeUndefined();
  }

  it('1. never licensed: everything is locked (no_entitlement), the till too; /licence/status answers NONE', async () => {
    expect(body(await hit(ROUTES.till))).toMatchObject({ code: 'no_entitlement' });
    expect(body(await hit(ROUTES.tillList))).toMatchObject({ code: 'no_entitlement' });
    expect(body(await hit(ROUTES.kitchenRead))).toMatchObject({ code: 'no_entitlement' });
    expect(body(await hit(ROUTES.newOrder))).toMatchObject({ code: 'no_entitlement' });
    // A guest always gets the same body, whatever the reason (a diner learns nothing about the account).
    const guest = await hit(ROUTES.menu, true);
    expect(guest?.getStatus()).toBe(402);
    expect(body(guest)).toMatchObject({ code: 'licence_blocked' });
    expect(body(guest)).not.toHaveProperty('reason');
    expect(await hit(ROUTES.status)).toBeUndefined();
    expect(await status.getStatus(tenantId)).toMatchObject({ state: 'NONE', reason: null });
  });

  it('2. activation: a paid period inside its grace answers everything as VALID', async () => {
    await parentSays(active(20 * DAY, 27 * DAY));
    await expectAllOpen();
    expect(await status.getStatus(tenantId)).toMatchObject({
      state: 'VALID',
      reason: null,
      modules: ['orders', 'payments', 'kds'],
    });
  });

  it('3. grace: the paid period is over, the parent still allows grace: everything answers as GRACE', async () => {
    await parentSays(active(-2 * DAY, 5 * DAY));
    await expectAllOpen();
    expect(await status.getStatus(tenantId)).toMatchObject({ state: 'GRACE', reason: null });
  });

  it('4. expiry by date: grace passed without any new word from the parent: the kitchen and the till read and finish, new work is locked', async () => {
    // The parent still says "active" but its own grace_until is in the past: "don't know" never unlocks.
    await parentSays(active(-9 * DAY, -2 * DAY));
    expect(await hit(ROUTES.kitchenRead)).toBeUndefined();
    expect(await hit(ROUTES.till)).toBeUndefined();
    expect(await hit(ROUTES.tillList)).toBeUndefined();
    expect(await hit(ROUTES.menu, true)).toBeUndefined();
    for (const id of [ROUTES.newOrder]) {
      const e = await hit(id);
      expect(e?.getStatus()).toBe(402);
      expect(body(e)).toMatchObject({ code: 'subscription_expired', reason: 'expired' });
    }
    expect(await hit(ROUTES.status)).toBeUndefined();
    expect(await status.getStatus(tenantId)).toMatchObject({ state: 'EXPIRED', reason: 'expired' });
  });

  it("4b. the parent's own 'expired' verdict behaves like expiry by date", async () => {
    await parentSays({
      status: 'expired',
      subscriptionStatus: 'active',
      modules: [],
      limits: {},
      currentPeriodEnd: iso(-30 * DAY),
      graceUntil: iso(-23 * DAY),
    });
    expect(await hit(ROUTES.kitchenRead)).toBeUndefined();
    expect(body(await hit(ROUTES.newOrder))).toMatchObject({ reason: 'expired' });
  });

  it('5. renewal: a new paid period unlocks everything again', async () => {
    await parentSays(active(30 * DAY, 37 * DAY));
    await expectAllOpen();
    expect(await status.getStatus(tenantId)).toMatchObject({ state: 'VALID' });
  });

  it('6. suspension: everything is locked except the till on an open bill; the guest is refused with no reason; dates are hidden', async () => {
    await parentSays({
      status: 'suspended',
      subscriptionStatus: null,
      modules: [],
      limits: {},
      currentPeriodEnd: iso(30 * DAY),
      graceUntil: iso(37 * DAY),
    });
    const kitchen = await hit(ROUTES.kitchenRead);
    expect(kitchen?.getStatus()).toBe(402);
    expect(body(kitchen)).toMatchObject({ code: 'licence_blocked', reason: 'suspended' });
    expect(body(await hit(ROUTES.newOrder))).toMatchObject({
      code: 'licence_blocked',
      reason: 'suspended',
    });
    expect(await hit(ROUTES.till)).toBeUndefined();
    expect(await hit(ROUTES.tillList)).toBeUndefined();
    const guest = await hit(ROUTES.menu, true);
    expect(guest?.getStatus()).toBe(402);
    expect(body(guest)).not.toHaveProperty('reason');
    expect(await hit(ROUTES.status)).toBeUndefined();
    expect(await status.getStatus(tenantId)).toMatchObject({
      state: 'EXPIRED',
      reason: 'suspended',
      currentPeriodEnd: null,
      graceUntil: null,
    });
  });

  it('7. reinstatement after suspension: the parent says active again and everything opens', async () => {
    await parentSays(active(30 * DAY, 37 * DAY));
    await expectAllOpen();
  });

  it("8. cancellation (the parent's 'none'): everything locked as no_entitlement except the till on an open bill; the guest is refused", async () => {
    await parentSays({ status: 'none', modules: [], limits: {} });
    expect(body(await hit(ROUTES.kitchenRead))).toMatchObject({ code: 'no_entitlement' });
    expect(body(await hit(ROUTES.newOrder))).toMatchObject({ code: 'no_entitlement' });
    expect(await hit(ROUTES.till)).toBeUndefined();
    expect(await hit(ROUTES.tillList)).toBeUndefined();
    expect((await hit(ROUTES.menu, true))?.getStatus()).toBe(402);
    expect(await hit(ROUTES.status)).toBeUndefined();
    expect(await status.getStatus(tenantId)).toMatchObject({ state: 'NONE', reason: null });
  });

  it('9. a cancelled restaurant that subscribes again opens up fully', async () => {
    await parentSays(active(30 * DAY, 37 * DAY));
    await expectAllOpen();
  });

  it("10. revocation (defensive: the parent's verdict statuses cannot say 'revoked', only its subscription_status can): locked like a suspension, reason revoked", async () => {
    await parentSays({
      status: 'expired',
      subscriptionStatus: 'revoked',
      modules: [],
      limits: {},
      currentPeriodEnd: iso(-1 * DAY),
      graceUntil: iso(6 * DAY),
    });
    expect(body(await hit(ROUTES.kitchenRead))).toMatchObject({
      code: 'licence_blocked',
      reason: 'revoked',
    });
    expect(body(await hit(ROUTES.newOrder))).toMatchObject({ reason: 'revoked' });
    expect(await hit(ROUTES.till)).toBeUndefined();
    expect((await hit(ROUTES.menu, true))?.getStatus()).toBe(402);
    expect(await status.getStatus(tenantId)).toMatchObject({ state: 'EXPIRED', reason: 'revoked' });
  });

  it('an unreachable parent leaves the stored licence as it was (no lock, no unlock)', async () => {
    await parentSays(active(30 * DAY, 37 * DAY));
    const failing = new (class extends FakeParent {
      async checkLicence(): Promise<never> {
        throw new Error('network down');
      }
    })();
    const offline = new ParentSyncService(db as any, failing, null as any);
    await expect(offline.refreshLicence(tenantId)).rejects.toThrow('network down');
    await expectAllOpen();
  });
});
