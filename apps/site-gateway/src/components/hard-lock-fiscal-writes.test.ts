import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../config/index.js';
import { runMigrations } from '../database/migrate.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from '../core/device-auth.js';
import { HardLockManager, installHardLock } from './hard-lock.js';
import type { HardLockState } from './hard-lock.js';

/**
 * The fiscal WRITES of a till behind every kind of licence lock, through real device auth and the
 * real hard lock (installHardLock). The reads of a blocked licence are in hard-lock-blocked-reads.test.ts;
 * this is the other half of the same decisions:
 *  - taking payment for an open bill and issuing its fiscal receipt keep working under every lock
 *    (the door only lets POST /fiscal/invoices through; FiscalizationService.issue then decides
 *    which order may be issued, see fiscal-issue-under-lock.test.ts);
 *  - a refund, a copy, a resend and any change to the fiscal profile are 423 under every lock.
 * The lock kind does not change a write: suspended, revoked, cancelled, a plain expiry past its grace
 * and a rolled-back clock all answer the same. A new rule for one of them has to change this table.
 * Handlers are stubs that record they ran: the question is what the door lets through.
 */

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;

const lockedWith = (reasonCode: string, extra: Partial<HardLockState> = {}): HardLockState => ({
  isLocked: true,
  reason: 'zaključano',
  reasonCode,
  allowlistedActions: [],
  ...extra,
});

/** Which locks let a storno of an already issued receipt through (owner's decision 2026-12-28). */
const STORNO_OPEN = new Set(['a plain expiry past its grace', 'suspended']);

const LOCKS: Array<[string, HardLockState]> = [
  ['a plain expiry past its grace', lockedWith('ENTITLEMENT_EXPIRED', { plainExpiry: true })],
  ['suspended', lockedWith('ENTITLEMENT_SUSPENDED', { plainExpiry: false })],
  ['revoked', lockedWith('INSTALLATION_REVOKED', { plainExpiry: false })],
  ['cancelled', lockedWith('ENTITLEMENT_EXPIRED', { plainExpiry: false })],
  ['expired, plainExpiry absent', lockedWith('ENTITLEMENT_EXPIRED')],
  [
    'suspended under a clock rollback',
    lockedWith('CLOCK_TAMPER_SUSPECTED', { plainExpiry: false, underlyingBlocked: true }),
  ],
  // Defensive: no real state is both, but a suspension flagged as hidden behind a rollback fails closed.
  [
    'a suspension flagged underlyingBlocked',
    lockedWith('ENTITLEMENT_SUSPENDED', { plainExpiry: false, underlyingBlocked: true }),
  ],
  ['a clock rollback alone', lockedWith('CLOCK_TAMPER_SUSPECTED', { plainExpiry: false })],
];

/** Writes that stay open: the bill's payment and its fiscal receipt (the service decides the order). */
const OPEN_WRITES: Array<[string, string]> = [
  ['POST', '/orders/o-1/payments'],
  ['POST', '/fiscal/invoices'],
];

/** A storno of a receipt already issued: open under an expiry and a suspension only. */
const STORNO: [string, string] = ['POST', '/fiscal/invoices/doc-1/refund'];
/** The supervisor's PIN for a storno above the threshold goes to cloud-api through the proxy. */
const STORNO_APPROVAL: [string, string] = ['POST', '/api/backend/auth/approval-assertion'];

/** Writes that are shut under every lock. */
const SHUT_WRITES: Array<[string, string]> = [
  ['POST', '/fiscal/invoices/doc-1/copy'],
  ['POST', '/fiscal/invoices/doc-1/resend'],
  ['POST', '/fiscal/profiles'],
  ['PUT', '/fiscal/profiles'],
  ['PATCH', '/fiscal/profiles'],
  ['DELETE', '/fiscal/profiles'],
  ['PUT', '/fiscal/invoices'],
  ['DELETE', '/fiscal/invoices'],
  ['DELETE', '/fiscal/invoices/doc-1'],
];

describe('fiscal writes behind a licence lock', () => {
  let db: Database.Database;
  let app: FastifyInstance;
  let reached: string[];
  let state: HardLockState;
  let till: Record<string, string>;

  beforeEach(async () => {
    reached = [];
    state = { isLocked: false, reason: 'OK', reasonCode: 'OK', allowlistedActions: [] };
    db = new Database(':memory:');
    runMigrations(db);
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status, cloud_device_id, device_type)
       VALUES ('pos-1', 'site', 'pos-1', ?, 'tenant-a', 'loc-a', 'active', 'cloud-pos-1', 'pos')`
    ).run(sha256Hex(credential));
    till = { host: '192.168.1.50:3100', 'x-device-id': 'pos-1', 'x-device-credential': credential };

    const lock = new HardLockManager({} as Config, {} as any, logger);
    vi.spyOn(lock, 'getHardLockState').mockImplementation(async () => state);
    app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger, {});
    installHardLock(app, lock);
    const record = (name: string) => async () => {
      reached.push(name);
      return { ok: true };
    };
    app.post('/orders/:id/payments', record('pay'));
    app.post('/fiscal/invoices', record('issue'));
    app.post('/fiscal/invoices/:id/refund', record('refund'));
    app.post('/api/backend/auth/approval-assertion', record('approval'));
    app.post('/fiscal/invoices/:id/copy', record('copy'));
    app.post('/fiscal/invoices/:id/resend', record('resend'));
    app.route({
      method: ['POST', 'PUT', 'PATCH', 'DELETE'],
      url: '/fiscal/profiles',
      handler: record('profile'),
    });
    app.route({ method: ['PUT', 'DELETE'], url: '/fiscal/invoices', handler: record('invoices') });
    app.delete('/fiscal/invoices/:id', record('delete-invoice'));
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    db.close();
    vi.restoreAllMocks();
  });

  const call = (method: string, url: string) =>
    app.inject({ method: method as 'POST', url, headers: till });

  it('control: with no lock every one of these routes reaches its handler', async () => {
    for (const [method, url] of [...OPEN_WRITES, STORNO, STORNO_APPROVAL, ...SHUT_WRITES]) {
      expect((await call(method, url)).statusCode, `${method} ${url}`).toBe(200);
    }
    expect(reached).toHaveLength(OPEN_WRITES.length + 2 + SHUT_WRITES.length);
  });

  describe.each(LOCKS)('%s', (_name, locked) => {
    beforeEach(() => {
      state = locked;
    });

    it.each(OPEN_WRITES)(
      '%s %s still passes the door (the open bill is finished)',
      async (m, u) => {
        expect((await call(m, u)).statusCode).toBe(200);
        expect(reached).toHaveLength(1);
      }
    );

    it.each([STORNO, STORNO_APPROVAL])(
      '%s %s: open under an expiry or a suspension, 423 under every other lock',
      async (m, u) => {
        const res = await call(m, u);
        if (STORNO_OPEN.has(_name)) {
          expect(res.statusCode).toBe(200);
          expect(reached).toHaveLength(1);
        } else {
          expect(res.statusCode).toBe(423);
          expect(res.json()).toMatchObject({ error: 'Locked', reasonCode: locked.reasonCode });
          expect(reached).toEqual([]);
        }
      }
    );

    it.each(SHUT_WRITES)(
      '%s %s is 423 with the lock reason and never reaches a handler',
      async (m, u) => {
        const res = await call(m, u);
        expect(res.statusCode).toBe(423);
        expect(res.json()).toMatchObject({ error: 'Locked', reasonCode: locked.reasonCode });
        expect(reached).toEqual([]);
      }
    );
  });
});
