import { Controller, Get, Post, RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import * as fs from 'fs';
import * as path from 'path';
import { MODULE_KEYS } from '@pos/module-registry';
import { SKIP_AUTH_KEY } from './jwt-auth.decorator';
import { MODULE_KEY, RequireModule } from './module.decorator';

/**
 * Fail-closed coverage for ModuleGuard, the sibling of require-permission-coverage.spec.ts.
 *
 * ModuleGuard is a no-op for a handler that carries no @RequireModule(), so a route that
 * forgets the marker keeps working after Centralni admin (or the restaurant) switches its
 * module off -- and in phase 2 the module switch is something the product sells. The final
 * review found six controllers in that state. This spec reads the metadata of every controller
 * under src/modules and fails, naming the route, when an authenticated handler has no module
 * marker and is not on EXEMPT below with a written reason.
 *
 * @SkipAuth() routes are out of scope for the same reason as in the permission spec: ModuleGuard
 * returns before it looks at the licence for them (no tenant principal exists to check), so a
 * marker there would be decoration that implies protection it does not give.
 */

type ControllerClass = new (...args: never[]) => unknown;

export type ModuleRouteInfo = {
  id: string;
  skipAuth: boolean;
  module: string | undefined;
};

/**
 * Authenticated routes that deliberately carry no @RequireModule(). Each needs a reason; an
 * entry whose route no longer exists, or that has since gained a marker, fails the spec so the
 * list cannot rot. Do NOT add a route here to make the spec pass: map it to a key from
 * packages/module-registry/src/registry.ts, and exempt it only when it belongs to a core
 * module (identity, tenancy, modules, subscription -- the four the parent shows locked On).
 */
const STAFF_SHIFTS_REASON =
  'work shifts, clock-in/out and the duty roster are part of managing the restaurant staff, ' +
  "which is the core 'identity' module (employees, roles, permissions; always on, cannot be " +
  'switched off from Centralni admin). The registry has no module of its own for them and ' +
  'inventing a key would let a licence switch off clocking in; each handler is still gated by ' +
  'its work_shifts.* / roster.* permission';

export const EXEMPT: Record<string, string> = {
  'POST /shifts/clock-in': STAFF_SHIFTS_REASON,
  'POST /shifts/:id/clock-out': STAFF_SHIFTS_REASON,
  'POST /shifts/:id/force-close': STAFF_SHIFTS_REASON,
  'GET /shifts/current': STAFF_SHIFTS_REASON,
  'GET /shifts': STAFF_SHIFTS_REASON,
  'GET /shifts/reports/labor-summary': STAFF_SHIFTS_REASON,
  'POST /roster': STAFF_SHIFTS_REASON,
  'GET /roster': STAFF_SHIFTS_REASON,
  'DELETE /roster/:id': STAFF_SHIFTS_REASON,
  'GET /licence/status':
    'read-only licence screen that must stay reachable when the licence is expired or locked; ' +
    'a module marker would make ModuleGuard block exactly the page that explains why',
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

export function moduleRoutesOf(ctrl: ControllerClass): ModuleRouteInfo[] {
  const base = String(Reflect.getMetadata(PATH_METADATA, ctrl) ?? '');
  const classSkip = Reflect.getMetadata(SKIP_AUTH_KEY, ctrl) === true;
  const classModule = Reflect.getMetadata(MODULE_KEY, ctrl) as string | undefined;
  const proto = ctrl.prototype as unknown as Record<string, unknown>;
  return Object.getOwnPropertyNames(proto)
    .filter((name) => name !== 'constructor')
    .map((name) => proto[name])
    .filter((fn): fn is object => typeof fn === 'function')
    .filter((fn) => Reflect.getMetadata(PATH_METADATA, fn) !== undefined)
    .flatMap((fn) => {
      const subs = Reflect.getMetadata(PATH_METADATA, fn) as string | string[];
      const method = METHOD_NAMES[Reflect.getMetadata(METHOD_METADATA, fn) as number] ?? '?';
      // Same precedence as ModuleGuard (getAllAndOverride): handler first, then class.
      const moduleKey = (Reflect.getMetadata(MODULE_KEY, fn) as string | undefined) ?? classModule;
      const skipAuth = Reflect.getMetadata(SKIP_AUTH_KEY, fn) === true || classSkip;
      return (Array.isArray(subs) ? subs : [subs]).map((sub) => ({
        id: `${method} ${joinPath(base, String(sub))}`,
        skipAuth,
        module: moduleKey,
      }));
    });
}

export function unmarked(routes: ModuleRouteInfo[], exempt: Record<string, string>): string[] {
  return routes
    .filter((r) => !r.skipAuth && !r.module && !(r.id in exempt))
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

describe('@RequireModule coverage (fail-closed ModuleGuard)', () => {
  const controllerFiles = listControllerFiles(MODULES_DIR);
  const routes = allControllers().flatMap(moduleRoutesOf);
  const byId = new Map(routes.map((r) => [r.id, r]));

  it('actually found the controllers (guards against an empty scan)', () => {
    // Independent count by a different means: file names on disk, not metadata.
    expect(controllerFiles.length).toBeGreaterThanOrEqual(30);
    expect(routes.length).toBeGreaterThanOrEqual(200);
    expect(routes.filter((r) => !r.skipAuth).length).toBeGreaterThanOrEqual(170);
  });

  it('every authenticated handler carries a module marker or is exempt with a reason', () => {
    expect(unmarked(routes, EXEMPT)).toEqual([]);
  });

  it('every exemption names a live, authenticated, unmarked route and gives a real reason', () => {
    const stale = Object.keys(EXEMPT).filter((id) => {
      const r = byId.get(id);
      return !r || r.skipAuth || !!r.module;
    });
    expect(stale).toEqual([]);
    for (const reason of Object.values(EXEMPT)) expect(reason.length).toBeGreaterThan(40);
  });

  it('every marker names a module that exists in the registry', () => {
    const unknown = routes.filter((r) => r.module && !MODULE_KEYS.includes(r.module as never));
    expect(unknown.map((r) => `${r.id} -> ${r.module}`)).toEqual([]);
  });

  it('maps the routes the final review found unguarded to the right module', () => {
    const expected: Record<string, string> = {
      'GET /inventory/products': 'inventory',
      'POST /inventory/movements/wastage': 'inventory',
      'GET /inventory/warehouses': 'inventory',
      'POST /inventory/purchase-orders': 'procurement',
      'PATCH /inventory/purchase-orders/:id/receive': 'procurement',
      'POST /inventory/suppliers': 'procurement',
      'POST /inventory/stock-receipts': 'procurement',
      'GET /audit/logs': 'audit',
      'POST /devices/pairing-codes': 'devices',
      'GET /devices': 'devices',
      'GET /guest-requests': 'orders',
      // The cash drawer is its own switchable module ('Kasa i gotovina'). It depends on payments,
      // so a handler-level 'cash' marker (which replaces the class-level 'payments' one) still
      // requires both through the dependency chain -- see module-gate-enforcement.e2e-spec.ts.
      'POST /payments': 'payments',
      'POST /payments/cash-sessions': 'cash',
      'GET /payments/cash-sessions': 'cash',
      'POST /payments/cash-sessions/:id/close': 'cash',
      'POST /payments/cash-sessions/:id/reconcile': 'cash',
      'POST /payments/cash-sessions/:id/movements': 'cash',
      'GET /payments/cash-sessions/:id/movements': 'cash',
      'GET /payments/cash-sessions/:id/summary': 'cash',
      'GET /shifts/:id/cash-sessions': 'cash',
    };
    const actual = Object.fromEntries(
      Object.keys(expected).map((id) => [id, byId.get(id)?.module])
    );
    expect(actual).toEqual(expected);
  });

  describe('detector positive controls (independent of the current tree)', () => {
    @Controller('specimen')
    class Specimen {
      @Get('open')
      open() {}

      @Post('marked')
      @RequireModule('catalog')
      marked() {}
    }

    @Controller('specimen-class')
    @RequireModule('orders')
    class ClassMarked {
      @Get()
      list() {}
    }

    it('flags a handler with no marker and names it', () => {
      expect(unmarked(moduleRoutesOf(Specimen), {})).toEqual(['GET /specimen/open']);
    });

    it('counts a class-level @RequireModule', () => {
      expect(unmarked(moduleRoutesOf(ClassMarked), {})).toEqual([]);
    });

    it('honours the exemption list only for the exact route', () => {
      expect(unmarked(moduleRoutesOf(Specimen), { 'GET /specimen/open': 'x' })).toEqual([]);
      expect(unmarked(moduleRoutesOf(Specimen), { 'GET /specimen': 'x' })).toEqual([
        'GET /specimen/open',
      ]);
    });
  });
});
