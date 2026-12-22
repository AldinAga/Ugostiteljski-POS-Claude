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
  'POST /orders/:id/close':
    'the till closes an existing bill that was paid in full (the claim refuses an unpaid one; service refuses draft/open and force-close)',
  'POST /payments':
    'the till takes the money for a bill already sent to the kitchen (service refuses draft/open: a new bill is new work)',
  'GET /tables': 'the till draws the table map to find the open bills',
  'GET /tables/:id': 'the till opens one table of the map',
  'GET /auth/me': 'the signed-in screen loads its profile and permissions (needed before any read)',
  'POST /auth/ws-ticket':
    'the kitchen screen gets its live-socket ticket; the socket itself is read-only after expiry',
};

/** Identity routes: authenticated, but with no permission of their own (the caller is the subject). */
const IDENTITY_ONLY = ['GET /auth/me', 'POST /auth/ws-ticket'];

/** The only non-GET routes that may carry the marker: they finish existing work, nothing new. */
const FINISHING_WRITES = [
  'PATCH /kds/items/:itemId/bump',
  'PATCH /orders/:id/status',
  'POST /auth/ws-ticket',
  'POST /orders/:id/close',
  'POST /payments',
];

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

function markedRoutes(): { marked: Marked[]; all: string[]; scanned: number } {
  const dir = path.resolve(__dirname, '../../modules');
  const files = controllerFiles(dir);
  const marked: Marked[] = [];
  const all: string[] = [];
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
        const isMarked = Reflect.getMetadata(ALLOW_LAPSED_LICENCE_KEY, fn) === true || classMarked;
        const method = Reflect.getMetadata(METHOD_METADATA, fn) as number;
        const verb = RequestMethod[method];
        const subs = Array.isArray(sub) ? sub : [sub];
        for (const s of subs) {
          const join = ['', base, String(s)]
            .map((p) => p.replace(/^\/+|\/+$/g, ''))
            .filter(Boolean);
          const id = `${verb} /${join.join('/')}`;
          all.push(id);
          if (!isMarked) continue;
          marked.push({
            id,
            method,
            permission:
              (Reflect.getMetadata(PERMISSION_KEY, fn) as string | undefined) ?? classPerm,
            classMarked,
          });
        }
      }
    }
  }
  return { marked, all, scanned: files.length };
}

// Every route that is NOT readable after expiry, recorded once so that a new route cannot appear
// without somebody deciding. Regenerate with UPDATE_LAPSED_DECISIONS=1 and review the diff: a new
// line means "locked after expiry" is now the recorded decision for it.
const DECISIONS_FILE = path.resolve(__dirname, 'lapsed-licence-locked-routes.json');

describe('@AllowLapsedLicence: the routes that stay readable after the licence expires', () => {
  const { marked, all, scanned } = markedRoutes();

  it('every route has an explicit decision: readable (listed above) or recorded as locked', () => {
    const readable = new Set(Object.keys(READABLE_AFTER_EXPIRY));
    const locked = [...new Set(all.filter((id) => !readable.has(id)))].sort();
    if (process.env.UPDATE_LAPSED_DECISIONS === '1') {
      fs.writeFileSync(DECISIONS_FILE, JSON.stringify(locked, null, 2) + '\n');
    }
    const recorded = JSON.parse(fs.readFileSync(DECISIONS_FILE, 'utf8')) as string[];
    // A new route fails here until its decision is recorded; a removed one fails until it is dropped.
    expect(locked).toEqual(recorded);
    // The snapshot above is the guard; a near-empty scan is caught by the controller count test.
    expect(locked.length).toBeGreaterThan(0);
  });

  it('scanned the controllers (guards against an empty scan)', () => {
    expect(scanned).toBeGreaterThanOrEqual(30);
  });

  it('the marked routes are exactly the listed ones, by name', () => {
    expect(marked.map((m) => m.id).sort()).toEqual(Object.keys(READABLE_AFTER_EXPIRY).sort());
  });

  it('apart from the listed finishing writes every marked route is a GET', () => {
    expect(
      marked
        .filter((m) => m.method !== RequestMethod.GET)
        .map((m) => m.id)
        .sort()
    ).toEqual(FINISHING_WRITES);
  });

  it('every marked route still requires a permission', () => {
    expect(
      marked.filter((m) => !m.permission && !IDENTITY_ONLY.includes(m.id)).map((m) => m.id)
    ).toEqual([]);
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
