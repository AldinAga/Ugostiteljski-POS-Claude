/**
 * Every route that changes data (POST, PUT, PATCH, DELETE) has an explicit licence classification:
 *
 *  - LOCKED: no marker, LicenceGuard (a global guard) refuses it once the licence is expired,
 *    blocked or missing. This is the default, and it must also be recorded in
 *    lapsed-licence-locked-routes.json.
 *  - FINISHES_EXISTING_WORK: @AllowLapsedLicence, still works after a genuine expiry because it only
 *    finishes work that already exists (the service refuses anything new).
 *  - EXEMPT: @SkipAuth or @SkipLicence, so LicenceGuard never looks at it. Each needs a reason below.
 *
 * A new mutating route that is added without a decision fails here (or in the recorded-decisions
 * test next door); an exemption nobody wrote a reason for fails here.
 */
import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import * as fs from 'fs';
import * as path from 'path';
import { ALLOW_LAPSED_LICENCE_KEY } from './lapsed-licence.decorator';
import { SKIP_AUTH_KEY } from './jwt-auth.decorator';
import { SKIP_LICENCE_KEY } from '../../modules/licence/skip-licence.decorator';

/** Mutating routes LicenceGuard never evaluates, and why that is acceptable. */
const EXEMPT: Record<string, string> = {
  'POST /auth/login': 'no session yet; a locked owner must still sign in to reach the renewal page',
  'POST /auth/login/discover': 'pre-login lookup of which restaurants an account belongs to',
  'POST /auth/logout': 'ending a session must always work',
  'POST /auth/owner-activation': 'first-time owner activation, before any licence exists',
  'POST /auth/register': 'public sign-up stub, creates no tenant data',
  'POST /employees/verify-pin':
    'staff PIN sign-in; opens a session, the routes behind it are locked by the guard',
  'POST /employees/verify-manager-pin':
    'answers allowed or not for a kitchen screen, issues no session and writes nothing',
  'POST /guest/session':
    'guest QR session start; the guest licence refusal is applied in GuestService (402)',
  'POST /devices/:id/heartbeat': 'device credential auth; liveness only, no business data',
  'POST /devices/:id/update-channel': 'device credential auth; read of the update channel',
  'POST /devices/gateway-claims/status': 'gateway asks whether its claim was approved',
  'POST /devices/pairing-codes/redeem': 'pairing is the way a device gets credentials at all',
  'POST /devices/terminal-requests': 'gateway device auth; a terminal asks to be paired',
  'POST /devices/terminal-requests/acknowledge': 'gateway device auth; terminal pairing step',
  'POST /devices/terminal-requests/unapplied': 'gateway device auth; terminal pairing step',
  'POST /devices/terminal-requests/withdraw': 'gateway device auth; terminal pairing step',
  'POST /fiscal/storno-approval-threshold/acknowledge':
    'gateway device auth; acknowledges a setting, creates no order or bill',
  'POST /onboarding/devices/where': 'public lookup used before a device is paired',
  'POST /onboarding/gateways/announce': 'public gateway announcement before pairing',
  'POST /onboarding/locate': 'public lookup of the region for a code',
  'POST /telemetry/crash': 'crash reports must arrive in every licence state (own feature flag)',
  'DELETE /internal/demo-tenants/:id': 'internal demo tooling, separate internal token',
  'POST /internal/demo-tenants': 'internal demo tooling, separate internal token',
  'POST /internal/demo-tenants/:id/reset': 'internal demo tooling, separate internal token',
  'POST /internal/jobs/daily-summary': 'internal scheduled job, separate internal token',
  'POST /internal/jobs/parent-feed': 'internal scheduled job, separate internal token',
  'POST /internal/jobs/parent-licence-sweep':
    'internal job that refreshes licences; it must run for a lapsed tenant to unlock it',
  // Open questions, recorded so they stay visible. Do not read these as decided.
  'POST /sync/events':
    'PENDING OWNER DECISION: gateway sync, every event type except the KDS bump passes under a block',
  'POST /sync/orders/:orderId/adopt':
    'PENDING OWNER DECISION: gateway adopts an order into the cloud, same open question as /sync/events',
  'POST /sync/orders/:orderId/release': 'releases an adoption; creates nothing',
  'POST /delivery/:platform/webhook':
    'PENDING OWNER DECISION: signature-verified Wolt/Glovo webhook that CREATES an order; nothing in the delivery module checks the licence',
};

/** Mutating routes carrying @AllowLapsedLicence: they finish existing work, never start new work. */
const FINISHES_EXISTING_WORK: Record<string, string> = {
  'PATCH /kds/items/:itemId/bump': 'moves an item already on a ticket; refuses closed orders',
  'PATCH /orders/:id/status': 'service refuses draft, open-to-kitchen and force-close when lapsed',
  'POST /auth/ws-ticket': 'live-socket ticket, the socket itself is read-only after expiry',
  'POST /orders/:id/close': 'closes a bill paid in full; the claim refuses an unpaid one',
  'POST /payments': 'takes money for an existing bill; service refuses a draft bill',
  'POST /payments/cash-sessions': 'opens the shift so cash for an open bill can be taken',
  'POST /payments/cash-sessions/:id/close': 'closes the shift opened to settle bills',
  'POST /payments/cash-sessions/:id/reconcile': 'manager reconciles that shift',
};

const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return walk(full);
    return e.name.endsWith('.controller.ts') ? [full] : [];
  });

function scan() {
  const all: string[] = [];
  const exempt: string[] = [];
  const finishing: string[] = [];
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
        const has = (key: string) =>
          Reflect.getMetadata(key, fn) === true || Reflect.getMetadata(key, ctrl) === true;
        for (const s of Array.isArray(sub) ? sub : [sub]) {
          const parts = ['', base, String(s)]
            .map((p) => p.replace(/^\/+|\/+$/g, ''))
            .filter(Boolean);
          const id = `${verb} /${parts.join('/')}`;
          all.push(id);
          if (has(SKIP_AUTH_KEY) || has(SKIP_LICENCE_KEY)) exempt.push(id);
          else if (has(ALLOW_LAPSED_LICENCE_KEY)) finishing.push(id);
        }
      }
    }
  }
  return { all, exempt, finishing };
}

describe('every mutating route has an explicit licence classification', () => {
  const { all, exempt, finishing } = scan();
  const recorded = JSON.parse(
    fs.readFileSync(path.resolve(__dirname, 'lapsed-licence-locked-routes.json'), 'utf8')
  ) as { locked: string[] };

  it('scanned a real number of mutating routes (guards against an empty scan)', () => {
    expect(all.length).toBeGreaterThan(150);
  });

  it('the exempt routes are exactly the ones listed with a reason', () => {
    expect([...new Set(exempt)].sort()).toEqual(Object.keys(EXEMPT).sort());
  });

  it('the routes that finish existing work are exactly the ones listed with a reason', () => {
    expect([...new Set(finishing)].sort()).toEqual(Object.keys(FINISHES_EXISTING_WORK).sort());
  });

  it('every other mutating route is locked, and recorded as locked', () => {
    const decided = new Set([...Object.keys(EXEMPT), ...Object.keys(FINISHES_EXISTING_WORK)]);
    const locked = [...new Set(all.filter((id) => !decided.has(id)))];
    expect(locked.length).toBeGreaterThan(100);
    expect(locked.filter((id) => !recorded.locked.includes(id))).toEqual([]);
    // and nothing recorded as locked is actually exempt or finishing
    expect(recorded.locked.filter((id) => decided.has(id))).toEqual([]);
  });

  it('every reason says something', () => {
    for (const reason of [...Object.values(EXEMPT), ...Object.values(FINISHES_EXISTING_WORK)]) {
      expect(reason.length).toBeGreaterThan(20);
    }
  });

  it('open questions stay visible: these exemptions are marked PENDING OWNER DECISION', () => {
    const pending = Object.keys(EXEMPT).filter((id) => EXEMPT[id].startsWith('PENDING'));
    expect(pending.sort()).toEqual([
      'POST /delivery/:platform/webhook',
      'POST /sync/events',
      'POST /sync/orders/:orderId/adopt',
    ]);
  });
});
