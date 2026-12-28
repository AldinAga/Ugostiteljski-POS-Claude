import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/index.js';
import { createGateway } from '../core/gateway.js';
import { HardLockManager, installHardLock } from './hard-lock.js';
import type { HardLockState } from './hard-lock.js';

/**
 * The till's own list of what it asks the gateway (apps/pos-web/src/utils/tillLockRules.json) is
 * only worth anything while the real lock answers exactly that. This replays every listed call
 * against the real lock hooks in every locked state: the till test trusts this file's answers to
 * decide which controls it may offer, so a lock rule that moves fails here first.
 */
interface Rule {
  id: string;
  method: string;
  path: string;
  body?: Record<string, unknown>;
  answers: Record<string, number>;
}
const rules = JSON.parse(
  readFileSync(join(__dirname, '../../../pos-web/src/utils/tillLockRules.json'), 'utf8')
) as { states: string[]; actions: Rule[] };

const silent = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

const locked = (reasonCode: string, plainExpiry?: boolean): HardLockState => ({
  isLocked: true,
  reason: 'zaključano',
  reasonCode,
  allowlistedActions: [],
  ...(plainExpiry === undefined ? {} : { plainExpiry }),
});
const STATE_OF: Record<string, HardLockState> = {
  expired: locked('ENTITLEMENT_EXPIRED', true),
  suspended: locked('ENTITLEMENT_SUSPENDED', false),
  cancelled: locked('ENTITLEMENT_EXPIRED', false),
  revoked: locked('INSTALLATION_REVOKED', false),
  missing: locked('ENTITLEMENT_MISSING'),
};

const PAID: Record<string, string> = { 'o-paid': 't1/l1' };
const OPEN: Record<string, string> = { 'o-open': 't1/l1' };
const PRINTERS: Record<string, string> = { 'p-ok': 'l1' };
const key = (s: { tenantId: string; locationId: string }) => `${s.tenantId}/${s.locationId}`;

async function gatewayIn(state: HardLockState): Promise<FastifyInstance> {
  const lock = new HardLockManager(
    {} as Config,
    {
      isPaidOrder: (scope: { tenantId: string; locationId: string }, id: string) =>
        PAID[id] === key(scope),
      isOpenOrder: (scope: { tenantId: string; locationId: string }, id: string) =>
        OPEN[id] === key(scope),
      isLocationPrinter: (scope: { locationId: string }, id: string) =>
        PRINTERS[id] === scope.locationId,
    } as any,
    silent
  );
  vi.spyOn(lock, 'getHardLockState').mockResolvedValue(state);
  const app = createGateway({} as Config, silent);
  app.addHook('onRequest', async (request) => {
    (request as any).tenantId = 't1';
    (request as any).locationId = 'l1';
  });
  installHardLock(app, lock);
  // One catch-all stands in for every handler: the question is only whether the door opens.
  app.route({
    method: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
    url: '/*',
    handler: async () => ({ ok: true }),
  });
  await app.ready();
  return app;
}

describe('the till actions listed in tillLockRules.json against the real hard lock', () => {
  afterEach(() => vi.restoreAllMocks());

  it('lists every state the till test iterates', () => {
    expect(rules.states.sort()).toEqual(Object.keys(STATE_OF).sort());
  });

  describe.each(Object.keys(STATE_OF))('%s', (stateName) => {
    it.each(rules.actions.map((a) => [a.id, a] as const))('%s', async (_id, rule) => {
      const app = await gatewayIn(STATE_OF[stateName]!);
      try {
        const res = await app.inject({
          method: rule.method as 'GET' | 'POST',
          url: rule.path,
          ...(rule.body ? { payload: rule.body } : {}),
        });
        const expected = rule.answers[stateName] ?? rule.answers.all;
        expect(expected).toBeDefined();
        // 200 means the door opened; any 423 is the lock. Nothing else is a valid answer here.
        expect(res.statusCode).toBe(expected);
      } finally {
        await app.close();
      }
    });
  });
});
