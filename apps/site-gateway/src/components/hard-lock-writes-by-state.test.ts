import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/index.js';
import { HardLockManager, hardLockAllowlist, installHardLock } from './hard-lock.js';
import type { HardLockDeps, HardLockState } from './hard-lock.js';

/**
 * Owner decision: while the licence is suspended, revoked or cancelled the till may only take
 * payment for a bill that is already open (and login, logout, print); a real expiry keeps the same
 * write rules but leaves reads open. hard-lock.test.ts proves the refused-writes table under ONE
 * lock state and fiscal-pay-print-under-lock.test.ts covers pay/fiscal/print for three reasons;
 * this file runs the whole write table under EVERY lock state, so a route added to the allow-list
 * for one reason (or a state that falls out of the lock) fails here.
 *
 * Real: installHardLock's hooks and the allow-list from hardLockAllowlist (the default config).
 * Stubbed: the handlers (reaching one means the lock let the request in) and the verdict itself.
 */

const STATES: Array<[string, HardLockState]> = [
  ['suspended', lock('ENTITLEMENT_SUSPENDED', false)],
  ['revoked', lock('INSTALLATION_REVOKED', false)],
  ['cancelled', lock('ENTITLEMENT_EXPIRED', false)],
  ['an expiry not marked plain (fails closed)', lock('ENTITLEMENT_EXPIRED')],
  [
    'suspended under a clock rollback',
    { ...lock('CLOCK_TAMPER_SUSPECTED', false), underlyingBlocked: true },
  ],
  ['a real expiry', lock('ENTITLEMENT_EXPIRED', true)],
  ['a rolled-back clock over a licence that is not blocked', lock('CLOCK_TAMPER_SUSPECTED', false)],
];

function lock(reasonCode: string, plainExpiry?: boolean): HardLockState {
  return {
    isLocked: true,
    reason: 'zaključano',
    reasonCode,
    allowlistedActions: [],
    ...(plainExpiry === undefined ? {} : { plainExpiry }),
  };
}

/** Writes that make a new bill, change an open one or touch money apart from paying it. */
const REFUSED_WRITES: Array<['POST' | 'PATCH' | 'DELETE', string]> = [
  ['POST', '/orders'],
  ['POST', '/orders/o-1/items'],
  ['POST', '/orders/o-1/items/i-1/void'],
  ['POST', '/orders/o-1/payments/p-1/void'],
  ['POST', '/api/backend/orders'],
  ['POST', '/api/backend/orders/o-1/items'],
  ['PATCH', '/api/backend/orders/o-1/status'],
  ['POST', '/api/backend/orders/o-1/force-close'],
  ['POST', '/api/backend/orders/o-1/close'],
  ['POST', '/api/backend/payments/p-1/void'],
  ['POST', '/api/backend/payments/cash-sessions'],
  ['DELETE', '/orders/o-1'],
];

describe('hard lock: the write table under every lock state', () => {
  let app: FastifyInstance;
  let reached: string[];
  let state: HardLockState;

  beforeEach(async () => {
    reached = [];
    const config = {} as Config;
    const allowlist = hardLockAllowlist(config);
    const manager = new HardLockManager(
      config,
      {} as HardLockDeps,
      {
        info: () => {},
        warn: () => {},
        error: () => {},
        debug: () => {},
      } as any
    );
    vi.spyOn(manager, 'getHardLockState').mockImplementation(async () => ({
      ...state,
      allowlistedActions: allowlist,
    }));

    app = Fastify();
    installHardLock(app, manager);
    const record = (name: string) => async () => {
      reached.push(name);
      return { ok: true };
    };
    app.post('/orders/:id/payments', record('pay'));
    app.post('/api/backend/auth/login', record('login'));
    app.post('/api/backend/auth/logout', record('logout'));
    for (const [method, url] of REFUSED_WRITES) {
      const path = url.replace(
        /o-1|i-1|p-1/g,
        (m) => ({ 'o-1': ':oid', 'i-1': ':iid', 'p-1': ':pid' })[m]!
      );
      app.route({ method, url: path, handler: record(`${method} ${url}`) });
    }
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  describe.each(STATES)('%s', (_name, locked) => {
    beforeEach(() => {
      state = locked;
    });

    it.each(REFUSED_WRITES)('%s %s is refused and never reaches a handler', async (method, url) => {
      const res = await app.inject({ method, url });
      expect(res.statusCode).toBe(423);
      expect(res.json()).toMatchObject({ error: 'Locked', reasonCode: locked.reasonCode });
      expect(reached).toEqual([]);
    });

    it('paying a bill that is already open still passes', async () => {
      const res = await app.inject({ method: 'POST', url: '/orders/o-1/payments' });
      expect(res.statusCode).toBe(200);
      expect(reached).toEqual(['pay']);
    });

    it('the cashier can still log in and out to finish it', async () => {
      expect(
        (await app.inject({ method: 'POST', url: '/api/backend/auth/login' })).statusCode
      ).toBe(200);
      expect(
        (await app.inject({ method: 'POST', url: '/api/backend/auth/logout' })).statusCode
      ).toBe(200);
    });
  });

  it('negative control: with the licence in order the same writes reach their handlers', async () => {
    state = { isLocked: false, reason: 'OK', reasonCode: 'OK', allowlistedActions: [] };
    for (const [method, url] of REFUSED_WRITES) {
      const res = await app.inject({ method, url });
      expect(res.statusCode, `${method} ${url}`).toBe(200);
    }
    expect(reached).toHaveLength(REFUSED_WRITES.length);
  });
});
