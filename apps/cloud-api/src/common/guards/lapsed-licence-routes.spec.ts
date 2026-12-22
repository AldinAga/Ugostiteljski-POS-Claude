/**
 * Which routes may answer after a licence has genuinely EXPIRED. Every controller is scanned, so
 * a marker added anywhere else (or put on a write) fails here until it is listed with a reason.
 * Everything not listed is locked: that default is the decision, there is no second table.
 */
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import * as fs from 'fs';
import * as path from 'path';
import { PERMISSION_KEY } from './permissions.decorator';
import { ALLOW_LAPSED_LICENCE_KEY } from './lapsed-licence.decorator';

/** Route id -> why the kitchen / till may still read it after expiry. */
const READABLE_AFTER_EXPIRY: Record<string, string> = {
  'GET /kds/stations': 'kitchen screen lists its stations to open the board',
  'GET /kds/board': 'the kitchen keeps seeing the tickets that are open',
  'GET /kds/expo': 'the pass keeps seeing which tickets are ready to go out',
  'GET /kds/items': 'item list behind the board',
  'GET /orders': 'the till lists the open bills',
  'GET /orders/:id': 'the till opens an existing bill',
  'GET /orders/:id/item-balances': 'the till shows what is left to pay on an existing bill',
  'PATCH /orders/:id/status':
    'finishes an order already in the kitchen (service refuses draft/open and non-finishing targets)',
  'PATCH /kds/items/:itemId/bump':
    'moves an item already on a ticket forward; service refuses closed orders and adds nothing',
};

/** The only non-GET routes that may carry the marker: they finish existing work, nothing new. */
const FINISHING_WRITES = ['PATCH /kds/items/:itemId/bump', 'PATCH /orders/:id/status'];

function controllerFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return controllerFiles(full);
    return e.name.endsWith('.controller.ts') ? [full] : [];
  });
}

interface Marked {
  id: string;
  method: number;
  permission?: string;
  classMarked: boolean;
}

function markedRoutes(): { marked: Marked[]; scanned: number } {
  const dir = path.resolve(__dirname, '../../modules');
  const files = controllerFiles(dir);
  const marked: Marked[] = [];
  for (const file of files) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const exported = require(file) as Record<string, unknown>;
    for (const ctrl of Object.values(exported)) {
      if (typeof ctrl !== 'function' || Reflect.getMetadata(PATH_METADATA, ctrl) === undefined) {
        continue;
      }
      const base = String(Reflect.getMetadata(PATH_METADATA, ctrl));
      const classMarked = Reflect.getMetadata(ALLOW_LAPSED_LICENCE_KEY, ctrl) === true;
      const classPerm = Reflect.getMetadata(PERMISSION_KEY, ctrl) as string | undefined;
      const proto = ctrl.prototype as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        const fn = proto[name];
        if (name === 'constructor' || typeof fn !== 'function') continue;
        const sub = Reflect.getMetadata(PATH_METADATA, fn);
        if (sub === undefined) continue;
        if (Reflect.getMetadata(ALLOW_LAPSED_LICENCE_KEY, fn) !== true && !classMarked) continue;
        const method = Reflect.getMetadata(METHOD_METADATA, fn) as number;
        const verb = RequestMethod[method];
        const join = ['', base, String(sub)]
          .map((p) => p.replace(/^\/+|\/+$/g, ''))
          .filter(Boolean);
        marked.push({
          id: `${verb} /${join.join('/')}`,
          method,
          permission: (Reflect.getMetadata(PERMISSION_KEY, fn) as string | undefined) ?? classPerm,
          classMarked,
        });
      }
    }
  }
  return { marked, scanned: files.length };
}

describe('@AllowLapsedLicence: the routes that stay readable after the licence expires', () => {
  const { marked, scanned } = markedRoutes();

  it('scanned the controllers (guards against an empty scan)', () => {
    expect(scanned).toBeGreaterThanOrEqual(30);
  });

  it('the marked routes are exactly the listed ones, by name', () => {
    expect(marked.map((m) => m.id).sort()).toEqual(Object.keys(READABLE_AFTER_EXPIRY).sort());
  });

  it('apart from the two finishing PATCH routes every marked route is a GET', () => {
    expect(
      marked
        .filter((m) => m.method !== RequestMethod.GET)
        .map((m) => m.id)
        .sort()
    ).toEqual(FINISHING_WRITES);
  });

  it('every marked route still requires a permission', () => {
    expect(marked.filter((m) => !m.permission).map((m) => m.id)).toEqual([]);
  });

  it('is never set on a class, which would open every route of the controller', () => {
    expect(marked.filter((m) => m.classMarked).map((m) => m.id)).toEqual([]);
  });

  it('every listed route carries a reason', () => {
    for (const reason of Object.values(READABLE_AFTER_EXPIRY)) {
      expect(reason.length).toBeGreaterThan(15);
    }
  });
});
