import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_HARD_LOCK_ACTIONS, type Config } from '../config/index.js';
import { createGateway } from '../core/gateway.js';
import { HardLockManager, installHardLock } from './hard-lock.js';

/**
 * Opening, closing and reconciling a cash session pass the hard lock; cash movements and anything
 * that merely looks like those routes do not. The cloud marks exactly open / close / reconcile with
 * @AllowLapsedLicence + @AllowBlockedLicence (payment.controller.ts); POST .../movements has neither.
 * Real hard lock on a real Fastify gateway (installHardLock), as hard-lock.test.ts.
 */
const OPEN = '/api/backend/payments/cash-sessions';
const CLOSE = `${OPEN}/cs-1/close`;
const RECONCILE = `${OPEN}/cs-1/reconcile`;
const MOVEMENTS = `${OPEN}/cs-1/movements`;

// Every way the gateway can be locked. A cancelled subscription also carries ENTITLEMENT_EXPIRED
// and a suspended one ENTITLEMENT_SUSPENDED (see HardLockManager.classify).
const LOCK_STATES = [
  ['suspended', 'ENTITLEMENT_SUSPENDED'],
  ['cancelled or plain expiry', 'ENTITLEMENT_EXPIRED'],
  ['revoked installation', 'INSTALLATION_REVOKED'],
  ['clock tamper', 'CLOCK_TAMPER_SUSPECTED'],
] as const;

async function lockedGateway(
  config: Partial<Config>,
  reasonCode: string,
  reached: string[],
  info: Array<Record<string, any>> = []
): Promise<FastifyInstance> {
  const logger = {
    info: (obj: any) => void info.push(obj),
    warn: () => {},
    error: () => {},
    debug: () => {},
  } as any;
  const lock = new HardLockManager(config as Config, {} as any, logger);
  vi.spyOn(lock, 'getHardLockState').mockResolvedValue({
    isLocked: true,
    reason: 'zaključano',
    reasonCode,
    allowlistedActions: [],
  });
  const app = createGateway(config as Config, logger);
  installHardLock(app, lock);
  // The cloud proxy is one wildcard route, so the route table alone says nothing about the call.
  app.route({
    method: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    url: '/api/backend/*',
    handler: async (req) => {
      reached.push(`${req.method} ${req.url}`);
      return { ok: true };
    },
  });
  await app.ready();
  return app;
}

describe('hard lock: cash session open / close / reconcile', () => {
  let app: FastifyInstance | undefined;
  afterEach(async () => {
    await app?.close();
    app = undefined;
    vi.restoreAllMocks();
  });

  // The production default exactly as env-schema hands it over, and the unset case.
  const configs: Array<[string, Partial<Config>]> = [
    ['config default string', { ENTITLEMENT_HARD_LOCK_ACTIONS: DEFAULT_HARD_LOCK_ACTIONS }],
    ['unset', {}],
  ];

  describe.each(LOCK_STATES)('%s (%s)', (_label, reasonCode) => {
    it.each(configs)('open, close and reconcile pass with the %s', async (_c, config) => {
      const reached: string[] = [];
      app = await lockedGateway(config, reasonCode, reached);
      for (const [url, expected] of [
        [OPEN, 'POST'],
        [CLOSE, 'POST'],
        [RECONCILE, 'POST'],
      ] as const) {
        const res = await app.inject({ method: 'POST', url });
        expect(res.statusCode, url).toBe(200);
        expect(reached).toContain(`${expected} ${url}`);
      }
    });

    it('cash movements stay locked', async () => {
      const reached: string[] = [];
      app = await lockedGateway({}, reasonCode, reached);
      const res = await app.inject({ method: 'POST', url: MOVEMENTS });
      expect(res.statusCode).toBe(423);
      expect(res.json().requestedAction).toBe('unmapped_route');
      expect(reached).toEqual([]);
    });
  });

  it.each([
    ['movements of a session', 'POST', MOVEMENTS],
    ['an extra segment after open', 'POST', `${OPEN}/cs-1`],
    ['an extra segment after close', 'POST', `${CLOSE}/x`],
    ['an extra segment after reconcile', 'POST', `${RECONCILE}/x`],
    ['summary-like segment', 'POST', `${OPEN}/cs-1/summary`],
    ['close without an id', 'POST', `${OPEN}/close`],
    ['reconcile without an id', 'POST', `${OPEN}/reconcile`],
    ['an id with a slash', 'POST', `${OPEN}/a/b/close`],
    ['a trailing slash on open', 'POST', `${OPEN}/`],
    ['another tenant-style prefix', 'POST', `/x${OPEN}`],
    ['a sibling resource', 'POST', '/api/backend/payments'],
    ['a sibling under payments', 'POST', '/api/backend/payments/discounts'],
    ['a dot segment', 'POST', `${OPEN}/../discounts`],
    ['an escaped segment', 'POST', `${OPEN}/%63s-1/close`],
    ['DELETE on the open path', 'DELETE', OPEN],
    ['PUT on the open path', 'PUT', OPEN],
    ['PATCH on the open path', 'PATCH', OPEN],
    ['PATCH on close', 'PATCH', CLOSE],
    ['PUT on reconcile', 'PUT', RECONCILE],
    ['DELETE on close', 'DELETE', CLOSE],
  ])('stays 423: %s (%s %s)', async (_n, method, url) => {
    const reached: string[] = [];
    app = await lockedGateway(
      { ENTITLEMENT_HARD_LOCK_ACTIONS: DEFAULT_HARD_LOCK_ACTIONS },
      'ENTITLEMENT_SUSPENDED',
      reached
    );
    const res = await app.inject({ method: method as 'POST', url });
    expect(res.statusCode).toBe(423);
    expect(reached).toEqual([]);
  });

  it('a client header or body naming the action does not open movements', async () => {
    const reached: string[] = [];
    app = await lockedGateway({}, 'ENTITLEMENT_EXPIRED', reached);
    const res = await app.inject({
      method: 'POST',
      url: MOVEMENTS,
      headers: { 'x-action': 'cash_session' },
      payload: { action: 'cash_session' },
    });
    expect(res.statusCode).toBe(423);
  });

  it('writes the allowlist audit line with locked:true for each of the three routes', async () => {
    const reached: string[] = [];
    const info: Array<Record<string, any>> = [];
    app = await lockedGateway({}, 'ENTITLEMENT_SUSPENDED', reached, info);
    for (const url of [OPEN, CLOSE, RECONCILE]) {
      expect((await app.inject({ method: 'POST', url: `${url}?x=1` })).statusCode).toBe(200);
    }
    const passes = info.filter((e) => e.audit === 'hard_lock_allowlist_pass');
    expect(passes.map((e) => e.path)).toEqual([OPEN, CLOSE, RECONCILE]);
    for (const e of passes) {
      expect(e).toMatchObject({
        action: 'cash_session',
        method: 'POST',
        reasonCode: 'ENTITLEMENT_SUSPENDED',
        locked: true,
      });
    }
  });

  describe('the action is an ordinary list entry', () => {
    it('is in the default list, which is also the config default (they cannot drift)', () => {
      expect(DEFAULT_HARD_LOCK_ACTIONS.split(',')).toContain('cash_session');
    });

    it('an EXPLICIT list without cash_session is never widened: 423, on purpose', async () => {
      const reached: string[] = [];
      app = await lockedGateway(
        {
          ENTITLEMENT_HARD_LOCK_ACTIONS:
            'close_order,print_receipt,login,logout,refresh_entitlement,subscription_status,health,kds_bump',
        },
        'ENTITLEMENT_EXPIRED',
        reached
      );
      for (const url of [OPEN, CLOSE, RECONCILE]) {
        expect((await app.inject({ method: 'POST', url })).statusCode).toBe(423);
      }
      expect(reached).toEqual([]);
    });

    it('an explicit list that names cash_session passes', async () => {
      const reached: string[] = [];
      app = await lockedGateway(
        { ENTITLEMENT_HARD_LOCK_ACTIONS: 'cash_session' },
        'ENTITLEMENT_EXPIRED',
        reached
      );
      expect((await app.inject({ method: 'POST', url: OPEN })).statusCode).toBe(200);
    });
  });
});
