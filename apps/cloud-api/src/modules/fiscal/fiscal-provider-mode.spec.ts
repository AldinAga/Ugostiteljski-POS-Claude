import { ServiceUnavailableException } from '@nestjs/common';
import { FiscalSettingsService } from './fiscal-settings.service';
import * as schema from '../../database/schema';

/**
 * A demo tenant must never reach a live PFR/SEF. The harness evaluates the tenant predicate the
 * way Postgres would: it reads the operator and the bound parameter out of the where() clause,
 * and with no clause it returns the first row. So dropping the filter, reading the first row or
 * flipping eq to ne each hand a gateway the wrong tenant and fail a test below.
 */
const DEMO = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const REAL = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const LOC = '22222222-2222-4222-8222-222222222222';

type Row = { id: string; isDemo: boolean | null | undefined };

function chunks(node: any, out: { text: string[]; params: string[] }) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    node.forEach((n) => (typeof n === 'string' ? out.text.push(n) : chunks(n, out)));
    return out;
  }
  if (typeof node.value === 'string') out.params.push(node.value);
  else if (Array.isArray(node.value))
    out.text.push(...node.value.filter((v: any) => typeof v === 'string'));
  if (node.queryChunks) chunks(node.queryChunks, out);
  return out;
}

function fakeDb(store: Row[], opts: { fail?: boolean; closedAt?: Date } = {}) {
  const calls = { selects: 0 };
  const db = {
    select: () => {
      calls.selects++;
      return {
        from: (table: unknown) => ({
          where: (cond?: unknown) => ({
            limit: async () => {
              if (opts.fail) throw new Error('db down');
              if (table === schema.fiscalLocationSettings) {
                return opts.closedAt ? [{ fiscalTrainingClosedAt: opts.closedAt }] : [];
              }
              expect(table).toBe(schema.tenants);
              if (!cond) return store.slice(0, 1);
              const { text, params } = chunks(cond, { text: [], params: [] });
              const negated = text.some((t) => t.includes('<>') || t.includes('!='));
              const id = params.find((p) => store.some((r) => r.id === p));
              if (!id) return [];
              return store.filter((r) => (negated ? r.id !== id : r.id === id)).slice(0, 1);
            },
          }),
        }),
      };
    },
  };
  return { db, calls };
}

const both: Row[] = [
  { id: DEMO, isDemo: true },
  { id: REAL, isDemo: false },
];
const svc = (db: any) => new FiscalSettingsService(db, {} as any);

describe('FiscalSettingsService.providerModeForGateway', () => {
  it('demo gateway gets mock / isDemo true even when a real tenant is also stored', async () => {
    await expect(
      svc(fakeDb(both).db).providerModeForGateway({ tenantId: DEMO, locationId: LOC })
    ).resolves.toEqual({
      locationId: LOC,
      isDemo: true,
      fiscalProvider: 'mock',
      trainingClosedAt: null,
    });
  });

  it('ordinary gateway gets live / isDemo false even when a demo tenant is also stored', async () => {
    await expect(
      svc(fakeDb(both).db).providerModeForGateway({ tenantId: REAL, locationId: LOC })
    ).resolves.toEqual({
      locationId: LOC,
      isDemo: false,
      fiscalProvider: 'live',
      trainingClosedAt: null,
    });
  });

  it('hands back the permanent first-real-receipt time of the location', async () => {
    const closedAt = new Date('2026-12-20T10:00:00Z');
    await expect(
      svc(fakeDb(both, { closedAt }).db).providerModeForGateway({ tenantId: REAL, locationId: LOC })
    ).resolves.toMatchObject({ fiscalProvider: 'live', trainingClosedAt: closedAt });
  });

  it.each([null, undefined])('is_demo %s is mock, never live', async (isDemo) => {
    await expect(
      svc(fakeDb([{ id: REAL, isDemo }]).db).providerModeForGateway({
        tenantId: REAL,
        locationId: LOC,
      })
    ).resolves.toMatchObject({ isDemo: true, fiscalProvider: 'mock', trainingClosedAt: null });
  });

  it('missing tenant row is mock', async () => {
    await expect(
      svc(fakeDb([{ id: DEMO, isDemo: true }]).db).providerModeForGateway({
        tenantId: REAL,
        locationId: LOC,
      })
    ).resolves.toMatchObject({ isDemo: true, fiscalProvider: 'mock', trainingClosedAt: null });
  });

  it('gateway without a location is mock and reads no database', async () => {
    const { db, calls } = fakeDb(both);
    await expect(
      svc(db).providerModeForGateway({ tenantId: REAL, locationId: null })
    ).resolves.toEqual({
      locationId: null,
      isDemo: true,
      fiscalProvider: 'mock',
      trainingClosedAt: null,
    });
    expect(calls.selects).toBe(0);
  });

  it('a transient database error is a logged 503, not a silent mock', async () => {
    const service = svc(fakeDb(both, { fail: true }).db);
    const log = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    await expect(
      service.providerModeForGateway({ id: 'gw-1', tenantId: REAL, locationId: LOC })
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('gw-1'));
  });
});
