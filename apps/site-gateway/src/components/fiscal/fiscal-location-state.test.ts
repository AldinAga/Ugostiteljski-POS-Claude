import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { HeartbeatWorker } from '../heartbeat-worker.js';
import {
  FiscalLocationState,
  LIVE_STATUS_TTL_MS,
  parseFiscalLocations,
} from './fiscal-location-state.js';
import { registerFiscalRoutes } from './fiscal-routes.js';
import { FiscalizationService, type IssueInput } from './fiscalization.service.js';
import {
  DeviceAuthService,
  generateDeviceCredential,
  registerDeviceAuth,
  sha256Hex,
} from '../../core/device-auth.js';
import { EmployeeAssertionVerifier } from '../../core/employee-assertion.js';
import { makeAssertion, makeKeyPair } from '../../test-support/employee-assertion.js';

/**
 * A demo location must never reach a real fiscal provider. The service tests below go through the
 * real provider resolution (no injected provider) with a spy on the global fetch, so "the real
 * provider was not called" is measured at the network boundary, not asserted about a fake.
 */

const TENANT = 't-demo';
const LOCATION = 'loc-demo';
const KEY_ENV = 'FISCAL_DEMO_TEST_KEY';

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
}

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db);
  return db;
}

function input(orderId: string): IssueInput {
  return {
    tenantId: TENANT,
    locationId: LOCATION,
    orderId,
    totalAmountMinor: 10000,
    items: [
      {
        name: 'Espresso',
        taxLabel: 'Đ',
        totalAmountMinor: 10000,
        unitPriceMinor: 5000,
        quantity: 2,
      },
    ],
    payments: [{ amountMinor: 10000, paymentType: 'Cash' }],
  };
}

describe('parseFiscalLocations', () => {
  it('keeps well-formed entries and reads isDemo:false with no provider as live', () => {
    expect(
      parseFiscalLocations([
        { locationId: 'a', isDemo: true },
        { locationId: 'b', isDemo: false },
        { locationId: 'c', isDemo: false, fiscalProvider: 'live' },
      ])
    ).toEqual([
      { locationId: 'a', isDemo: true },
      { locationId: 'b', isDemo: false },
      { locationId: 'c', isDemo: false },
    ]);
  });

  it('treats an entry that contradicts itself as demo', () => {
    expect(
      parseFiscalLocations([{ locationId: 'a', isDemo: false, fiscalProvider: 'mock' }])
    ).toEqual([{ locationId: 'a', isDemo: true }]);
  });

  it.each([
    ['not an array', { locationId: 'a', isDemo: false }],
    ['null', null],
    ['string flag', [{ locationId: 'a', isDemo: 'false' }]],
    ['missing flag', [{ locationId: 'a' }]],
    ['empty location', [{ locationId: '', isDemo: false }]],
    ['numeric location', [{ locationId: 7, isDemo: false }]],
    ['null entry', [null]],
  ])('drops %s', (_name, raw) => {
    expect(parseFiscalLocations(raw)).toEqual([]);
  });
});

describe('FiscalLocationState', () => {
  let db: Database.Database;
  let clock: number;
  let state: FiscalLocationState;

  beforeEach(() => {
    db = makeDb();
    clock = Date.parse('2026-12-19T10:00:00Z');
    state = new FiscalLocationState(db, () => clock);
  });
  afterEach(() => db.close());

  it('a location nobody has described is unconfirmed, not live', () => {
    expect(state.verdict('x')).toEqual({ real: false, reason: 'unconfirmed' });
  });

  it('a demo answer is demo, whatever its age', () => {
    state.record([{ locationId: 'x', isDemo: true }]);
    clock += 10 * LIVE_STATUS_TTL_MS;
    expect(state.verdict('x')).toEqual({ real: false, reason: 'demo' });
  });

  it('a live answer holds up to the TTL and then expires', () => {
    state.record([{ locationId: 'x', isDemo: false }]);
    expect(state.verdict('x')).toEqual({ real: true });
    clock += LIVE_STATUS_TTL_MS;
    expect(state.verdict('x')).toEqual({ real: true });
    clock += 1;
    expect(state.verdict('x')).toEqual({ real: false, reason: 'expired' });
  });

  it('a fresh live answer restarts the TTL', () => {
    state.record([{ locationId: 'x', isDemo: false }]);
    clock += LIVE_STATUS_TTL_MS;
    state.record([{ locationId: 'x', isDemo: false }]);
    clock += LIVE_STATUS_TTL_MS;
    expect(state.verdict('x')).toEqual({ real: true });
  });

  it('a later demo answer overrides an earlier live one', () => {
    state.record([{ locationId: 'x', isDemo: false }]);
    state.record([{ locationId: 'x', isDemo: true }]);
    expect(state.verdict('x')).toEqual({ real: false, reason: 'demo' });
  });

  it('an unreadable timestamp is expired, never live', () => {
    db.prepare(
      `INSERT INTO fiscal_location_state (location_id, is_demo, confirmed_at) VALUES ('x', 0, 'garbage')`
    ).run();
    expect(state.verdict('x')).toEqual({ real: false, reason: 'expired' });
  });

  it('keeps locations apart', () => {
    state.record([
      { locationId: 'a', isDemo: true },
      { locationId: 'b', isDemo: false },
    ]);
    expect(state.verdict('a').real).toBe(false);
    expect(state.verdict('b').real).toBe(true);
  });
});

describe('FiscalizationService with a real-provider profile', () => {
  let db: Database.Database;
  let logger: ReturnType<typeof makeLogger>;
  let fetchSpy: ReturnType<typeof vi.fn>;
  let service: FiscalizationService;
  let state: FiscalLocationState;

  beforeEach(() => {
    db = makeDb();
    logger = makeLogger();
    process.env[KEY_ENV] = 'secret-for-test';
    fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        invoiceNumber: 'REAL-1',
        verificationUrl: 'https://x',
        verificationQRCode: 'qr',
        signature: 'sig',
        taxItems: [],
        sdcDateTime: new Date().toISOString(),
        totalAmount: 10000,
      }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    service = new FiscalizationService(db, logger, { baseBackoffMs: 0 });
    service.upsertProfile({
      id: 'p-live',
      tenant_id: TENANT,
      location_id: LOCATION,
      provider: 'http',
      base_url: 'http://127.0.0.1:9000',
      api_key_ref: KEY_ENV,
      pfr_type: 'LPFR',
      business_name: null,
      tin: null,
      active: 1,
      fiscal_compliance_mode: 'optional',
    });
    state = new FiscalLocationState(db);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env[KEY_ENV];
    db.close();
  });

  it('a demo location gets a MOCK- document and the real provider is never called, even though the profile is live', async () => {
    state.record([{ locationId: LOCATION, isDemo: true }]);
    const doc = await service.issue(input('o-demo'));
    expect(doc.status).toBe('succeeded');
    expect(doc.invoice_number).toMatch(/^MOCK-/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a confirmed live location still reaches the real provider', async () => {
    state.record([{ locationId: LOCATION, isDemo: false }]);
    const doc = await service.issue(input('o-live'));
    expect(doc.invoice_number).toBe('REAL-1');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('an unconfirmed location is held, not faked and not sent', async () => {
    const doc = await service.issue(input('o-unknown'));
    expect(doc.status).toBe('failed_retryable');
    expect(doc.invoice_number).toBeNull();
    expect(doc.last_error).toMatch(/nije potvrđen/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a live status past its TTL is held too', async () => {
    state.record([{ locationId: LOCATION, isDemo: false }]);
    db.prepare(`UPDATE fiscal_location_state SET confirmed_at = ? WHERE location_id = ?`).run(
      new Date(Date.now() - LIVE_STATUS_TTL_MS - 60_000).toISOString(),
      LOCATION
    );
    const doc = await service.issue(input('o-expired'));
    expect(doc.status).toBe('failed_retryable');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a held document goes out for real once the cloud confirms the location live', async () => {
    const held = await service.issue(input('o-held'));
    expect(held.status).toBe('failed_retryable');
    state.record([{ locationId: LOCATION, isDemo: false }]);
    db.prepare(`UPDATE fiscal_documents SET next_attempt_at = NULL WHERE id = ?`).run(held.id);
    await service.tick();
    const after = service.getById(held.id)!;
    expect(after.invoice_number).toBe('REAL-1');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('a location turning demo stops real calls at once, with no restart', async () => {
    state.record([{ locationId: LOCATION, isDemo: false }]);
    await service.issue(input('o-1'));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    state.record([{ locationId: LOCATION, isDemo: true }]);
    const doc = await service.issue(input('o-2'));
    expect(doc.invoice_number).toMatch(/^MOCK-/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('one location being demo does not move another location', async () => {
    service.upsertProfile({
      id: 'p-other',
      tenant_id: TENANT,
      location_id: 'loc-real',
      provider: 'http',
      base_url: 'http://127.0.0.1:9000',
      api_key_ref: KEY_ENV,
      pfr_type: 'LPFR',
      business_name: null,
      tin: null,
      active: 1,
      fiscal_compliance_mode: 'optional',
    });
    state.record([
      { locationId: LOCATION, isDemo: true },
      { locationId: 'loc-real', isDemo: false },
    ]);
    const demo = await service.issue(input('o-demo'));
    const real = await service.issue({ ...input('o-real'), locationId: 'loc-real' });
    expect(demo.invoice_number).toMatch(/^MOCK-/);
    expect(real.invoice_number).toBe('REAL-1');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('HeartbeatWorker and fiscalLocations', () => {
  const makeWorker = (body: unknown, apply: (raw: unknown) => void) =>
    new HeartbeatWorker(
      makeLogger(),
      {
        endpointUrl: 'http://cloud.invalid/devices/d1/heartbeat',
        credential: 'c',
        applyFiscalLocations: apply,
      },
      (async () =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })) as unknown as typeof fetch
    );

  it('hands the field to the callback when the cloud sends it', async () => {
    const apply = vi.fn();
    const fiscalLocations = [{ locationId: 'a', isDemo: true }];
    await makeWorker({ nextHeartbeatSec: 30, fiscalLocations }, apply).tickOnce();
    expect(apply).toHaveBeenCalledWith(fiscalLocations);
  });

  it('an older cloud without the field changes nothing and breaks nothing', async () => {
    const apply = vi.fn();
    await makeWorker({ nextHeartbeatSec: 30 }, apply).tickOnce();
    expect(apply).not.toHaveBeenCalled();
  });

  it('a callback that throws does not stop the beat', async () => {
    const logger = makeLogger();
    const worker = new HeartbeatWorker(
      logger,
      {
        endpointUrl: 'http://cloud.invalid/devices/d1/heartbeat',
        credential: 'c',
        applyFiscalLocations: () => {
          throw new Error('disk full');
        },
      },
      (async () => new Response(JSON.stringify({ fiscalLocations: [] }), { status: 200 })) as never
    );
    await expect(worker.tickOnce()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalled();
  });
});

describe('POST /fiscal/profiles on a demo location', () => {
  it('refuses a real provider with 409 DEMO_NO_REAL_FISCAL, and accepts mock', async () => {
    const db = makeDb();
    const logger = makeLogger();
    const keys = makeKeyPair();
    const credential = generateDeviceCredential();
    db.prepare(
      `INSERT INTO device (id, site_id, name, credential_hash, tenant_id, location_id, status)
       VALUES ('dev-1', 'site-1', 'dev-1', ?, ?, ?, 'active')`
    ).run(sha256Hex(credential), TENANT, LOCATION);
    const service = new FiscalizationService(db, logger);
    const app = Fastify();
    registerDeviceAuth(app, new DeviceAuthService(db, logger), logger);
    registerFiscalRoutes(
      app,
      service,
      logger,
      new EmployeeAssertionVerifier({
        publicKey: keys.publicKey,
        now: () => new Date(),
        logger,
        observeIssuedAt: () => {},
      })
    );
    new FiscalLocationState(db).record([{ locationId: LOCATION, isDemo: true }]);
    const headers = {
      'x-device-id': 'dev-1',
      'x-device-credential': credential,
      'x-employee-assertion': makeAssertion(keys, {
        tenant_id: TENANT,
        employee_id: 'mgr-1',
        permissions: ['settings.manage'],
      }),
    };
    const post = (payload: Record<string, unknown>) =>
      app.inject({ method: 'POST', url: '/fiscal/profiles', headers, payload });

    const refused = await post({
      id: 'p1',
      provider: 'http',
      baseUrl: 'http://127.0.0.1:9000',
      apiKeyRef: KEY_ENV,
    });
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe('DEMO_NO_REAL_FISCAL');
    expect(service.listProfiles(TENANT, LOCATION)).toHaveLength(0);

    expect((await post({ id: 'p2', provider: 'mock' })).statusCode).toBe(201);
    await app.close();
    db.close();
  });
});
