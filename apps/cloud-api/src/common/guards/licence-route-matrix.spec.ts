/**
 * Route x licence-state matrix. EVERY route of every controller is run through the real
 * LicenceGuard (and ModuleGuard) for each licence state, built from the stored row by the real
 * resolveLicence, and the outcome is compared with the table below (the owner's rules, see
 * docs/licence-402-contract-for-clients.md and the owner decisions of 2026-12-22):
 *
 *   - VALID / GRACE: every route answers.
 *   - genuine expiry: the routes marked @AllowLapsedLicence answer (reading + finishing).
 *   - suspended / revoked / cancelled / unknown: locked, except the till set
 *     (@AllowBlockedLicence: see, pay and close a bill that is already open).
 *   - the parent's own 'none' (how a cancelled subscription arrives): same as a block.
 *   - never licensed (no row): everything locked.
 *   - routes that bypass the licence (login, health, GET /licence/status, GET /auth/me) answer always.
 *
 * Limits: a route's class is read from the same decorators the guard reads, so this file does
 * NOT prove a marker sits on the right route (the recorded list in
 * lapsed-licence-locked-routes.json, checked below and by lapsed-licence-routes.spec.ts, is what
 * pins that). It proves the guard chain answers each class as the table says in every state, so a
 * change to the guards cannot slip by. Routes marked @SkipAuth skip the licence guard, so
 * checks made inside a service (for example the offline KDS bump) are not covered here.
 */
import { HttpException, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import * as fs from 'fs';
import * as path from 'path';
import { LicenceGuard } from '../../modules/licence/licence.guard';
import { resolveLicence } from '../../modules/licence/licence-state.service';
import { SKIP_LICENCE_KEY } from '../../modules/licence/skip-licence.decorator';
import { ModuleGuard } from './module.guard';
import { MODULE_KEY } from './module.decorator';
import { collectDependencyChain } from './module-access';
import { SKIP_AUTH_KEY } from './jwt-auth.decorator';
import { ALLOW_LAPSED_LICENCE_KEY } from './lapsed-licence.decorator';
import { ALLOW_BLOCKED_LICENCE_KEY } from './blocked-licence.decorator';

type RouteClass = 'bypass' | 'locked' | 'expiry-read' | 'till';

interface Route {
  id: string;
  cls: RouteClass;
  controller: any;
  handler: (...args: unknown[]) => unknown;
  module?: string;
}

const NOW = new Date('2026-12-23T10:00:00Z');
const FUTURE = new Date('2027-01-23T10:00:00Z');
const PAST = new Date('2026-11-01T10:00:00Z');

/** The stored rows (what ParentSyncService writes) for each state, resolved by the real code. */
const row = (status: string | null, extra: Record<string, unknown> = {}) => ({
  status,
  modules: [],
  limits: {},
  currentPeriodEnd: null,
  graceUntil: null,
  ...extra,
});

interface StateCase {
  name: string;
  licence: ReturnType<typeof resolveLicence>;
  /** 'all' = every route answers; otherwise the 402 a locked route gives. */
  lock?: { code: string; reason?: string };
  lapsedReadable?: boolean;
  /** Do the till-set routes still answer in this state? */
  till: boolean;
}

const states: StateCase[] = [
  {
    name: 'VALID',
    licence: resolveLicence(row('active', { graceUntil: FUTURE, currentPeriodEnd: FUTURE }), NOW),
    till: true,
  },
  {
    name: 'GRACE',
    licence: resolveLicence(row('active', { graceUntil: FUTURE, currentPeriodEnd: PAST }), NOW),
    till: true,
  },
  {
    name: 'expired (genuine)',
    licence: resolveLicence(row('expired', { subscriptionStatus: 'active' }), NOW),
    lock: { code: 'subscription_expired', reason: 'expired' },
    lapsedReadable: true,
    till: true,
  },
  {
    name: 'suspended',
    licence: resolveLicence(row('suspended'), NOW),
    lock: { code: 'licence_blocked', reason: 'suspended' },
    till: true,
  },
  {
    name: 'revoked',
    licence: resolveLicence(row('revoked'), NOW),
    lock: { code: 'licence_blocked', reason: 'revoked' },
    till: true,
  },
  {
    name: 'cancelled',
    licence: resolveLicence(row('cancelled'), NOW),
    lock: { code: 'licence_blocked', reason: 'cancelled' },
    till: true,
  },
  {
    name: 'unknown status',
    licence: resolveLicence(row('something-new'), NOW),
    lock: { code: 'licence_blocked', reason: 'unknown' },
    till: true,
  },
  {
    name: "parent 'none' (cancelled subscription)",
    licence: resolveLicence(row('none'), NOW),
    lock: { code: 'no_entitlement' },
    till: true,
  },
  {
    name: 'never licensed (no row)',
    licence: resolveLicence(undefined, NOW),
    lock: { code: 'no_entitlement' },
    till: false,
  },
];

function controllerFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return controllerFiles(full);
    return e.name.endsWith('.controller.ts') ? [full] : [];
  });
}

function routes(): Route[] {
  const out: Route[] = [];
  for (const file of controllerFiles(path.resolve(__dirname, '../../modules'))) {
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
        const flag = (key: string) =>
          Reflect.getMetadata(key, fn) === true || Reflect.getMetadata(key, ctrl) === true;
        const bypass = flag(SKIP_AUTH_KEY) || flag(SKIP_LICENCE_KEY);
        const blocked = Reflect.getMetadata(ALLOW_BLOCKED_LICENCE_KEY, fn) === true;
        const lapsed = Reflect.getMetadata(ALLOW_LAPSED_LICENCE_KEY, fn) === true;
        const cls: RouteClass = bypass
          ? 'bypass'
          : blocked
            ? 'till'
            : lapsed
              ? 'expiry-read'
              : 'locked';
        const module = (Reflect.getMetadata(MODULE_KEY, fn) ??
          Reflect.getMetadata(MODULE_KEY, ctrl)) as string | undefined;
        for (const s of Array.isArray(sub) ? sub : [sub]) {
          const join = ['', base, String(s)]
            .map((p) => p.replace(/^\/+|\/+$/g, ''))
            .filter(Boolean);
          out.push({
            id: `${verb} /${join.join('/')}`,
            cls,
            controller: ctrl,
            handler: fn as Route['handler'],
            module,
          });
        }
      }
    }
  }
  return out;
}

const all = routes();

async function run(route: Route, licence: ReturnType<typeof resolveLicence>, guest = false) {
  const request: any = {
    tenantId: 't1',
    headers: {},
    ...(guest ? { guestTableId: 'tbl1' } : {}),
  };
  const context = {
    getHandler: () => route.handler,
    getClass: () => route.controller,
    switchToHttp: () => ({ getRequest: () => request }),
  } as any;
  const licenceGuard = new LicenceGuard(new Reflector(), {
    getForTenant: async () => licence,
  } as any);
  try {
    await licenceGuard.canActivate(context);
  } catch (e) {
    return e as HttpException;
  }
  // The module tier sees what the licence guard left on the request. A VALID/GRACE licence carries
  // the modules it was sold; give it the whole dependency chain the route needs.
  if (route.module && request.licence) {
    if (request.licence.state === 'VALID' || request.licence.state === 'GRACE') {
      request.licence = {
        ...request.licence,
        modules: new Set(collectDependencyChain(route.module as any)),
      };
    }
    const moduleGuard = new ModuleGuard(new Reflector(), {} as any);
    (moduleGuard as any).checkOverrides = jest.fn(async () => undefined);
    try {
      await moduleGuard.canActivate(context);
    } catch (e) {
      return e as HttpException;
    }
  }
  return undefined;
}

describe('licence route matrix', () => {
  it('scanned a realistic number of routes in every class', () => {
    expect(all.length).toBeGreaterThan(150);
    for (const cls of ['bypass', 'locked', 'expiry-read', 'till'] as RouteClass[]) {
      expect(all.filter((r) => r.cls === cls).length).toBeGreaterThan(0);
    }
  });

  it('the class of every route agrees with the recorded decisions (a new route has to be classified)', () => {
    const recorded = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, 'lapsed-licence-locked-routes.json'), 'utf8')
    ) as { locked: string[]; bypassLicence: string[] };
    const wrong = all
      .filter((r) => {
        if (r.cls === 'bypass') return !recorded.bypassLicence.includes(r.id);
        if (r.cls === 'locked') return !recorded.locked.includes(r.id);
        // Marked routes are the ones the recorded file does NOT list as locked or bypassing.
        return recorded.locked.includes(r.id) || recorded.bypassLicence.includes(r.id);
      })
      .map((r) => `${r.id} (${r.cls})`);
    expect(wrong).toEqual([]);
    const known = new Set(all.map((r) => r.id));
    expect(recorded.locked.filter((id) => !known.has(id))).toEqual([]);
  });

  // A QR guest token never gets the till set: under a block or no licence every non-bypass route
  // answers it 402 with no reason; under a genuine expiry it reads like the other clients do.
  it.each(states.map((s) => [s.name, s] as const))(
    '%s, with a QR guest token',
    async (_n, state) => {
      const wrong: string[] = [];
      for (const r of all) {
        const err = await run(r, state.licence, true);
        const guestLocked = state.lock && state.lock.reason !== 'expired';
        if (r.cls === 'bypass' || !guestLocked) {
          // Same as staff: expiry opens the marked routes only, valid opens everything.
          const staffErr = await run(r, state.licence, false);
          if (!!err !== !!staffErr) wrong.push(`${r.id}: guest and staff answer differently`);
          continue;
        }
        if (!err || err.getStatus() !== 402) {
          wrong.push(`${r.id}: guest expected 402, got ${err ? err.getStatus() : 'pass'}`);
        } else if ('reason' in (err.getResponse() as object)) {
          wrong.push(`${r.id}: guest 402 must carry no reason`);
        }
      }
      expect(wrong).toEqual([]);
    }
  );

  it.each(states.map((s) => [s.name, s] as const))('%s', async (_name, state) => {
    const wrong: string[] = [];
    for (const r of all) {
      const err = await run(r, state.licence);
      let expected: 'pass' | 'locked';
      if (!state.lock || r.cls === 'bypass') expected = 'pass';
      else if (r.cls === 'till') expected = state.till ? 'pass' : 'locked';
      else if (r.cls === 'expiry-read') expected = state.lapsedReadable ? 'pass' : 'locked';
      else expected = 'locked';

      if (expected === 'pass') {
        if (err) wrong.push(`${r.id}: expected to answer, got ${err.getStatus()}`);
        continue;
      }
      if (!err || err.getStatus() !== 402) {
        wrong.push(`${r.id}: expected 402, got ${err ? err.getStatus() : 'pass'}`);
        continue;
      }
      const body = err.getResponse() as any;
      if (body.code !== state.lock!.code || body.reason !== state.lock!.reason) {
        wrong.push(
          `${r.id}: expected ${state.lock!.code}/${state.lock!.reason}, got ${body.code}/${body.reason}`
        );
      }
    }
    expect(wrong).toEqual([]);
  });

  // The whole point of the licence: under a suspension or an expiry nothing that changes data runs,
  // except what is named here. A new mutating route that answers under a block fails this list
  // (add it only with a reason), and so does one that is on the list but no longer answers.
  const MUTATING = /^(POST|PUT|PATCH|DELETE) /;
  // Sign-in, device pairing and heartbeat, the sync intake (its service refuses new orders itself),
  // webhooks, internal jobs, and the till set that lets an open bill be paid and closed.
  const MAY_CHANGE_DATA_UNDER_A_BLOCK: string[] = [
    'DELETE /internal/demo-tenants/:id',
    'POST /auth/login',
    'POST /auth/login/discover',
    'POST /auth/logout',
    'POST /auth/owner-activation',
    'POST /auth/register',
    'POST /delivery/:platform/webhook',
    'POST /devices/:id/heartbeat',
    'POST /devices/:id/update-channel',
    'POST /devices/gateway-claims/status',
    'POST /devices/pairing-codes/redeem',
    'POST /devices/terminal-requests',
    'POST /devices/terminal-requests/acknowledge',
    'POST /devices/terminal-requests/unapplied',
    'POST /devices/terminal-requests/withdraw',
    'POST /employees/verify-manager-pin',
    'POST /employees/verify-pin',
    'POST /fiscal/storno-approval-threshold/acknowledge',
    'POST /guest/session',
    'POST /internal/demo-tenants',
    'POST /internal/demo-tenants/:id/reset',
    'POST /internal/jobs/daily-summary',
    'POST /internal/jobs/parent-feed',
    'POST /internal/jobs/parent-licence-sweep',
    'POST /onboarding/devices/where',
    'POST /onboarding/gateways/announce',
    'POST /onboarding/locate',
    'POST /orders/:id/close',
    'POST /payments',
    'POST /payments/cash-sessions',
    'POST /payments/cash-sessions/:id/close',
    'POST /payments/cash-sessions/:id/reconcile',
    'POST /sync/events',
    'POST /sync/orders/:orderId/adopt',
    'POST /sync/orders/:orderId/release',
    'POST /telemetry/crash',
  ];
  // A genuine expiry also lets the kitchen and the pass finish what is already open.
  const EXPIRY_ALSO = [
    'PATCH /kds/items/:itemId/bump',
    'PATCH /orders/:id/status',
    'POST /auth/ws-ticket',
  ];

  it.each(states.filter((st) => st.lock).map((st) => [st.name, st] as const))(
    'under %s only the named mutating routes answer',
    async (_name, state) => {
      const answering: string[] = [];
      for (const r of all) {
        if (!MUTATING.test(r.id)) continue;
        if (!(await run(r, state.licence))) answering.push(r.id);
      }
      const tillOnly = [
        'POST /orders/:id/close',
        'POST /payments',
        'POST /payments/cash-sessions',
        'POST /payments/cash-sessions/:id/close',
        'POST /payments/cash-sessions/:id/reconcile',
      ];
      // Never licensed has no till set: nothing at all is let through to pay a bill.
      const base = state.till
        ? MAY_CHANGE_DATA_UNDER_A_BLOCK
        : MAY_CHANGE_DATA_UNDER_A_BLOCK.filter((id) => !tillOnly.includes(id));
      const allowed = state.lock!.reason === 'expired' ? [...base, ...EXPIRY_ALSO] : base;
      expect(answering.sort()).toEqual([...allowed].sort());
    }
  );
});
