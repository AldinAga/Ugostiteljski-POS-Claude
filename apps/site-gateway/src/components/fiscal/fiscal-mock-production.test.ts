import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../../database/migrate.js';
import { FiscalLocationState } from './fiscal-location-state.js';
import { FiscalizationService, type IssueInput } from './fiscalization.service.js';

/**
 * On a production gateway a 'mock' profile must not issue MOCK- documents for a location the cloud
 * confirmed live. Staging (production off) keeps using mock on a live location on purpose, so both
 * sides are pinned: the guard fires in production and stays silent everywhere else.
 */

const TENANT = 't-prod';
const LOCATION = 'loc-prod';

function makeLogger() {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as any;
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

describe("a 'mock' fiscal profile on a production gateway", () => {
  let db: Database.Database;
  let state: FiscalLocationState;

  function makeService(production?: boolean): FiscalizationService {
    // production left out on purpose when undefined: the default must be off.
    const service = new FiscalizationService(db, makeLogger(), {
      baseBackoffMs: 0,
      ...(production === undefined ? {} : { production }),
    });
    service.upsertProfile({
      id: 'p-mock',
      tenant_id: TENANT,
      location_id: LOCATION,
      provider: 'mock',
      base_url: null,
      api_key_ref: null,
      pfr_type: 'LPFR',
      business_name: null,
      tin: null,
      active: 1,
      fiscal_compliance_mode: 'optional',
    });
    return service;
  }

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
    state = new FiscalLocationState(db);
  });

  afterEach(() => db.close());

  it('refuses a live location with an honest terminal failure, never a MOCK- receipt', async () => {
    state.record(false);
    const doc = await makeService(true).issue(input('o-live'));
    expect(doc.status).toBe('failed_terminal');
    expect(doc.invoice_number).toBeNull();
    expect(doc.last_error).toMatch(/probni režim/);
  });

  it('still issues MOCK- on staging, where production is off, even for a live location', async () => {
    state.record(false);
    const doc = await makeService(false).issue(input('o-staging'));
    expect(doc.status).toBe('succeeded');
    expect(doc.invoice_number).toMatch(/^MOCK-/);
  });

  it('is off by default, so a service built without the option never refuses', async () => {
    state.record(false);
    const doc = await makeService().issue(input('o-default'));
    expect(doc.status).toBe('succeeded');
    expect(doc.invoice_number).toMatch(/^MOCK-/);
  });

  it('still issues MOCK- for a demo location in production', async () => {
    state.record(true);
    const doc = await makeService(true).issue(input('o-demo'));
    expect(doc.status).toBe('succeeded');
    expect(doc.invoice_number).toMatch(/^MOCK-/);
  });

  it('holds, without spending attempts, while the mode is unknown', async () => {
    const doc = await makeService(true).issue(input('o-unknown'));
    expect(doc.status).toBe('failed_retryable');
    expect(doc.attempt_count).toBe(0);
    expect(doc.invoice_number).toBeNull();
  });
});
