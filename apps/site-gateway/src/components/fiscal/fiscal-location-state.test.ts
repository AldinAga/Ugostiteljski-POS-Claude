import Database from 'better-sqlite3';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { HttpProviderModeClient, ProviderModePuller } from './fiscal-provider-mode.js';
import {
  FiscalLocationState,
  LIVE_STATUS_TTL_MS,
  parseProviderMode,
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
 * A demo gateway must never reach a real fiscal provider. The service tests below go through the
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

describe('parseProviderMode', () => {
  it('is live only for isDemo:false together with fiscalProvider:live', () => {
    expect(parseProviderMode({ isDemo: false, fiscalProvider: 'live' })).toBe(false);
  });

  it.each([
    ['demo and mock', { isDemo: true, fiscalProvider: 'mock' }],
    ['demo flag with live provider', { isDemo: true, fiscalProvider: 'live' }],
    ['live flag with mock provider', { isDemo: false, fiscalProvider: 'mock' }],
    ['live flag, provider missing', { isDemo: false }],
    ['live flag, unknown provider', { isDemo: false, fiscalProvider: 'sef' }],
  ])('reads %s as demo', (_n, body) => {
    expect(parseProviderMode(body)).toBe(true);
  });

  it.each([
    ['null', null],
    ['a string', 'live'],
    ['a string flag', { isDemo: 'false', fiscalProvider: 'live' }],
    ['a missing flag', { fiscalProvider: 'live' }],
  ])('throws on %s: that is no decision', (_n, body) => {
    expect(() => parseProviderMode(body)).toThrow();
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

  it('a gateway nobody has described is unconfirmed, not live', () => {
    expect(state.verdict()).toEqual({ real: false, reason: 'unconfirmed' });
  });

  it('a demo answer is demo, whatever its age', () => {
    state.record(true);
    clock += 10 * LIVE_STATUS_TTL_MS;
    expect(state.verdict()).toEqual({ real: false, reason: 'demo' });
  });

  it('a live answer holds up to the TTL and then expires', () => {
    state.record(false);
    expect(state.verdict()).toEqual({ real: true });
    clock += LIVE_STATUS_TTL_MS;
    expect(state.verdict()).toEqual({ real: true });
    clock += 1;
    expect(state.verdict()).toEqual({ real: false, reason: 'expired' });
  });

  it('a fresh live answer restarts the TTL', () => {
    state.record(false);
    clock += LIVE_STATUS_TTL_MS;
    state.record(false);
    clock += LIVE_STATUS_TTL_MS;
    expect(state.verdict()).toEqual({ real: true });
  });

  it('a later demo answer overrides an earlier live one', () => {
    state.record(false);
    state.record(true);
    expect(state.verdict()).toEqual({ real: false, reason: 'demo' });
  });

  it('an answer stamped in the future (clock was behind when stored) is expired, never live', () => {
    state.record(false);
    clock -= 60_000;
    expect(state.verdict()).toEqual({ real: false, reason: 'expired' });
  });

  it('an unreadable timestamp is expired, never live', () => {
    db.prepare(
      `INSERT INTO fiscal_provider_mode (id, is_demo, confirmed_at) VALUES (1, 0, 'garbage')`
    ).run();
    expect(state.verdict()).toEqual({ real: false, reason: 'expired' });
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

  it('a demo gateway gets a MOCK- document and the real provider is never called, even though the profile is live', async () => {
    state.record(true);
    const doc = await service.issue(input('o-demo'));
    expect(doc.status).toBe('succeeded');
    expect(doc.invoice_number).toMatch(/^MOCK-/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a confirmed live gateway still reaches the real provider', async () => {
    state.record(false);
    const doc = await service.issue(input('o-live'));
    expect(doc.invoice_number).toBe('REAL-1');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('an unconfirmed gateway is held, not faked and not sent', async () => {
    const doc = await service.issue(input('o-unknown'));
    expect(doc.status).toBe('failed_retryable');
    expect(doc.invoice_number).toBeNull();
    expect(doc.last_error).toMatch(/Fiskalni režim nepoznat/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('a live status past its TTL is held too', async () => {
    state.record(false);
    db.prepare(`UPDATE fiscal_provider_mode SET confirmed_at = ? WHERE id = 1`).run(
      new Date(Date.now() - LIVE_STATUS_TTL_MS - 60_000).toISOString()
    );
    const doc = await service.issue(input('o-expired'));
    expect(doc.status).toBe('failed_retryable');
    expect(doc.invoice_number).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('waiting for the cloud spends no attempts, so the receipt is still issued after many cycles', async () => {
    const held = await service.issue(input('o-long-wait'));
    // 12 cycles is well past the retry limit (5); each one must leave the document waiting.
    for (let i = 0; i < 12; i++) {
      db.prepare(`UPDATE fiscal_documents SET next_attempt_at = NULL WHERE id = ?`).run(held.id);
      await service.tick();
    }
    const waiting = service.getById(held.id)!;
    expect(waiting.status).toBe('failed_retryable');
    expect(waiting.attempt_count).toBe(0);
    const logged = db
      .prepare(`SELECT COUNT(*) AS n FROM fiscal_attempts WHERE fiscal_document_id = ?`)
      .get(held.id) as { n: number };
    expect(logged.n).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();

    state.record(false);
    db.prepare(`UPDATE fiscal_documents SET next_attempt_at = NULL WHERE id = ?`).run(held.id);
    await service.tick();
    expect(service.getById(held.id)!.invoice_number).toBe('REAL-1');
  });

  it('parking a document never undoes one that already settled', async () => {
    state.record(false);
    const done = await service.issue(input('o-settled'));
    expect(done.status).toBe('succeeded');
    // A racing attempt may finish between the read and the hold; the hold must lose to it.
    (service as unknown as { holdUntilModeKnown(id: string, m: string): void }).holdUntilModeKnown(
      done.id,
      'late'
    );
    const after = service.getById(done.id)!;
    expect(after.status).toBe('succeeded');
    expect(after.invoice_number).toBe('REAL-1');
  });

  it('a held document goes out for real once the cloud confirms live', async () => {
    const held = await service.issue(input('o-held'));
    expect(held.status).toBe('failed_retryable');
    state.record(false);
    db.prepare(`UPDATE fiscal_documents SET next_attempt_at = NULL WHERE id = ?`).run(held.id);
    await service.tick();
    const after = service.getById(held.id)!;
    expect(after.invoice_number).toBe('REAL-1');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('turning demo stops real calls at once, with no restart', async () => {
    state.record(false);
    await service.issue(input('o-1'));
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    state.record(true);
    const doc = await service.issue(input('o-2'));
    expect(doc.invoice_number).toMatch(/^MOCK-/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('provider-mode client and puller', () => {
  const answer = (status: number, body: unknown) =>
    vi.fn(
      async () =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'content-type': 'application/json' },
        })
    );
  const clientWith = (fetchImpl: ReturnType<typeof answer>) =>
    new HttpProviderModeClient({
      baseUrl: 'http://cloud.invalid/api/v1/',
      deviceId: 'dev-1',
      deviceCredential: 'cred-1',
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

  it('calls the provider-mode route with the device credential only', async () => {
    const f = answer(200, { locationId: 'a', isDemo: false, fiscalProvider: 'live' });
    await clientWith(f).read();
    const [url, init] = f.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('http://cloud.invalid/api/v1/fiscal/storno-approval-threshold/provider-mode');
    expect(init.headers).toEqual({ 'x-device-id': 'dev-1', 'x-device-credential': 'cred-1' });
  });

  it('reads live and demo decisions; a missing location is a demo decision, not an error', async () => {
    expect(
      await clientWith(
        answer(200, { locationId: 'a', isDemo: false, fiscalProvider: 'live' })
      ).read()
    ).toBe(false);
    expect(
      await clientWith(
        answer(200, { locationId: 'a', isDemo: true, fiscalProvider: 'mock' })
      ).read()
    ).toBe(true);
    expect(
      await clientWith(
        answer(200, { locationId: null, isDemo: true, fiscalProvider: 'mock' })
      ).read()
    ).toBe(true);
  });

  it('takes no decision from the locationId in the answer', async () => {
    const live = { isDemo: false, fiscalProvider: 'live' };
    for (const locationId of ['a', 'other', null, '', 7]) {
      expect(await clientWith(answer(200, { ...live, locationId })).read()).toBe(false);
    }
  });

  // A VALID live body under a non-200 status: only the status check can refuse these.
  const validLive = { locationId: 'a', isDemo: false, fiscalProvider: 'live' };
  it.each([
    ['a 503 (database blip)', 503, validLive],
    ['a 500', 500, validLive],
    ['a 401', 401, validLive],
    ['a 429', 429, validLive],
    ['a 201', 201, validLive],
    ['a 204', 204, null],
    ['a body without the flag', 200, { locationId: 'a' }],
    ['a string flag', 200, { locationId: 'a', isDemo: 'false' }],
    ['a non-object body', 200, 'live'],
  ])('throws on %s: that is "I do not know"', async (_n, status, body) => {
    const f = vi.fn(
      async () => new Response(status === 204 ? null : JSON.stringify(body), { status })
    );
    await expect(clientWith(f as never).read()).rejects.toThrow();
  });

  it('throws when the network fails', async () => {
    const f = vi.fn(async () => {
      throw new Error('ECONNRESET');
    });
    await expect(clientWith(f as never).read()).rejects.toThrow('ECONNRESET');
  });

  describe('puller', () => {
    let db: Database.Database;
    let state: FiscalLocationState;
    beforeEach(() => {
      db = makeDb();
      state = new FiscalLocationState(db);
    });
    afterEach(() => db.close());

    const failing = {
      read: async (): Promise<boolean> => {
        throw new Error('cloud down');
      },
    };
    const pullerWith = (client: { read: () => Promise<boolean> }) =>
      new ProviderModePuller({ client, state, logger: makeLogger() });

    it('stores a live decision and a demo decision', async () => {
      await pullerWith({ read: async () => false }).tick();
      expect(state.verdict().real).toBe(true);
      await pullerWith({ read: async () => true }).tick();
      expect(state.isKnownDemo()).toBe(true);
    });

    it('a failed call keeps a confirmed live gateway live', async () => {
      state.record(false);
      await pullerWith(failing).tick();
      expect(state.verdict().real).toBe(true);
    });

    it('a failed call never promotes an unconfirmed gateway to live, and writes nothing', async () => {
      await pullerWith(failing).tick();
      expect(state.verdict()).toEqual({ real: false, reason: 'unconfirmed' });
      expect(db.prepare('SELECT COUNT(*) AS c FROM fiscal_provider_mode').get()).toEqual({ c: 0 });
    });

    it('a failed call leaves the confirmation time of a live gateway untouched', async () => {
      state.record(false);
      const before = db.prepare('SELECT confirmed_at FROM fiscal_provider_mode').get();
      await new Promise((r) => setTimeout(r, 5));
      await pullerWith(failing).tick();
      expect(db.prepare('SELECT confirmed_at FROM fiscal_provider_mode').get()).toEqual(before);
    });

    it('a failed call keeps a demo gateway demo', async () => {
      state.record(true);
      await pullerWith(failing).tick();
      expect(state.isKnownDemo()).toBe(true);
    });
  });
});

describe('POST /fiscal/profiles on a demo gateway', () => {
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
    new FiscalLocationState(db).record(true);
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
