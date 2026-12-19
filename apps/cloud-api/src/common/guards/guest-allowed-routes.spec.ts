import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import * as fs from 'fs';
import * as path from 'path';
import { CatalogController } from '../../modules/catalog/catalog.controller';
import { GuestController } from '../../modules/guest/guest.controller';
import { GuestRequestsGuestController } from '../../modules/guest-requests/guest-requests-guest.controller';
import { GuestRequestsStaffController } from '../../modules/guest-requests/guest-requests-staff.controller';
import { OrderController } from '../../modules/orders/order.controller';
import { GuestOrderStatusController } from '../../modules/orders/guest-order-status.controller';
import { GUEST_ALLOWED_KEY } from './guest-allowed.decorator';
import { SKIP_AUTH_KEY } from './jwt-auth.decorator';

/**
 * Ties GuestTokenGuard's allow-list to what guest-web actually calls, read from
 * guest-web's own source rather than restated here: a new guest-web call to a
 * route without @GuestAllowed() fails this spec instead of 403-ing in production,
 * and a marker on a route guest-web does not call fails it too.
 */

const GUEST_WEB_SRC = path.resolve(__dirname, '../../../../guest-web/src');

// Every controller a guest-web call may resolve to. A call that resolves to none
// of them fails below, so a call to a new controller forces it onto this list.
const CONTROLLERS = [
  OrderController,
  GuestOrderStatusController,
  CatalogController,
  GuestController,
  GuestRequestsGuestController,
  GuestRequestsStaffController,
];

type Route = { method: string; path: string; guestAllowed: boolean; skipAuth: boolean; id: string };

function listSources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listSources(full);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });
}

function guestWebCalls(): { method: string; path: string; where: string }[] {
  const calls: { method: string; path: string; where: string }[] = [];
  const call =
    /(?:apiClient|axios)\s*\.(get|post|put|patch|delete)\s*(?:<[^>(]*>)?\(\s*(['"`])([^'"`]+)\2/g;
  for (const file of listSources(GUEST_WEB_SRC)) {
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(call)) {
      const url = m[3]
        .replace(/^\/api\/backend/, '')
        .replace(/\$\{[^}]+\}/g, ':param')
        .replace(/\?.*$/, '');
      calls.push({ method: m[1].toUpperCase(), path: url, where: path.basename(file) });
    }
  }
  return calls;
}

function routes(): Route[] {
  return CONTROLLERS.flatMap((ctrl) => {
    const base = String(Reflect.getMetadata(PATH_METADATA, ctrl) ?? '');
    const classGuest = Reflect.getMetadata(GUEST_ALLOWED_KEY, ctrl) === true;
    const classSkip = Reflect.getMetadata(SKIP_AUTH_KEY, ctrl) === true;
    const proto = ctrl.prototype as unknown as Record<string, unknown>;
    return Object.getOwnPropertyNames(proto)
      .filter((name) => name !== 'constructor')
      .map((name) => proto[name])
      .filter((fn): fn is object => typeof fn === 'function')
      .filter((fn) => Reflect.getMetadata(PATH_METADATA, fn) !== undefined)
      .map((fn) => {
        const sub = String(Reflect.getMetadata(PATH_METADATA, fn));
        const method = RequestMethod[Reflect.getMetadata(METHOD_METADATA, fn) as number];
        const full = '/' + [base, sub].filter((s) => s && s !== '/').join('/');
        return {
          method,
          path: full.replace(/\/+/g, '/'),
          guestAllowed: classGuest || Reflect.getMetadata(GUEST_ALLOWED_KEY, fn) === true,
          skipAuth: classSkip || Reflect.getMetadata(SKIP_AUTH_KEY, fn) === true,
          id: `${ctrl.name}.${(fn as { name: string }).name}`,
        };
      });
  });
}

function matches(routePath: string, callPath: string): boolean {
  const r = routePath.split('/').filter(Boolean);
  const c = callPath.split('/').filter(Boolean);
  return r.length === c.length && r.every((seg, i) => seg.startsWith(':') || seg === c[i]);
}

// Literal segments beat params, so GET /orders/:id never shadows a literal sibling.
function resolve(all: Route[], method: string, callPath: string): Route | undefined {
  const score = (r: Route) => r.path.split('/').filter((s) => s && !s.startsWith(':')).length;
  return all
    .filter((r) => r.method === method && matches(r.path, callPath))
    .sort((a, b) => score(b) - score(a))[0];
}

describe('@GuestAllowed covers exactly the routes guest-web calls', () => {
  const calls = guestWebCalls();
  const all = routes();

  it('finds the guest-web calls it is meant to check', () => {
    // Known today: session redeem, 2 catalog reads, 3 order calls, 2 guest-request calls.
    // A floor, so a broken regex or moved directory cannot pass by finding nothing.
    expect(calls.length).toBeGreaterThanOrEqual(8);
    expect(all.length).toBeGreaterThanOrEqual(20);
  });

  it('every guest-web call resolves to a route that admits the guest', () => {
    const problems = calls.flatMap((call) => {
      const route = resolve(all, call.method, call.path);
      if (!route) return [`${call.method} ${call.path} (${call.where}): no controller route`];
      if (!route.guestAllowed && !route.skipAuth)
        return [
          `${call.method} ${call.path} (${call.where}) -> ${route.id}: missing @GuestAllowed()`,
        ];
      return [];
    });
    expect(problems).toEqual([]);
  });

  it('no route carries @GuestAllowed unless guest-web calls it', () => {
    const called = new Set(
      calls.map((c) => resolve(all, c.method, c.path)?.id).filter((id): id is string => !!id)
    );
    const extra = all.filter((r) => r.guestAllowed && !called.has(r.id)).map((r) => r.id);
    expect(extra).toEqual([]);
    expect(all.filter((r) => r.guestAllowed).length).toBeGreaterThanOrEqual(7);
  });
});
