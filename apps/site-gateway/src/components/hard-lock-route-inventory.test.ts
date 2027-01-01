import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/index.js';
import { HardLockManager, hardLockAllowlist, installHardLock } from './hard-lock.js';
import type { HardLockDeps, HardLockState } from './hard-lock.js';

/**
 * Every route the gateway registers that changes something (POST, PUT, PATCH, DELETE), read from
 * the source, against what the hard lock does with it in every lock state.
 *
 * hard-lock-writes-by-state.test.ts proves a HAND-WRITTEN table of the till's calls. A route added
 * later is in no table, so nobody decided what the lock does with it: it is locked only because
 * the lock refuses what it does not know, and an allow-list entry added for one route can open
 * another by accident. This test fails on a route that has no row below, and on a row whose route
 * is gone, so adding a mutating route forces the question "what may it do under a lock?".
 *
 * The till's own calls through the cloud proxy (`/api/backend/*`, forwarded wholesale) are not
 * registered one by one, so a few samples stand in for them.
 *
 * Real: installHardLock's hooks and the default allow-list. Stubbed: the handlers (reaching one
 * means the lock let the request in) and the licence verdict.
 */

type Kind =
  /** 423 under every lock state: nothing here may run while the licence is locked. */
  | 'locked'
  /** Opens in every state: how a locked gateway re-binds to the Centralni admin, reports health. */
  | 'exempt'
  /** Listed in ALLOWLISTED_ROUTES under an action the default config allows. */
  | 'allowlisted'
  /**
   * The door opens (allow-listed), but a second stage refuses what it cannot prove: POST /print/jobs
   * prints only the receipt of a paid bill of this till's location (hardLockPreHandler), so a call
   * without one is 423. The receipt cases are in fiscal-pay-print-under-lock.test.ts.
   */
  | 'allowlisted-checked'
  /** Passes only where the kitchen gate lets a read through (a plain expiry), 423 otherwise. */
  | 'kds-read'
  /** The approved fiscal storno exception for expiry and suspension. */
  | 'storno';

const ROUTES: Record<string, Kind> = {
  // Licence, link and pairing handshake: the way back from a lock.
  'POST /hard-lock/refresh': 'exempt',
  'POST /api/hard-lock/refresh': 'exempt',
  'POST /api/entitlement/refresh': 'exempt',
  'POST /api/cloud-link': 'exempt',
  'POST /api/pairing/adopt': 'exempt',
  'POST /api/pairing/requests': 'exempt',
  'POST /api/pairing/requests/:id/approve-local': 'exempt',
  // An order already open in the cloud must still be taken over so it can be paid.
  'POST /orders/:localOrderId/adopt': 'exempt',

  // Finishing a bill that is already open.
  'POST /orders/:localOrderId/payments': 'allowlisted',
  'POST /print/jobs': 'allowlisted-checked',
  'POST /fiscal/invoices': 'allowlisted',
  'PATCH /api/backend/kds/items/:itemId/bump': 'allowlisted',

  // The ticket for the kitchen socket: a read in everything but its verb.
  'POST /api/ws-ticket': 'kds-read',
  'POST /fiscal/invoices/:id/refund': 'storno',

  // Everything below changes data or configuration and stays refused.
  'POST /orders': 'locked',
  'POST /orders/:localOrderId/items': 'locked',
  'POST /orders/:localOrderId/items/:itemId/void': 'locked',
  'POST /orders/:localOrderId/send-to-kitchen': 'locked',
  'POST /orders/:localOrderId/payments/:paymentId/void': 'locked',
  'POST /print/jobs/:id/reprint': 'locked',
  'POST /print/reprint': 'locked',
  'POST /printers': 'locked',
  'POST /fiscal/invoices/:id/resend': 'locked',
  'POST /fiscal/invoices/:id/copy': 'locked',
  'POST /fiscal/profiles': 'locked',
  // A bill preview ("NIJE FISKALNI RAČUN") that records itself; nothing a locked till needs to finish
  // an open bill, so it is locked with every other write that is not the close.
  'POST /fiscal/proforma': 'locked',
  // Switching the location's test mode is the owner's act at an unlocked gateway.
  'PUT /fiscal/training-mode': 'locked',
  'PATCH /api/backend/kds/items/:itemId/recall': 'locked',
  'POST /api/backup/run': 'locked',
  'POST /api/device': 'locked',
  'PUT /api/config/:key': 'locked',
  'POST /api/outbox/skip': 'locked',
  'POST /api/outbox/requeue': 'locked',
  'DELETE /api/pairing/devices/:deviceId': 'locked',
  'PATCH /api/pairing/devices/:deviceId': 'locked',
};

/** Standing in for the proxied `/api/backend/*` writes, which are not registered one by one. */
const PROXIED_WRITES: Array<[string, string]> = [
  ['POST', '/api/backend/orders'],
  ['PUT', '/api/backend/catalog/products/p-1'],
  ['PATCH', '/api/backend/orders/o-1/status'],
  ['DELETE', '/api/backend/areas/a-1'],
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

const STATES: Array<[string, HardLockState, { plainExpiry: boolean }]> = [
  ['suspended', lock('ENTITLEMENT_SUSPENDED', false), { plainExpiry: false }],
  ['revoked', lock('INSTALLATION_REVOKED', false), { plainExpiry: false }],
  ['cancelled', lock('ENTITLEMENT_EXPIRED', false), { plainExpiry: false }],
  ['an expiry not marked plain', lock('ENTITLEMENT_EXPIRED'), { plainExpiry: false }],
  ['not activated', lock('ENTITLEMENT_MISSING'), { plainExpiry: false }],
  [
    'suspended under a clock rollback',
    { ...lock('CLOCK_TAMPER_SUSPECTED', false), underlyingBlocked: true },
    { plainExpiry: false },
  ],
  ['a rolled-back clock', lock('CLOCK_TAMPER_SUSPECTED', false), { plainExpiry: false }],
  ['a real expiry', lock('ENTITLEMENT_EXPIRED', true), { plainExpiry: true }],
];

/** `METHOD /path` for every mutating route registered in the gateway's source. */
function discoverMutatingRoutes(): string[] {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (full.endsWith('.ts') && !full.endsWith('.test.ts')) files.push(full);
    }
  };
  walk(root);

  const found = new Set<string>();
  const unreadable: string[] = [];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    // Any receiver but `this` (gateway, scope, instance, fastify, ...): a route declared on a name
    // the scan did not know would otherwise be invisible.
    for (const m of source.matchAll(/(?<!\bthis)\.\s*(post|put|patch|delete|all|route)\b/g)) {
      const method = m[1]!;
      let at = m.index! + m[0].length;
      const skipSpace = () => {
        while (/\s/.test(source[at] ?? '')) at++;
      };
      skipSpace();
      // gateway.post<{ Body: Array<X> }>('/x', ...): skip the type arguments, nested brackets too.
      if (source[at] === '<') {
        let depth = 0;
        do {
          if (source[at] === '<') depth++;
          else if (source[at] === '>' && source[at - 1] !== '=') depth--;
          at++;
        } while (depth > 0 && at < source.length);
        skipSpace();
      }
      if (source[at] !== '(') continue; // a property that happens to be named post
      at++;
      skipSpace();
      const first = source[at] ?? '';
      const where = `${path.relative(root, file)}: .${method}(${source.slice(at, at + 30).replace(/\s+/g, ' ')}`;
      if (first === "'" || first === '"' || first === '`') {
        const url = source.slice(at + 1, source.indexOf(first, at + 1));
        // A string that is not a path belongs to some other call (url.searchParams.delete('ticket')).
        if (!url.startsWith('/')) continue;
        if (method === 'all' || method === 'route') {
          unreadable.push(where);
          continue;
        }
        const verb = method.toUpperCase();
        // fiscal-routes.ts registers refund and copy from one loop over a template.
        if (url.includes('${action}')) {
          for (const action of ['refund', 'copy']) {
            found.add(`${verb} ${url.replace('${action}', action)}`);
          }
        } else {
          found.add(`${verb} ${url}`);
        }
      } else if (method === 'route') {
        unreadable.push(where); // route({ method, url }) is not read
      } else if (method === 'post' || method === 'put' || method === 'patch') {
        // A variable or an options object as the path. (A Map's delete(key) is not a route.)
        if (/[{\w$]/.test(first)) unreadable.push(where);
      }
    }
  }
  expect(
    unreadable,
    'a route registration this test cannot read (route(), a computed path): teach discoverMutatingRoutes about it'
  ).toEqual([]);
  return [...found].sort();
}

describe('hard lock: every mutating route has a decided answer under a lock', () => {
  const discovered = discoverMutatingRoutes();

  it('finds the routes it is supposed to find', () => {
    // A scan that silently reads nothing would pass every other test here.
    expect(discovered.length).toBeGreaterThan(25);
    expect(discovered).toContain('POST /orders');
    expect(discovered).toContain('POST /api/ws-ticket');
  });

  it('has a row for every mutating route in the source (an unclassified route fails here)', () => {
    const unclassified = discovered.filter((route) => !(route in ROUTES));
    expect(
      unclassified,
      'decide what the hard lock does with these (add a row to ROUTES) and make the lock do it'
    ).toEqual([]);
  });

  it('has no row for a route that no longer exists', () => {
    const stale = Object.keys(ROUTES).filter((route) => !discovered.includes(route));
    expect(stale).toEqual([]);
  });

  describe('against the real hard lock', () => {
    let app: FastifyInstance;
    let reached: string[];
    let state: HardLockState;

    const toUrl = (route: string) => route.split(' ')[1]!.replace(/:[A-Za-z]+/g, 'x-1');

    beforeEach(async () => {
      reached = [];
      const config = {} as Config;
      const allowlist = hardLockAllowlist(config);
      const manager = new HardLockManager(
        config,
        {} as HardLockDeps,
        { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any
      );
      vi.spyOn(manager, 'getHardLockState').mockImplementation(async () => ({
        ...state,
        allowlistedActions: allowlist,
      }));
      app = Fastify();
      installHardLock(app, manager);
      for (const route of Object.keys(ROUTES)) {
        const [method, url] = route.split(' ') as ['POST' | 'PUT' | 'PATCH' | 'DELETE', string];
        app.route({
          method,
          url,
          handler: async () => {
            reached.push(route);
            return { ok: true };
          },
        });
      }
      for (const [method, url] of PROXIED_WRITES) {
        const wildcard = url.replace(/\/[^/]*$/, '/*');
        app.route({
          method: method as 'POST',
          url: wildcard,
          handler: async () => {
            reached.push(`${method} ${url}`);
            return { ok: true };
          },
        });
      }
      await app.ready();
    });

    afterEach(async () => {
      await app.close();
      vi.restoreAllMocks();
    });

    it('lets every route through when the licence is fine', async () => {
      state = { isLocked: false, reason: 'OK', reasonCode: 'OK', allowlistedActions: [] };
      for (const route of Object.keys(ROUTES)) {
        const [method] = route.split(' ');
        const res = await app.inject({ method: method as 'POST', url: toUrl(route) });
        expect(res.statusCode, route).toBe(200);
      }
    });

    describe.each(STATES)('%s', (_name, locked, { plainExpiry }) => {
      const stornoAllowed = plainExpiry || locked.reasonCode === 'ENTITLEMENT_SUSPENDED';
      beforeEach(() => {
        state = locked;
      });

      it.each(Object.entries(ROUTES))('%s is %s', async (route, kind) => {
        const [method] = route.split(' ');
        const res = await app.inject({ method: method as 'POST', url: toUrl(route) });
        const passes =
          kind === 'exempt' ||
          kind === 'allowlisted' ||
          (kind === 'kds-read' && plainExpiry) ||
          (kind === 'storno' && stornoAllowed);
        if (passes) {
          expect(res.statusCode, `${route} must pass ${locked.reasonCode}`).toBe(200);
          expect(reached).toEqual([route]);
        } else {
          // The kitchen gate answers 402 for a gateway that was never activated (no_entitlement),
          // 423 for every other lock; any other route gets the hard lock's own 423.
          const allowed = kind === 'kds-read' ? [402, 423] : [423];
          expect(allowed, `${route} must be refused under ${locked.reasonCode}`).toContain(
            res.statusCode
          );
          expect(reached).toEqual([]);
        }
      });

      it.each(PROXIED_WRITES)('the proxied write %s %s is refused', async (method, url) => {
        const res = await app.inject({ method: method as 'POST', url });
        expect(res.statusCode).toBe(423);
        expect(reached).toEqual([]);
      });
    });
  });
});
