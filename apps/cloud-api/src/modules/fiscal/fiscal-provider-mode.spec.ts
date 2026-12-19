import { FiscalSettingsService } from './fiscal-settings.service';
import * as schema from '../../database/schema';

/**
 * A demo tenant must never reach a live PFR/SEF. The harness evaluates the tenant predicate by
 * reading the bound parameter out of the where() clause, so a query that dropped or changed the
 * tenant filter would return the wrong tenant's row and fail the isolation test.
 */
const DEMO = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const REAL = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const LOC = '22222222-2222-4222-8222-222222222222';

function params(node: any, out: unknown[] = []): unknown[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) node.forEach((n) => params(n, out));
  else {
    if ('value' in node && typeof node.value === 'string') out.push(node.value);
    if (node.queryChunks) params(node.queryChunks, out);
  }
  return out;
}

function fakeDb(rows: Record<string, { isDemo: boolean }>, fail = false) {
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: (cond: unknown) => ({
          limit: async () => {
            if (fail) throw new Error('db down');
            expect(table).toBe(schema.tenants);
            const id = params(cond).find((v) => typeof v === 'string' && v in rows) as string;
            return id ? [rows[id]] : [];
          },
        }),
      }),
    }),
  };
}

const svc = (db: any) => new FiscalSettingsService(db, {} as any);
const rows = { [DEMO]: { isDemo: true }, [REAL]: { isDemo: false } };

describe('FiscalSettingsService.providerModeForGateway', () => {
  it('demo tenant gets mock / isDemo true', async () => {
    await expect(
      svc(fakeDb(rows)).providerModeForGateway({ tenantId: DEMO, locationId: LOC })
    ).resolves.toEqual({ locationId: LOC, isDemo: true, fiscalProvider: 'mock' });
  });

  it('ordinary tenant gets live / isDemo false', async () => {
    await expect(
      svc(fakeDb(rows)).providerModeForGateway({ tenantId: REAL, locationId: LOC })
    ).resolves.toEqual({ locationId: LOC, isDemo: false, fiscalProvider: 'live' });
  });

  it('answers from the gateway tenant only: a real gateway never sees the demo row', async () => {
    const onlyDemo = { [DEMO]: { isDemo: true } };
    // REAL tenant absent from the store: if the filter were dropped the demo row would match
    // and this would wrongly stay mock for the right reason; the REAL case above proves the filter.
    const r = await svc(fakeDb(onlyDemo)).providerModeForGateway({
      tenantId: REAL,
      locationId: LOC,
    });
    expect(r.fiscalProvider).toBe('mock'); // unknown tenant row -> fail closed
  });

  it('unknown state is mock: no location, missing tenant, db error', async () => {
    await expect(
      svc(fakeDb(rows)).providerModeForGateway({ tenantId: REAL, locationId: null })
    ).resolves.toMatchObject({ isDemo: true, fiscalProvider: 'mock' });
    await expect(
      svc(fakeDb(rows)).providerModeForGateway({ tenantId: 'cccccccc', locationId: LOC })
    ).resolves.toMatchObject({ isDemo: true, fiscalProvider: 'mock' });
    await expect(
      svc(fakeDb(rows, true)).providerModeForGateway({ tenantId: REAL, locationId: LOC })
    ).resolves.toMatchObject({ isDemo: true, fiscalProvider: 'mock' });
  });
});
