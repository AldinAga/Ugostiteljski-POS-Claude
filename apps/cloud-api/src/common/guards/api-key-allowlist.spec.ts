/**
 * An automation key (mk_) may change data only on routes marked @AllowApiKey; every other
 * POST/PUT/PATCH/DELETE is closed to it by JwtAuthGuard. This walks every registered controller and
 * pins the exact set a key can reach, so a new route is unreachable for automation until someone
 * adds it here on purpose (the same shape as the licence classification test).
 */
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import * as fs from 'fs';
import * as path from 'path';
import { ALLOW_API_KEY_KEY, REJECT_API_KEY_KEY } from './jwt-auth.decorator';

/** Mutating routes a key may call, by area. Core modules and employee owners are refused in code. */
const EXPECTED_PREFIXES = [
  '/catalog/', // menu, categories, products, variants, modifiers, price lists (not tax-profiles)
  '/inventory/', // warehouses, stock, suppliers, purchase orders, counts
  '/areas',
  '/tables',
  '/roster',
];
const EXPECTED_EXACT = [
  'PATCH /modules/:moduleKey',
  'PUT /employees/:id',
  'DELETE /employees/:id',
  // Orders: exact routes, never a prefix, so a new /orders route stays closed until listed.
  'POST /orders',
  'POST /orders/:id/send-to-kitchen',
  'PATCH /orders/:id/status',
  'POST /kds/stations',
  'PATCH /kds/stations/:id',
  'PATCH /kds/items/:itemId/bump',
  'PATCH /kds/items/:itemId/recall',
  'POST /guest-requests/:id/acknowledge',
  'POST /guest-requests/:id/close',
];
/** Under an allowed prefix but still refused: fiscal or credential-like. */
const EXPECTED_REJECTED = [
  'POST /catalog/tax-profiles',
  'POST /orders/:id/items', // raises an open bill, no way back for a key
  'POST /orders/:id/close', // closing a bill is money (owner decision)
  'POST /orders/:id/force-close', // skips payment checks
  'POST /orders/:id/cancel', // does not check paidMinor
  'PATCH /orders/:id/items/:itemId/void', // can close a bill without payment
  'PATCH /orders/:id/items/:itemId/quantity', // same
  'PATCH /orders/:id/tip', // overwrites the tip
];

const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return walk(full);
    return e.name.endsWith('.controller.ts') ? [full] : [];
  });

function keyReachable() {
  const reachable: string[] = [];
  const rejectedUnderAllowed: string[] = [];
  let all = 0;
  for (const file of walk(path.resolve(__dirname, '../../modules'))) {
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
        if (['GET', 'HEAD', 'OPTIONS'].includes(verb)) continue;
        const flag = (key: string) =>
          Reflect.getMetadata(key, fn) ?? Reflect.getMetadata(key, ctrl);
        for (const s of Array.isArray(sub) ? sub : [sub]) {
          const parts = ['', base, String(s)]
            .map((p) => p.replace(/^\/+|\/+$/g, ''))
            .filter(Boolean);
          const id = `${verb} /${parts.join('/')}`;
          all++;
          if (flag(ALLOW_API_KEY_KEY) !== true) continue;
          if (flag(REJECT_API_KEY_KEY) === true) rejectedUnderAllowed.push(id);
          else reachable.push(id);
        }
      }
    }
  }
  return { all, reachable: [...new Set(reachable)].sort(), rejectedUnderAllowed };
}

describe('mutating routes an automation key can reach', () => {
  const { all, reachable, rejectedUnderAllowed } = keyReachable();

  it('scanned a real number of routes (guards against an empty scan)', () => {
    expect(all).toBeGreaterThan(150);
    expect(reachable.length).toBeGreaterThan(40);
  });

  it('is exactly the expected list: a new key-reachable route fails here until listed', () => {
    const unexpected = reachable.filter((id) => {
      const p = id.slice(id.indexOf(' ') + 1);
      return !EXPECTED_EXACT.includes(id) && !EXPECTED_PREFIXES.some((x) => p.startsWith(x));
    });
    expect(unexpected).toEqual([]);
    // and every exact entry really exists, so a rename cannot leave a stale line behind
    for (const id of EXPECTED_EXACT) expect(reachable).toContain(id);
  });

  it('never reaches the restaurant, legal entity, fiscal, payment, device or role routes', () => {
    const forbidden = [
      '/tenants',
      '/legal-entities',
      '/fiscal',
      '/devices',
      '/roles',
      '/delivery',
      '/auth',
      '/mcp-keys',
      '/sync',
      '/notifications',
      '/onboarding',
    ];
    const hit = reachable.filter((id) => {
      const p = id.slice(id.indexOf(' ') + 1);
      return forbidden.some((f) => p === f || p.startsWith(f + '/'));
    });
    expect(hit).toEqual([]);
    expect(reachable.filter((id) => id.includes('/payments'))).toEqual([]);
  });

  it('routes refused under an allowed controller are exactly the recorded ones', () => {
    expect([...new Set(rejectedUnderAllowed)].sort()).toEqual([...EXPECTED_REJECTED].sort());
  });
});
