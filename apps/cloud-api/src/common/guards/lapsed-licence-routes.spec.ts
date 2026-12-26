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
import { ALLOW_BLOCKED_LICENCE_KEY } from './blocked-licence.decorator';
import { SKIP_AUTH_KEY } from './jwt-auth.decorator';
import { SKIP_LICENCE_KEY } from '../../modules/licence/skip-licence.decorator';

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
    'the till closes an existing bill that was paid in full (the claim refuses an unpaid one; service refuses draft and force-close)',
  'POST /payments':
    'the till takes the money for an existing bill, sent or not (service refuses draft: a new bill is new work)',
  'GET /guest/orders/:id/status': 'the guest keeps seeing the status of the order they placed',
  'GET /guest/requests': 'the guest keeps seeing the requests they already made',
  'GET /areas': 'the till draws the room/zone map to find the open bills',
  'GET /areas/:id': 'the till opens one area of the map',
  'GET /locations': 'the till names its location (receipts, shift)',
  'GET /locations/:id': 'the till opens its location',
  'GET /catalog/categories': 'the till shows item names and prices of an existing bill',
  'GET /catalog/modifier-groups': 'the till shows the modifiers on an existing bill',
  'GET /catalog/products': 'the till shows item names and prices of an existing bill',
  'GET /catalog/products/:id': 'the till opens one product of an existing bill',
  'GET /catalog/tax-profiles': 'the till shows the tax lines of an existing bill',
  'GET /payments': 'the till lists the payments already taken',
  'GET /payments/:id': 'the till opens one payment already taken',
  'GET /payments/methods': 'the till offers the payment methods to settle an existing bill',
  'POST /payments/cash-sessions':
    'the till opens its shift so cash for an already open bill can be taken (starts no new order)',
  'POST /payments/cash-sessions/:id/close': 'the till closes the shift it opened to settle bills',
  'POST /payments/cash-sessions/:id/reconcile': 'the manager reconciles that shift',
  'GET /payments/cash-sessions': 'the till finds its open cash session to take cash',
  'GET /payments/cash-sessions/:id/movements': 'the till reads its cash session movements',
  'GET /payments/cash-sessions/:id/summary': 'the till reads its cash session summary',
  'GET /tables': 'the till draws the table map to find the open bills',
  'GET /tables/:id': 'the till opens one table of the map',
  'POST /auth/ws-ticket':
    'the kitchen screen gets its live-socket ticket; the socket itself is read-only after expiry',
};

/** Identity routes: authenticated, but with no permission of their own (the caller is the subject). */
const IDENTITY_ONLY = ['POST /auth/ws-ticket'];

/** The only non-GET routes that may carry the marker: they finish existing work, nothing new. */
const FINISHING_WRITES = [
  'PATCH /kds/items/:itemId/bump',
  'PATCH /orders/:id/status',
  'POST /auth/ws-ticket',
  'POST /orders/:id/close',
  'POST /payments',
  'POST /payments/cash-sessions',
  'POST /payments/cash-sessions/:id/close',
  'POST /payments/cash-sessions/:id/reconcile',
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

/**
 * The owner-approved set that still works under a SUSPENDED, REVOKED or CANCELLED licence
 * ("Da, ostaje", 2026-12-22): see, pay and close a bill that was already open. Nothing else: no new
 * orders or items, no sending to the kitchen, no menu, no kitchen board or bump.
 */
const BLOCKED_STILL_WORKS = [
  'GET /areas',
  'GET /catalog/categories',
  'GET /catalog/products',
  'GET /locations',
  'GET /locations/:id',
  'GET /orders',
  'GET /orders/:id',
  'GET /orders/:id/item-balances',
  'GET /payments',
  'GET /payments/:id',
  'GET /payments/cash-sessions',
  'GET /payments/cash-sessions/:id/movements',
  'GET /payments/cash-sessions/:id/summary',
  'GET /payments/methods',
  'GET /tables',
  'GET /tables/:id',
  'POST /orders/:id/close',
  'POST /payments',
  'POST /payments/cash-sessions',
  'POST /payments/cash-sessions/:id/close',
  'POST /payments/cash-sessions/:id/reconcile',
];

function markedRoutes(): {
  marked: Marked[];
  all: string[];
  bypass: string[];
  blocked: { id: string; classMarked: boolean }[];
  scanned: number;
} {
  const dir = path.resolve(__dirname, '../../modules');
  const files = controllerFiles(dir);
  const marked: Marked[] = [];
  const all: string[] = [];
  // Routes LicenceGuard never evaluates (@SkipAuth or @SkipLicence on the handler or the class):
  // they answer in every licence state, so "locked" would be a false description of them.
  const bypass: string[] = [];
  const blocked: { id: string; classMarked: boolean }[] = [];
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
          const skips = [SKIP_AUTH_KEY, SKIP_LICENCE_KEY].some(
            (key) =>
              Reflect.getMetadata(key, fn) === true || Reflect.getMetadata(key, ctrl) === true
          );
          if (skips) bypass.push(id);
          const blockedClass = Reflect.getMetadata(ALLOW_BLOCKED_LICENCE_KEY, ctrl) === true;
          if (blockedClass || Reflect.getMetadata(ALLOW_BLOCKED_LICENCE_KEY, fn) === true) {
            blocked.push({ id, classMarked: blockedClass });
          }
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
  return { marked, all, bypass, blocked, scanned: files.length };
}

// Every route that is NOT readable after expiry, recorded once so that a new route cannot appear
// without somebody deciding. Regenerate with UPDATE_LAPSED_DECISIONS=1 and review the diff: a new
// line means "locked after expiry" is now the recorded decision for it.
const DECISIONS_FILE = path.resolve(__dirname, 'lapsed-licence-locked-routes.json');

describe('@AllowLapsedLicence: the routes that stay readable after the licence expires', () => {
  const { marked, all, bypass, blocked, scanned } = markedRoutes();

  it('under a blocked licence exactly the till set still works, and it is part of the expiry set', () => {
    expect(blocked.map((b) => b.id).sort()).toEqual([...BLOCKED_STILL_WORKS].sort());
    expect(blocked.filter((b) => b.classMarked)).toEqual([]);
    const readable = new Set(Object.keys(READABLE_AFTER_EXPIRY));
    expect(BLOCKED_STILL_WORKS.filter((id) => !readable.has(id))).toEqual([]);
  });

  // Routes that were in the till set but no till screen calls on the way to paying an open bill
  // (checked against pos-web, admin-web, owner-mobile and the gateway). Each is locked under a
  // block and stays readable after a genuine expiry.
  it.each([
    'GET /areas/:id',
    'GET /catalog/modifier-groups',
    'GET /catalog/products/:id',
    'GET /catalog/tax-profiles',
  ])('%s is no longer in the blocked set but stays readable after expiry', (id) => {
    expect(blocked.map((b) => b.id)).not.toContain(id);
    expect(marked.map((m) => m.id)).toContain(id);
  });

  it('nothing that starts new work or touches the kitchen is in the blocked set', () => {
    const forbidden = BLOCKED_STILL_WORKS.filter(
      (id) =>
        id.startsWith('GET /kds') ||
        id.startsWith('PATCH /kds') ||
        id === 'PATCH /orders/:id/status' ||
        id === 'POST /auth/ws-ticket' ||
        id === 'POST /orders' ||
        id.includes('/items') ||
        id.includes('/send')
    );
    expect(forbidden).toEqual([]);
  });

  it('every route has an explicit decision: readable (listed above), bypassing the licence, or locked', () => {
    const readable = new Set(Object.keys(READABLE_AFTER_EXPIRY));
    const bypassing = new Set(bypass);
    const locked = [...new Set(all.filter((id) => !readable.has(id) && !bypassing.has(id)))].sort();
    const decisions = { locked, bypassLicence: [...bypassing].sort() };
    if (process.env.UPDATE_LAPSED_DECISIONS === '1') {
      fs.writeFileSync(DECISIONS_FILE, JSON.stringify(decisions, null, 2) + '\n');
    }
    const recorded = JSON.parse(fs.readFileSync(DECISIONS_FILE, 'utf8')) as typeof decisions;
    // A new route fails here until its decision is recorded; a removed one fails until it is dropped.
    expect(decisions).toEqual(recorded);
    expect(locked.length).toBeGreaterThan(0);
    expect(decisions.bypassLicence.length).toBeGreaterThan(0);
  });

  it('a route that bypasses the licence is never recorded as locked, and is not also marked readable', () => {
    const recorded = JSON.parse(fs.readFileSync(DECISIONS_FILE, 'utf8')) as {
      locked: string[];
      bypassLicence: string[];
    };
    expect(recorded.locked.filter((id) => bypass.includes(id))).toEqual([]);
    expect(Object.keys(READABLE_AFTER_EXPIRY).filter((id) => bypass.includes(id))).toEqual([]);
    // The routes the product relies on to answer in every state.
    // /auth/me must answer in EVERY licence state (NONE too): a locked owner who reloads needs it
    // to reach the renewal page.
    for (const id of ['GET /auth/me', 'GET /licence/status', 'POST /sync/events']) {
      expect(recorded.bypassLicence).toContain(id);
    }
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
