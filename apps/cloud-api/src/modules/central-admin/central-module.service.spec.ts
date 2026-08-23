import { CentralModuleService } from './central-module.service';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { ALL_MODULES } from '@pos/module-registry';

describe('CentralModuleService', () => {
  let entitlementService: any;
  let db: any;
  let tenantModuleSettingsRows: any[];
  let service: CentralModuleService;

  beforeEach(() => {
    entitlementService = { getActiveSnapshotForTenant: jest.fn() };
    tenantModuleSettingsRows = [];
    db = {
      select: () => ({
        from: () => ({
          where: async () => tenantModuleSettingsRows,
        }),
      }),
      insert: () => ({
        values: (values: any) => ({
          onConflictDoUpdate: () => ({
            returning: async () => {
              const existingIdx = tenantModuleSettingsRows.findIndex(
                (r) =>
                  r.tenantId === values.tenantId &&
                  r.moduleKey === values.moduleKey &&
                  r.setByActorType === values.setByActorType
              );
              if (existingIdx >= 0) {
                tenantModuleSettingsRows[existingIdx] = {
                  ...tenantModuleSettingsRows[existingIdx],
                  ...values,
                };
                return [tenantModuleSettingsRows[existingIdx]];
              }
              tenantModuleSettingsRows.push(values);
              return [values];
            },
          }),
        }),
      }),
    };
    service = new CentralModuleService(entitlementService, db);
  });

  describe('listCatalog', () => {
    it('returns one ModuleCatalogItem per real module-registry key, with real fields mapped through', () => {
      const result = service.listCatalog();

      expect(result).toHaveLength(Object.keys(ALL_MODULES).length);

      const orders = result.find((m) => m.key === 'orders')!;
      expect(orders).toMatchObject({
        key: 'orders',
        name: ALL_MODULES.orders.name,
        locationOverrideAllowed: ALL_MODULES.orders.location_override_allowed,
        commercialToggleAllowed: ALL_MODULES.orders.tenant_toggle_allowed,
        isCore: !ALL_MODULES.orders.tenant_toggle_allowed,
      });
      expect(orders.dependencies).toEqual([...ALL_MODULES.orders.dependencies]);
    });

    it('classifies fiscalization as compliance and tenancy as core (documented static category map)', () => {
      const result = service.listCatalog();
      expect(result.find((m) => m.key === 'fiscalization')?.category).toBe('compliance');
      expect(result.find((m) => m.key === 'tenancy')?.category).toBe('core');
    });
  });

  describe('getTenantModuleOverrides', () => {
    it('throws NotFoundException when the tenant has no active entitlement snapshot', async () => {
      entitlementService.getActiveSnapshotForTenant.mockResolvedValueOnce(null);
      await expect(service.getTenantModuleOverrides('tenant-1')).rejects.toBeInstanceOf(
        NotFoundException
      );
    });

    it('maps the snapshot module_entitlements against the full catalog; tenantOverride/reason are null when no central override row exists', async () => {
      const issuedAt = new Date('2026-08-01T00:00:00Z');
      entitlementService.getActiveSnapshotForTenant.mockResolvedValueOnce({
        issuedAt,
        payload: {
          module_entitlements: [
            { moduleId: 'catalog', entitled: true },
            { moduleId: 'orders', entitled: true },
            { moduleId: 'identity', entitled: true },
            { moduleId: 'tenancy', entitled: true },
          ],
        },
      });

      const result = await service.getTenantModuleOverrides('tenant-1');

      expect(result).toHaveLength(Object.keys(ALL_MODULES).length);

      const orders = result.find((m) => m.moduleKey === 'orders')!;
      expect(orders).toMatchObject({
        planValue: true,
        effective: true,
        tenantOverride: null,
        reason: null,
        lastChangedBy: null,
        lastChangedAt: issuedAt,
        dependencyState: 'OK', // orders depends on catalog+identity, both entitled above
      });

      const inventory = result.find((m) => m.moduleKey === 'inventory')!;
      expect(inventory.planValue).toBe(false);
    });

    it('reports dependencyState BLOCKED when a module is entitled but its dependency is not', async () => {
      entitlementService.getActiveSnapshotForTenant.mockResolvedValueOnce({
        issuedAt: new Date('2026-08-01T00:00:00Z'),
        payload: {
          // orders entitled, but its dependency `catalog` is NOT entitled here.
          module_entitlements: [{ moduleId: 'orders', entitled: true }],
        },
      });

      const result = await service.getTenantModuleOverrides('tenant-1');
      const orders = result.find((m) => m.moduleKey === 'orders')!;
      expect(orders.dependencyState).toBe('BLOCKED');
    });

    it('reflects a real central-admin override row: forces effective off even though the plan entitles it', async () => {
      const issuedAt = new Date('2026-08-01T00:00:00Z');
      entitlementService.getActiveSnapshotForTenant.mockResolvedValueOnce({
        issuedAt,
        payload: { module_entitlements: [{ moduleId: 'inventory', entitled: true }] },
      });
      tenantModuleSettingsRows.push({
        moduleKey: 'inventory',
        enabled: false,
        setByActorType: 'central_admin',
        setBy: 'central-admin-1',
        setAt: new Date('2026-08-10T00:00:00Z'),
        reason: 'Pilot restaurant not ready for inventory yet',
      });

      const result = await service.getTenantModuleOverrides('tenant-1');
      const inventory = result.find((m) => m.moduleKey === 'inventory')!;
      expect(inventory).toMatchObject({
        planValue: true,
        tenantOverride: false,
        effective: false,
        lastChangedBy: 'central-admin-1',
        reason: 'Pilot restaurant not ready for inventory yet',
      });
      expect(inventory.lastChangedAt).toEqual(new Date('2026-08-10T00:00:00Z'));
    });

    it('reports dependencyState FORCED_OFF when a dependency is centrally overridden off', async () => {
      entitlementService.getActiveSnapshotForTenant.mockResolvedValueOnce({
        issuedAt: new Date('2026-08-01T00:00:00Z'),
        payload: {
          module_entitlements: [
            { moduleId: 'orders', entitled: true },
            { moduleId: 'catalog', entitled: true },
            { moduleId: 'identity', entitled: true },
            { moduleId: 'tenancy', entitled: true },
          ],
        },
      });
      tenantModuleSettingsRows.push({
        moduleKey: 'catalog',
        enabled: false,
        setByActorType: 'central_admin',
        setBy: 'central-admin-1',
        setAt: new Date('2026-08-10T00:00:00Z'),
        reason: null,
      });

      const result = await service.getTenantModuleOverrides('tenant-1');
      const orders = result.find((m) => m.moduleKey === 'orders')!;
      expect(orders.dependencyState).toBe('FORCED_OFF');
    });

    it('a central-admin row with enabled:true is not a grant beyond the plan (tenantOverride reflects it, effective stays plan-bound)', async () => {
      entitlementService.getActiveSnapshotForTenant.mockResolvedValueOnce({
        issuedAt: new Date('2026-08-01T00:00:00Z'),
        payload: { module_entitlements: [{ moduleId: 'inventory', entitled: false }] },
      });
      tenantModuleSettingsRows.push({
        moduleKey: 'inventory',
        enabled: true,
        setByActorType: 'central_admin',
        setBy: 'central-admin-1',
        setAt: new Date('2026-08-10T00:00:00Z'),
        reason: null,
      });

      const result = await service.getTenantModuleOverrides('tenant-1');
      const inventory = result.find((m) => m.moduleKey === 'inventory')!;
      expect(inventory.tenantOverride).toBe(true);
      expect(inventory.effective).toBe(false); // plan never entitled it; central can't grant beyond plan
    });
  });

  describe('setCentralOverride', () => {
    it('upserts a central_admin row and getTenantModuleOverrides reflects it afterwards', async () => {
      entitlementService.getActiveSnapshotForTenant.mockResolvedValue({
        issuedAt: new Date('2026-08-01T00:00:00Z'),
        payload: { module_entitlements: [{ moduleId: 'inventory', entitled: true }] },
      });

      await service.setCentralOverride('tenant-1', 'inventory' as any, {
        enabled: false,
        setBy: 'central-admin-9',
        reason: 'Temporary rollout hold',
      });

      const result = await service.getTenantModuleOverrides('tenant-1');
      const inventory = result.find((m) => m.moduleKey === 'inventory')!;
      expect(inventory.tenantOverride).toBe(false);
      expect(inventory.effective).toBe(false);
      expect(inventory.lastChangedBy).toBe('central-admin-9');
      expect(inventory.reason).toBe('Temporary rollout hold');
    });

    /**
     * `moduleKey` reaches this method as a raw URL path segment. An unvalidated one used to be
     * written straight into tenant_module_settings, where it was permanently invisible —
     * getTenantModuleOverrides only iterates real ALL_MODULES keys, so the junk row could never
     * be read back, listed, or cleared through the API. Mirrors the registry check
     * CentralPlanService.validateFeatures already applies to plan features.
     */
    it.each(['not-a-real-module', 'ORDERS', 'orders ', '__proto__', 'toString', 'constructor', ''])(
      'rejects the unknown module key %p with a BadRequestException and writes no row',
      async (moduleKey) => {
        await expect(
          service.setCentralOverride('tenant-1', moduleKey, {
            enabled: false,
            setBy: 'central-admin-9',
          })
        ).rejects.toBeInstanceOf(BadRequestException);

        expect(tenantModuleSettingsRows).toHaveLength(0);
      }
    );

    it('accepts every real key in the module registry', async () => {
      for (const key of Object.keys(ALL_MODULES)) {
        await expect(
          service.setCentralOverride('tenant-1', key, { enabled: true, setBy: 'central-admin-9' })
        ).resolves.toBeDefined();
      }
      expect(tenantModuleSettingsRows).toHaveLength(Object.keys(ALL_MODULES).length);
    });
  });
});
