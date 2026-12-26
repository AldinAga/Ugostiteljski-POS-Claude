import { Controller, Get, Post, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import * as fs from 'fs';
import * as path from 'path';
import { SKIP_AUTH_KEY } from './jwt-auth.decorator';
import { PERMISSION_KEY, RequirePermission } from './permissions.decorator';

/**
 * Fail-closed coverage for PermissionGuard.
 *
 * PermissionGuard lets a request through when the handler carries no
 * @RequirePermission() — so a route that forgets the decorator is open to every
 * authenticated employee of the tenant, including the QR-guest employee and a
 * freshly hired waiter. An audit on 2026-09-27 found 64 such handlers. This spec
 * reads the metadata of every controller under src/modules and fails, naming the
 * route, when an authenticated handler has no permission requirement and is not
 * on ALLOWLIST below with a written reason.
 *
 * @SkipAuth() routes are out of scope: they either carry no tenant principal at
 * all (public, device-pairing, site-gateway, internal job triggers), so PermissionGuard has
 * nothing to check on them.
 */

type ControllerClass = new (...args: never[]) => unknown;

export type RouteInfo = {
  id: string;
  skipAuth: boolean;
  permission: string | undefined;
};

/**
 * Deliberate exceptions: authenticated routes every principal of the tenant may
 * call, whatever its role. Each entry needs a reason; an entry whose route no
 * longer exists fails the spec so the list cannot rot.
 */
export const ALLOWLIST: Record<string, string> = {
  'GET /auth/me':
    'the caller reads its own identity and effective permissions; every client calls it ' +
    'right after login to decide what to show, so gating it on a permission would lock out ' +
    'exactly the roles it exists to describe',
  'GET /tenants/:id':
    "the caller's OWN tenant header (name, branding) that every admin-web login shows in " +
    'its sidebar, whatever the role; TenantController pins :id to request.tenantId, and ' +
    'every write on the tenant still needs settings.manage',
  'GET /tenants/me/branding':
    "the caller's OWN restaurant name, logo URL and colour, shown in the header of the till, " +
    'the kitchen screen and the owner app whatever the role; the tenant comes from the session ' +
    '(or the kitchen screen gateway), only those three display fields are returned, no write',
  'GET /onboarding/gateway-address':
    "one LAN address of the gateway of the caller's OWN location (tenant and employee from the " +
    "session; the location is read from the employee's row, never from the client), read by the " +
    'migration banner on cashier and kitchen screens whose roles do not hold settings.manage; ' +
    'it carries no secret and no write',
  'GET /licence/status':
    "the caller's OWN restaurant licence state, limits and usage, read by the till, the kitchen " +
    'screen and the owner app whatever the role to show the expiry banner; the tenant comes ' +
    'from the session, nothing is written, and it must keep answering when the licence has lapsed',
  'POST /auth/ws-ticket':
    'only authenticates a /ws/kds socket for kds-web and pos-web, which need different keys; ' +
    'KdsGateway checks kds.orders.view / orders.read on every subscription frame ' +
    '(kds.gateway.permissions.spec.ts)',
  'POST /auth/gateway-assertion':
    "signs the caller's OWN void permissions (possibly none) for the Site Gateway, which " +
    'enforces payments.void / orders.cancel_sent_item offline from it ' +
    '(site-gateway void-authorization.test.ts); gating it on one of those keys would leave ' +
    'the holders of the other without one',
};

const METHOD_NAMES: Record<number, string> = {
  [RequestMethod.GET]: 'GET',
  [RequestMethod.POST]: 'POST',
  [RequestMethod.PUT]: 'PUT',
  [RequestMethod.PATCH]: 'PATCH',
  [RequestMethod.DELETE]: 'DELETE',
  [RequestMethod.ALL]: 'ALL',
  [RequestMethod.OPTIONS]: 'OPTIONS',
  [RequestMethod.HEAD]: 'HEAD',
};

function joinPath(base: string, sub: string): string {
  const joined = ['', base, sub]
    .map((p) => p.replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .join('/');
  return '/' + joined;
}

export function routesOf(ctrl: ControllerClass): RouteInfo[] {
  const base = String(Reflect.getMetadata(PATH_METADATA, ctrl) ?? '');
  const classSkip = Reflect.getMetadata(SKIP_AUTH_KEY, ctrl) === true;
  const classPerm = Reflect.getMetadata(PERMISSION_KEY, ctrl) as string | undefined;
  const proto = ctrl.prototype as unknown as Record<string, unknown>;
  return Object.getOwnPropertyNames(proto)
    .filter((name) => name !== 'constructor')
    .map((name) => proto[name])
    .filter((fn): fn is object => typeof fn === 'function')
    .filter((fn) => Reflect.getMetadata(PATH_METADATA, fn) !== undefined)
    .flatMap((fn) => {
      const subs = Reflect.getMetadata(PATH_METADATA, fn) as string | string[];
      const method = METHOD_NAMES[Reflect.getMetadata(METHOD_METADATA, fn) as number] ?? '?';
      // Same precedence as PermissionGuard: handler first, then class.
      const permission =
        (Reflect.getMetadata(PERMISSION_KEY, fn) as string | undefined) ?? classPerm;
      const skipAuth = Reflect.getMetadata(SKIP_AUTH_KEY, fn) === true || classSkip;
      return (Array.isArray(subs) ? subs : [subs]).map((sub) => ({
        id: `${method} ${joinPath(base, String(sub))}`,
        skipAuth,
        permission,
      }));
    });
}

export function unguarded(routes: RouteInfo[], allow: Record<string, string>): string[] {
  return routes
    .filter((r) => !r.skipAuth && !r.permission && !(r.id in allow))
    .map((r) => r.id)
    .sort();
}

function listControllerFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listControllerFiles(full);
    return entry.name.endsWith('.controller.ts') ? [full] : [];
  });
}

const MODULES_DIR = path.resolve(__dirname, '../../modules');

function allControllers(): ControllerClass[] {
  return listControllerFiles(MODULES_DIR).flatMap((file) => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const exported = require(file) as Record<string, unknown>;
    return Object.values(exported).filter(
      (v): v is ControllerClass =>
        typeof v === 'function' && Reflect.getMetadata(PATH_METADATA, v) !== undefined
    );
  });
}

describe('@RequirePermission coverage (fail-closed PermissionGuard)', () => {
  const controllerFiles = listControllerFiles(MODULES_DIR);
  const routes = allControllers().flatMap(routesOf);

  it('actually found the controllers (guards against an empty scan)', () => {
    // Independent count by a different means: file names on disk, not metadata.
    // Lowered when POS's own central-admin/central-auth/subscription controllers were removed
    // (phase 2): 36 controller files and ~229 route decorators remained.
    expect(controllerFiles.length).toBeGreaterThanOrEqual(30);
    expect(routes.length).toBeGreaterThanOrEqual(200);
    expect(routes.filter((r) => !r.skipAuth).length).toBeGreaterThanOrEqual(170);
  });

  it('every authenticated handler requires a permission or is allowlisted with a reason', () => {
    expect(unguarded(routes, ALLOWLIST)).toEqual([]);
  });

  it('every allowlist entry names a live, authenticated, permission-less route', () => {
    const live = new Map(routes.map((r) => [r.id, r]));
    const stale = Object.keys(ALLOWLIST).filter((id) => {
      const r = live.get(id);
      return !r || r.skipAuth || !!r.permission;
    });
    expect(stale).toEqual([]);
    for (const reason of Object.values(ALLOWLIST)) expect(reason.length).toBeGreaterThan(20);
  });

  describe('detector positive controls (independent of the current tree)', () => {
    @Controller('specimen')
    class Specimen {
      @Get('open')
      open() {}

      @Post('guarded')
      @RequirePermission('specimen.write')
      guarded() {}
    }

    @Controller('specimen-class')
    @RequirePermission('specimen.read')
    class ClassGuarded {
      @Get()
      list() {}
    }

    it('flags a handler with no permission and names it', () => {
      expect(unguarded(routesOf(Specimen), {})).toEqual(['GET /specimen/open']);
    });

    it('counts a class-level @RequirePermission', () => {
      expect(unguarded(routesOf(ClassGuarded), {})).toEqual([]);
    });

    it('honours the allowlist only for the exact route', () => {
      expect(unguarded(routesOf(Specimen), { 'GET /specimen/open': 'x' })).toEqual([]);
      expect(unguarded(routesOf(Specimen), { 'GET /specimen': 'x' })).toEqual([
        'GET /specimen/open',
      ]);
    });
  });
});
