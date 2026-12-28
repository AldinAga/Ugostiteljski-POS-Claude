import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/index.js';
import { runMigrations } from '../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from '../core/device-auth.js';
import { LocalKdsService } from './kds/local-kds.service.js';
import { KdsSourceSelector } from './kds/kds-source-selector.js';
import { registerCloudProxy } from '../api/cloud-proxy.js';
import {
  HardLockManager,
  installHardLock,
  isBlockedLock,
  isBlockedReadAllowed,
} from './hard-lock.js';
import type { HardLockState } from './hard-lock.js';
import { judgeKdsLicence } from './kds/kds-licence-gate.js';

/**
 * Owner decision: a BLOCKED licence (suspended, revoked, cancelled) locks reads as well as writes,
 * except what the till needs to see, pay and close a bill that is already open, plus licence,
 * health and login. A plain EXPIRY keeps today's behaviour (every read passes).
 *
 * Real device auth, real hard lock (installHardLock), real cloud proxy with the real local KDS
 * routes, in front of a fake cloud that records what reaches it. Local routes the gateway serves
 * are stubs that record that the handler ran: the question here is whether the door lets the call
 * through, not what the handler answers.
 */

const LAN_HOST = '192.168.1.50:3100';
const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

const OPEN: HardLockState = {
  isLocked: false,
  reason: 'OK',
  reasonCode: 'OK',
  allowlistedActions: [],
};
const lockedWith = (reasonCode: string, plainExpiry?: boolean): HardLockState => ({
  isLocked: true,
  reason: 'zaključano',
  reasonCode,
  allowlistedActions: [],
  ...(plainExpiry === undefined ? {} : { plainExpiry }),
});
const EXPIRED = lockedWith('ENTITLEMENT_EXPIRED', true);
const BLOCKED: Array<[string, HardLockState]> = [
  ['suspended', lockedWith('ENTITLEMENT_SUSPENDED', false)],
  ['revoked', lockedWith('INSTALLATION_REVOKED', false)],
  ['cancelled', lockedWith('ENTITLEMENT_EXPIRED', false)],
  // An expiry the lock did not mark as a plain one is treated as blocked (fail closed).
  ['expired, plainExpiry absent', lockedWith('ENTITLEMENT_EXPIRED')],
  // A clock rollback wins as the reason, but a suspended, revoked or cancelled licence under it
  // is still blocked: the lock carries the base verdict as underlyingBlocked.
  [
    'suspended under a clock rollback',
    { ...lockedWith('CLOCK_TAMPER_SUSPECTED', false), underlyingBlocked: true },
  ],
];

/** A rolled-back clock over a licence that is not blocked: reads stay open, as before. */
const PLAIN_CLOCK_TAMPER = lockedWith('CLOCK_TAMPER_SUSPECTED', false);

/** Every KDS read that exists: the local board and the ones the proxy forwards to the cloud. */
const KDS_READS = [
  '/api/backend/kds/board?stationId=grill',
  '/api/backend/kds/expo',
  '/api/backend/kds/stations',
  '/api/backend/kds/stations/s-1',
  '/api/backend/kds/items/i-1/history',
];

/** GETs a blocked till may still make: view, pay and close an open bill, licence, health, login. */
const ALLOWED_WHEN_BLOCKED = [
  // an open bill: look at it, take payment, issue its fiscal receipt, print it
  '/orders/open?tableId=t1',
  '/orders/o-1/local',
  '/orders/o-1/payments',
  '/fiscal/invoices/doc-1',
  '/fiscal/invoices?orderId=o-1',
  '/fiscal/profiles',
  '/printers',
  '/print/jobs/j-1',
  '/api/backend/payments/cash-sessions?status=open&locationId=l1',
  '/api/backend/orders?tableId=t1',
  // login and the licence banner
  '/api/backend/auth/me',
  // the floor plan, to reach the table of an open bill (the till resolves its location first)
  '/api/backend/tables?areaId=a-1&activeOnly=true',
  '/api/backend/areas?locationId=l1',
  '/api/backend/locations?activeOnly=true',
  '/api/backend/licence/status',
  // licence, lock state, pairing handshake, health
  '/hard-lock/status',
  '/api/hard-lock/status',
  '/api/entitlement/status',
  '/api/setup-status',
  '/api/device',
  // the legacy shared credential asks who it belongs to before the till can pay (pos-web legacyCredential.ts)
  '/api/pairing/self',
  '/api/pairing/requests',
  '/api/pairing/requests/r-1',
  '/live',
  '/ready',
  '/health',
  '/build-info',
  '/metrics',
  // pages and bundles that carry no data (they show the refusal)
  '/',
  '/admin',
  '/nalepnica',
  '/fonts/geist-latin-wght-normal.woff2',
  '/kasa',
  '/kasa/',
  '/kasa/assets/index-abc.js',
  '/kasa/orders/12',
  '/kuhinja/',
];

/** Everything else a till or an operator reads. Refused when blocked, open when expired. */
/**
 * Locked under a cancelled or revoked licence, open under a suspended one: a suspended restaurant may
 * still storno a wrong receipt, so it may find it (owner's decision 2026-12-28).
 */
const OPEN_ONLY_WHEN_SUSPENDED = [
  '/fiscal/invoices',
  '/fiscal/invoices?limit=50',
  '/fiscal/invoices?x=orderId=o-1',
  '/fiscal/queue',
];

const LOCKED_WHEN_BLOCKED = [
  // new orders, the menu and the floor plan
  '/api/backend/catalog/products',
  '/api/backend/catalog/categories',
  // the floor plan's per-id reads and the menu that cloud-api allows but the open-bill path never uses
  '/api/backend/tables/t-1',
  '/api/backend/areas/a-1',
  '/api/backend/locations/l-1',
  '/api/backend/tables/t-1/qr-token',
  '/api/backend/catalog/tax-profiles',
  '/api/backend/catalog/modifier-groups',
  '/api/backend/catalog/products/p-1',
  '/api/backend/payments/methods',
  '/api/backend/payments/p-1',
  '/api/backend/orders/o-1/item-balances',
  '/api/backend/tenants/me/branding',
  '/api/backend/guest-requests',
  // history and reports
  '/api/backend/reports/sales',
  '/api/backend/orders/history',
  '/api/backend/orders/o-1',
  // operator and sync surfaces
  '/api/config/some-key',
  '/api/outbox/status',
  '/api/inbox/status',
  '/api/pairing/devices',
  '/ws',
  // unknown routes fail closed, also next to the two fiscal reads a suspension opens
  '/fiscal/reports',
  '/fiscal/queue/extra',
  '/unknown',
  '/orders/o-1',
  '/orders/open/extra',
  '/orders/o-1/local/extra',
  '/orders/o-1/payments/p-1',
  '/printers/extra',
  '/print/jobs',
  '/kasa-evil',
  '/kuhinjax',
  // look-alikes and tricks
  '/api/backend/payments/cash-sessions/s-1/movements',
  '/api/backend/auth/me/extra',
  '/api/config/k?next=/printers',
  '/api/backend/catalog/products?x=/orders/open',
  '/kasa/%2e%2e/api/config/some-key',
  '/api/backend/%6Frders',
];

describe('hard lock: reads while the licence is blocked', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let cloudServer: http.Server;
  let cloudSeen: string[];
  let reached: string[];
  let state: HardLockState;
  let till: Record<string, string>;
  let screen: Record<string, string>;

  function pair(id: string, type: string) {
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id, device_type)
       VALUES (?, 'site', ?, ?, 'tenant-a', 'loc-a', 'active', ?, ?)`
    ).run(id, id, sha256Hex(credential), `cloud-${id}`, type);
    return { host: LAN_HOST, 'x-device-id': id, 'x-device-credential': credential };
  }

  beforeEach(async () => {
    cloudSeen = [];
    reached = [];
    state = OPEN;
    cloudServer = http.createServer((req, res) => {
      cloudSeen.push(req.url ?? '');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ station: { id: 's', code: 'grill' }, orders: [], from: 'cloud' }));
    });
    await new Promise<void>((resolve) => cloudServer.listen(0, '127.0.0.1', resolve));
    const cloudUrl = `http://127.0.0.1:${(cloudServer.address() as AddressInfo).port}`;

    db = new Database(':memory:');
    runMigrations(db);
    till = pair('pos-1', 'pos');
    screen = pair('kds-1', 'kds');

    const lock = new HardLockManager({} as Config, {} as any, logger);
    vi.spyOn(lock, 'getHardLockState').mockImplementation(async () => state);

    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    installHardLock(app, lock);

    const record = (name: string) => async () => {
      reached.push(name);
      return { ok: true };
    };
    for (const url of [
      '/orders/open',
      '/orders/:id/local',
      '/orders/:id/payments',
      '/orders/:id',
      '/fiscal/invoices/:id',
      '/fiscal/invoices',
      '/fiscal/queue',
      '/fiscal/profiles',
      '/printers',
      '/print/jobs',
      '/print/jobs/:id',
      '/hard-lock/status',
      '/api/hard-lock/status',
      '/api/entitlement/status',
      '/api/setup-status',
      '/api/device',
      '/api/pairing/self',
      '/api/pairing/requests',
      '/api/pairing/requests/:id',
      '/api/pairing/devices',
      '/api/config/:key',
      '/api/outbox/status',
      '/api/inbox/status',
      '/live',
      '/ready',
      '/health',
      '/build-info',
      '/metrics',
      '/',
      '/admin',
      '/nalepnica',
      '/fonts/:file',
      '/kasa',
      '/kasa/*',
      '/kuhinja/*',
      '/ws',
      '/unknown',
    ]) {
      app.get(url, record(url));
    }
    const kds = new LocalKdsService(db, logger, {
      now: () => new Date('2026-12-22T10:00:00.000Z'),
    });
    await registerCloudProxy(app, {
      cloudApiUrl: cloudUrl,
      deviceId: 'gateway-1',
      deviceCredential: 'gateway-secret',
      localKds: {
        service: kds,
        // Mirrors the real wiring: the KDS gate reads the same lock state as the hard lock.
        getLicenceState: async () => state,
        selectorFor: () => new KdsSourceSelector({ now: () => 0, probeIntervalMs: 10_000 }),
      },
    });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    cloudServer.closeAllConnections();
    await new Promise<void>((resolve) => cloudServer.close(() => resolve()));
    db.close();
    vi.restoreAllMocks();
  });

  const read = (url: string, method: 'GET' | 'HEAD' | 'OPTIONS' = 'GET', who = till) =>
    app.inject({ method, url, headers: who });
  const touched = () => reached.length + cloudSeen.length;

  describe.each(BLOCKED)('licence %s', (_name, blockedState) => {
    beforeEach(() => {
      state = blockedState;
    });

    it.each(LOCKED_WHEN_BLOCKED)('GET %s is refused and never reaches a handler', async (url) => {
      const res = await read(url);
      expect(res.statusCode).toBe(423);
      expect(res.json()).toMatchObject({
        error: 'Locked',
        message: 'Gateway je zaključan; dozvoljene su samo radnje sa liste.',
        reasonCode: blockedState.reasonCode,
        requestedAction: 'unmapped_route',
      });
      expect(touched()).toBe(0);
    });

    it.each(OPEN_ONLY_WHEN_SUSPENDED)(
      'GET %s (find a receipt to storno): open only under a suspension',
      async (url) => {
        const res = await read(url);
        if (_name === 'suspended') {
          expect(res.statusCode).toBe(200);
          expect(touched()).toBe(1);
        } else {
          expect(res.statusCode).toBe(423);
          expect(touched()).toBe(0);
        }
      }
    );

    it.each(ALLOWED_WHEN_BLOCKED)(
      'GET %s still passes (open bill, licence, health)',
      async (url) => {
        const res = await read(url);
        expect(res.statusCode).toBe(200);
        expect(touched()).toBe(1);
      }
    );

    it('HEAD is judged like GET', async () => {
      expect((await read('/api/config/some-key', 'HEAD')).statusCode).toBe(423);
      expect((await read('/printers', 'HEAD')).statusCode).toBe(200);
      expect(touched()).toBe(1);
    });

    it('an OPTIONS preflight is never refused, so the till can still show the refusal', async () => {
      const res = await read('/api/backend/catalog/products', 'OPTIONS');
      expect(res.statusCode).not.toBe(423);
      expect(touched()).toBe(0);
    });

    it('the local kitchen board is refused through the real route, with the body kds-web reads', async () => {
      const res = await read('/api/backend/kds/board?stationId=grill', 'GET', screen);
      expect(res.statusCode).toBe(423);
      expect(res.json()).toMatchObject({
        code: 'KDS_LICENCE_LOCKED',
        reasonCode: blockedState.reasonCode,
      });
      expect(cloudSeen).toEqual([]);
    });

    it.each(KDS_READS)('KDS read %s answers KDS_LICENCE_LOCKED, as the board does', async (url) => {
      const res = await read(url, 'GET', screen);
      expect(res.statusCode).toBe(423);
      // Same status and same body as the local board route gives, which is what kds-web reads.
      const board = await read('/api/backend/kds/board?stationId=grill', 'GET', screen);
      expect(res.json()).toEqual(board.json());
      expect(res.json()).toMatchObject({
        statusCode: 423,
        code: 'KDS_LICENCE_LOCKED',
        reasonCode: blockedState.reasonCode,
      });
      expect(touched()).toBe(0);
    });

    it('a KDS HEAD answers the same', async () => {
      const res = await read('/api/backend/kds/expo', 'HEAD', screen);
      expect(res.statusCode).toBe(423);
      expect(touched()).toBe(0);
    });

    it('the cloud proxy wildcard refuses a GET it would forward', async () => {
      const res = await read('/api/backend/catalog/products');
      expect(res.statusCode).toBe(423);
      expect(cloudSeen).toEqual([]);
    });
  });

  describe("a plain expiry keeps today's behaviour", () => {
    beforeEach(() => {
      state = EXPIRED;
    });

    it.each([...ALLOWED_WHEN_BLOCKED, ...LOCKED_WHEN_BLOCKED].filter((u) => !u.includes('%')))(
      'GET %s is not refused by the lock',
      async (url) => {
        const res = await read(url);
        expect(res.statusCode).not.toBe(423);
      }
    );

    it('the kitchen board stays readable', async () => {
      const res = await read('/api/backend/kds/board?stationId=grill', 'GET', screen);
      expect(res.statusCode).toBe(200);
    });

    it('the other KDS reads still pass the door', async () => {
      for (const url of KDS_READS) {
        const res = await read(url, 'GET', screen);
        expect(res.statusCode, url).toBe(200);
      }
    });
  });

  describe('a rolled-back clock over a licence that is not blocked', () => {
    beforeEach(() => {
      state = PLAIN_CLOCK_TAMPER;
    });

    it.each([...ALLOWED_WHEN_BLOCKED, ...LOCKED_WHEN_BLOCKED].filter((u) => !u.includes('%')))(
      'GET %s is not refused by the lock (as before)',
      async (url) => {
        const res = await read(url);
        expect(res.statusCode).not.toBe(423);
      }
    );
  });

  describe('an active licence', () => {
    it.each([...ALLOWED_WHEN_BLOCKED, ...LOCKED_WHEN_BLOCKED].filter((u) => !u.includes('%')))(
      'GET %s is not refused',
      async (url) => {
        const res = await read(url);
        expect(res.statusCode).not.toBe(423);
      }
    );
  });
});

describe('the 423 bodies tell a cancelled subscription from an expiry (plainExpiry)', () => {
  const CASES: Array<[string, HardLockState, boolean | undefined]> = [
    ['plain expiry', EXPIRED, true],
    ['cancelled', lockedWith('ENTITLEMENT_EXPIRED', false), false],
    ['expiry without the marker', lockedWith('ENTITLEMENT_EXPIRED'), false],
    ['suspended', lockedWith('ENTITLEMENT_SUSPENDED', false), undefined],
    ['revoked', lockedWith('INSTALLATION_REVOKED', false), undefined],
    ['clock tamper', lockedWith('CLOCK_TAMPER_SUSPECTED', false), undefined],
  ];

  function fakeReply() {
    const sent: { status?: number; body?: any } = {};
    const reply = {
      code: (n: number) => {
        sent.status = n;
        return { send: (b: unknown) => void (sent.body = b) };
      },
    };
    return { sent, reply };
  }
  const managerIn = (state: HardLockState) => {
    const lock = new HardLockManager({} as Config, {} as any, logger);
    vi.spyOn(lock, 'getHardLockState').mockResolvedValue(state);
    return lock;
  };

  describe.each(CASES)('%s', (_name, state, expected) => {
    const check = (body: any) => {
      if (expected === undefined) expect(body).not.toHaveProperty('plainExpiry');
      else expect(body.plainExpiry).toBe(expected);
    };

    it('a refused write (generic Locked)', async () => {
      const { sent, reply } = fakeReply();
      await managerIn(state).hardLockMiddleware({ method: 'POST', url: '/orders' }, reply as any);
      expect(sent.status).toBe(423);
      expect(sent.body.error).toBe('Locked');
      check(sent.body);
    });

    it('a refused print (preHandler Locked)', async () => {
      const { sent, reply } = fakeReply();
      await managerIn(state).hardLockPreHandler(
        { method: 'POST', url: '/print/jobs', body: {} },
        reply as any
      );
      expect(sent.status).toBe(423);
      check(sent.body);
    });

    it('the kitchen gate body', () => {
      const verdict = judgeKdsLicence(state, { kind: 'read' });
      if (verdict.allow) return void expect(expected).toBe(true); // a plain expiry keeps the kitchen open
      expect(verdict.body.code).toBe('KDS_LICENCE_LOCKED');
      check(verdict.body);
    });
  });

  it.each(['/ws/kds', '/api/backend/kds/expo'])(
    'the door answers a blocked read of %s with the kitchen body',
    async (url) => {
      const { sent, reply } = fakeReply();
      await managerIn(lockedWith('ENTITLEMENT_EXPIRED', false)).hardLockMiddleware(
        { method: 'GET', url },
        reply as any
      );
      expect(sent.status).toBe(423);
      expect(sent.body).toMatchObject({
        code: 'KDS_LICENCE_LOCKED',
        reasonCode: 'ENTITLEMENT_EXPIRED',
        plainExpiry: false,
      });
    }
  );
});

describe('a clock set back more than ten minutes over a stored licence, through the gateway', () => {
  // The SDK answers INVALID clock_rollback before it looks at the subscription, so the live
  // licence has no status; the lock then reads the status signed into the stored licence.
  const base = {
    activated: true,
    revoked: false,
    state: 'INVALID',
    reason: 'clock_rollback',
    subscriptionStatus: null,
    centralAdminReachable: true,
    graceUntil: null,
  };
  const CASES: Array<[string, Record<string, unknown>, boolean]> = [
    ['suspended', { lastSignedSubscriptionStatus: 'suspended' }, true],
    ['cancelled', { lastSignedSubscriptionStatus: 'cancelled' }, true],
    ['revoked', { revoked: true, lastSignedSubscriptionStatus: 'active' }, true],
    ['a plain expiry (active)', { lastSignedSubscriptionStatus: 'active' }, false],
    ['no stored licence', { lastSignedSubscriptionStatus: null }, false],
    ['a status field this code does not know', {}, false],
  ];

  describe.each(CASES)('%s', (_name, over, blocked) => {
    let app: FastifyInstance;
    let reached: string[];
    beforeEach(async () => {
      reached = [];
      const lock = new HardLockManager(
        {} as Config,
        {
          licence: { evaluate: () => ({ ...base, ...over }) as any },
          clock: { isRollbackSuspected: () => false, getLastTrustedTime: () => null },
        } as any,
        logger
      );
      app = Fastify();
      installHardLock(app, lock);
      app.get('/api/backend/*', async (request) => {
        reached.push(request.url);
        return { ok: true };
      });
      app.get('/api/pairing/self', async (request) => {
        reached.push(request.url);
        return { ok: true };
      });
      await app.ready();
    });
    afterEach(async () => {
      await app.close();
    });

    it(
      blocked ? 'the menu is refused, the open-bill path stays' : 'reads stay open as before',
      async () => {
        const menu = await app.inject({ method: 'GET', url: '/api/backend/catalog/products' });
        expect(menu.statusCode).toBe(blocked ? 423 : 200);
        for (const url of ['/api/backend/tables', '/api/backend/areas', '/api/pairing/self']) {
          expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(200);
        }
        expect(reached.includes('/api/backend/catalog/products')).toBe(!blocked);
      }
    );
  });
});

describe('isBlockedReadAllowed: the admin-token and static pages the device matrix cannot reach', () => {
  it.each([
    '/api/cloud-link',
    '/admin',
    '/admin/app.js',
    '/setup.js',
    '/to-top.js',
    '/nalepnica.js',
    '/fiscal/invoices?orderId=o-1&limit=5',
  ])('%s is answered', (url) => {
    expect(isBlockedReadAllowed(url)).toBe(true);
  });

  it.each([
    '/api/cloud-link/extra',
    '/admin/other.js',
    '/fiscal/invoices?orderId=',
    '/fiscal/invoices?limit=5',
    '//kasa/x',
    '/kasa/../api/config/k',
    '/kasa;x/y',
    '',
    'api/config/k',
    // Admin-token routes: device auth answers a device 401 before the lock, so the matrix above
    // cannot show them; the matcher is asked directly.
    '/api/outbox/failed',
    '/api/outbox/status',
    '/api/config/some-key',
    '/api/pairing/devices',
    '/api/backend/kds/board/extra',
    '/api/pairing/self/extra',
    '/api/pairing/selfx',
  ])('%s is not', (url) => {
    expect(isBlockedReadAllowed(url)).toBe(false);
  });
});

describe('isBlockedLock: which locks are "blocked"', () => {
  it.each([
    ['unlocked', OPEN, false],
    ['plain expiry', EXPIRED, false],
    ['suspended', lockedWith('ENTITLEMENT_SUSPENDED', false), true],
    ['revoked', lockedWith('INSTALLATION_REVOKED', false), true],
    ['cancelled', lockedWith('ENTITLEMENT_EXPIRED', false), true],
    ['expiry without the plain marker', lockedWith('ENTITLEMENT_EXPIRED'), true],
    // Not part of the owner's decision: they keep today's reads (see the PR notes).
    ['not activated', lockedWith('ENTITLEMENT_MISSING', false), false],
    ['not activated, offline', lockedWith('ENTITLEMENT_MISSING_OFFLINE', false), false],
    ['clock tamper', lockedWith('CLOCK_TAMPER_SUSPECTED', false), false],
    [
      'clock tamper over a blocked licence',
      { ...lockedWith('CLOCK_TAMPER_SUSPECTED', false), underlyingBlocked: true },
      true,
    ],
    // underlyingBlocked means nothing while unlocked
    ['unlocked with the flag', { ...OPEN, underlyingBlocked: true }, false],
  ] as Array<[string, HardLockState, boolean]>)('%s', (_name, s, expected) => {
    expect(isBlockedLock(s)).toBe(expected);
  });

  it('the real classification marks suspended, revoked and cancelled blocked and an expiry not', async () => {
    const snapshot = (over: Record<string, unknown>) =>
      ({
        activated: true,
        revoked: false,
        state: 'EXPIRED',
        subscriptionStatus: 'active',
        centralAdminReachable: true,
        graceUntil: null,
        ...over,
      }) as any;
    const verdict = async (over: Record<string, unknown>, rollback = false) => {
      const lock = new HardLockManager(
        {} as Config,
        {
          licence: { evaluate: () => snapshot(over) },
          clock: { isRollbackSuspected: () => rollback, getLastTrustedTime: () => null },
        } as any,
        logger
      );
      const s = await lock.getHardLockState();
      // A revoked installation keeps its own reason (it is checked before the clock).
      if (rollback && !over.revoked) expect(s.reasonCode).toBe('CLOCK_TAMPER_SUSPECTED');
      return isBlockedLock(s);
    };
    // The clock reason wins as the reason, but what is blocked underneath stays blocked.
    expect(await verdict({ subscriptionStatus: 'suspended' }, true)).toBe(true);
    expect(await verdict({ revoked: true }, true)).toBe(true);
    expect(await verdict({ subscriptionStatus: 'cancelled' }, true)).toBe(true);
    // A rollback over a plain expiry, a valid licence, grace, or one the SDK itself could not
    // verify has nothing blocked underneath: reads stay open, as before.
    expect(await verdict({ subscriptionStatus: 'active' }, true)).toBe(false);
    expect(await verdict({ state: 'VALID', subscriptionStatus: 'active' }, true)).toBe(false);
    expect(await verdict({ state: 'GRACE', subscriptionStatus: 'active' }, true)).toBe(false);
    // The SDK itself refused (INVALID clock_rollback, a clock set back more than ~10 minutes): it
    // drops the status of the licence it refused, so the last SIGNED status the gateway stored
    // when it accepted that licence decides. Only a signed block keeps the reads locked.
    const refused = (lastSigned: string | null, extra: Record<string, unknown> = {}) =>
      verdict(
        {
          state: 'INVALID',
          reason: 'clock_rollback',
          subscriptionStatus: null,
          lastSignedSubscriptionStatus: lastSigned,
          ...extra,
        },
        true
      );
    expect(await refused('suspended')).toBe(true);
    expect(await refused('cancelled')).toBe(true);
    expect(await refused(null, { revoked: true })).toBe(true);
    expect(await refused('active')).toBe(false);
    expect(await refused('trial')).toBe(false);
    expect(await refused('past_due')).toBe(false);
    expect(await refused(null)).toBe(false);
    expect(await refused('something-new')).toBe(false);
    // Only the clock refusal reads the stored status: another INVALID reason is not widened.
    expect(
      await verdict(
        {
          state: 'INVALID',
          reason: 'bad_signature',
          subscriptionStatus: null,
          lastSignedSubscriptionStatus: 'suspended',
        },
        true
      )
    ).toBe(false);
    expect(await verdict({ activated: false, subscriptionStatus: null }, true)).toBe(false);
    expect(await verdict({ subscriptionStatus: 'suspended' })).toBe(true);
    expect(await verdict({ revoked: true })).toBe(true);
    expect(await verdict({ subscriptionStatus: 'cancelled' })).toBe(true);
    expect(await verdict({ subscriptionStatus: 'active' })).toBe(false);
    expect(await verdict({ state: 'VALID', subscriptionStatus: 'active' })).toBe(false);
  });
});
