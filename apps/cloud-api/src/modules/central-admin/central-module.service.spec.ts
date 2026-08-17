import { CentralModuleService } from './central-module.service';
import { NotFoundException } from '@nestjs/common';
import { ALL_MODULES } from '@pos/module-registry';

describe('CentralModuleService', () => {
  let entitlementService: any;
  let service: CentralModuleService;

  beforeEach(() => {
    entitlementService = { getActiveSnapshotForTenant: jest.fn() };
    service = new CentralModuleService(entitlementService);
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
      await expect(service.getTenantModuleOverrides('tenant-1')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('maps the snapshot module_entitlements against the full catalog; tenantOverride/reason are always null (no override table)', async () => {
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
  });
});
