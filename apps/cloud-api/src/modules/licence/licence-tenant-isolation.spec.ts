import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PgDialect } from 'drizzle-orm/pg-core';
import * as schema from '../../database/schema';
import { ModuleGuard } from '../../common/guards/module.guard';
import { MODULE_KEY } from '../../common/guards/module.decorator';
import { TenantModuleService } from '../tenant/tenant-module.service';
import { TenantModuleController } from '../tenant/tenant-module.controller';
import { LicenceStateService } from './licence-state.service';

const A = 'tenant-a';
const B = 'tenant-b';

const camel = (s: string) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());

/**
 * Fake DB that really evaluates the `col = $n` predicates of a where clause by rendering it to
 * SQL. A fake that ignores the predicate would pass with the tenant filter deleted.
 */
function makeDb(rows: Map<unknown, any[]>) {
  const dialect = new PgDialect();
  const run = (table: unknown, cond: any) => {
    const { sql, params } = dialect.sqlToQuery(cond);
    const eqs = [...sql.matchAll(/"(\w+)" = \$(\d+)/g)].map(
      (m) => [camel(m[1]), params[Number(m[2]) - 1]] as const
    );
    return (rows.get(table) ?? []).filter((r) => eqs.every(([k, v]) => r[k] === v));
  };
  return {
    select: () => ({
      from: (table: unknown) => ({
        where: (cond: any) => {
          const p: any = Promise.resolve(run(table, cond));
          p.limit = async () => run(table, cond);
          return p;
        },
      }),
    }),
  };
}

const fixture = () =>
  new Map<unknown, any[]>([
    [
      schema.tenantLicenceState,
      [
        {
          tenantId: A,
          status: 'active',
          modules: ['tenancy'],
          limits: {},
          currentPeriodEnd: null,
          graceUntil: new Date('2999-01-01'),
        },
        {
          tenantId: B,
          status: 'active',
          modules: ['tenancy', 'catalog'],
          limits: { users: 9 },
          currentPeriodEnd: null,
          graceUntil: new Date('2999-01-01'),
        },
      ],
    ],
    [
      schema.tenantModuleSettings,
      [
        {
          tenantId: B,
          moduleKey: 'tenancy',
          setByActorType: 'tenant_admin',
          enabled: false,
          reason: 'b-secret',
        },
      ],
    ],
    [
      schema.locationModuleSettings,
      [{ tenantId: B, locationId: 'loc-b1', moduleKey: 'tenancy', enabled: false }],
    ],
    [
      schema.locations,
      [
        { id: 'loc-a1', tenantId: A, isActive: true },
        { id: 'loc-a2', tenantId: A, isActive: true },
        { id: 'loc-b1', tenantId: B, isActive: true },
      ],
    ],
  ]);

function guardFor(db: any, request: any) {
  const reflector = new Reflector();
  jest
    .spyOn(reflector, 'getAllAndOverride')
    .mockImplementation((key: unknown) => (key === MODULE_KEY ? 'tenancy' : undefined));
  const context = {
    getHandler: () => ({}),
    getClass: () => ({}),
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
  return new ModuleGuard(reflector, db).canActivate(context);
}

describe('licence reads are tenant-scoped', () => {
  const licenceA = { state: 'VALID', modules: new Set(['tenancy']), limits: {} };

  describe('LicenceStateService', () => {
    it('returns only the asked tenant licence', async () => {
      const svc = new LicenceStateService(makeDb(fixture()));
      const a = await svc.getForTenant(A);
      expect([...a.modules]).toEqual(['tenancy']);
      expect(a.limits).toEqual({});
      expect((await svc.getForTenant(B)).limits).toEqual({ users: 9 });
      expect((await svc.getForTenant('tenant-c')).state).toBe('NONE');
    });
  });

  describe('ModuleGuard location tier', () => {
    it("does not let tenant A be blocked by tenant B's location row via x-location-id", async () => {
      const req = { tenantId: A, licence: licenceA, headers: { 'x-location-id': 'loc-b1' } };
      await expect(guardFor(makeDb(fixture()), req)).resolves.toBe(true);
    });

    it('still blocks tenant B at its own disabled location', async () => {
      const req = { tenantId: B, licence: licenceA, headers: { 'x-location-id': 'loc-b1' } };
      // B has a tenant-wide disable too; drop it so only the location tier can block.
      const rows = fixture();
      rows.set(schema.tenantModuleSettings, []);
      await expect(guardFor(makeDb(rows), req)).rejects.toThrow(ForbiddenException);
    });

    it("ignores tenant B's tenant-wide disable for tenant A, and a second A location is unaffected", async () => {
      const req = { tenantId: A, licence: licenceA, headers: { 'x-location-id': 'loc-a2' } };
      await expect(guardFor(makeDb(fixture()), req)).resolves.toBe(true);
    });
  });

  describe('TenantModuleService', () => {
    const svc = () => new TenantModuleService(makeDb(fixture()));

    it("listModules shows tenant A none of tenant B's local disable and only A's locations", async () => {
      const out = await svc().listModules(A, licenceA);
      const tenancy = out.find((m) => m.key === 'tenancy')!;
      expect(tenancy.effectiveState).toBe('enabled');
      expect(tenancy.localEnabled).toBeNull();
      expect(tenancy.localReason).toBeNull();
      expect(tenancy.activeLocationIds.sort()).toEqual(['loc-a1', 'loc-a2']);
    });

    it('listModules still shows tenant B its own disable', async () => {
      const out = await svc().listModules(B, licenceA);
      const tenancy = out.find((m) => m.key === 'tenancy')!;
      expect(tenancy.effectiveState).toBe('disabled');
      expect(tenancy.localReason).toBe('b-secret');
    });

    it('setLocalDisable writes the row under the tenant it was given', async () => {
      const values = jest.fn();
      const db: any = {
        insert: () => ({
          values: (v: any) => {
            values(v);
            return { onConflictDoUpdate: () => ({ returning: async () => [v] }) };
          },
        }),
      };
      await new TenantModuleService(db).setLocalDisable(A, 'tenancy', {
        enabled: false,
        setBy: 'e1',
      });
      expect(values.mock.calls[0][0]).toMatchObject({
        tenantId: A,
        setByActorType: 'tenant_admin',
      });
    });
  });

  describe('TenantModuleController', () => {
    it('PATCH takes the tenant from the request principal, never from the body', async () => {
      const setLocalDisable = jest.fn().mockResolvedValue({});
      const ctrl = new TenantModuleController({ setLocalDisable } as any);
      const body: any = { enabled: false, tenantId: B };
      await ctrl.setLocalDisable('tenancy', body, { tenantId: A, employeeId: 'e1' });
      expect(setLocalDisable.mock.calls[0][0]).toBe(A);
    });

    it('PATCH refuses a request without a tenant and an unknown module', async () => {
      const setLocalDisable = jest.fn();
      const ctrl = new TenantModuleController({ setLocalDisable } as any);
      await expect(ctrl.setLocalDisable('tenancy', { enabled: true }, {})).rejects.toThrow();
      await expect(
        ctrl.setLocalDisable('nope', { enabled: true }, { tenantId: A })
      ).rejects.toThrow();
      expect(setLocalDisable).not.toHaveBeenCalled();
    });
  });
});
