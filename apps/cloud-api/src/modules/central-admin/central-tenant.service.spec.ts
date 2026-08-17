import { CentralTenantService } from './central-tenant.service';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { chain } from './test-helpers';

describe('CentralTenantService', () => {
  let db: any;
  let service: CentralTenantService;

  const tenantRow = {
    id: 'tenant-1',
    name: 'Konoba Mare',
    slug: 'konoba-mare',
    status: 'active',
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
  };

  beforeEach(() => {
    db = { select: jest.fn(), update: jest.fn() };
    service = new CentralTenantService(db);
  });

  describe('getById', () => {
    it('throws NotFoundException for an unknown tenant', async () => {
      db.select.mockReturnValueOnce(chain([]));
      await expect(service.getById('missing')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('maps a full tenant view: legal entity, current subscription/plan, and location/device counts', async () => {
      db.select
        .mockReturnValueOnce(chain([tenantRow])) // findTenantOrThrow
        .mockReturnValueOnce(chain([{ name: 'Konoba Mare d.o.o.', taxId: 'TX123', registrationNumber: 'REG1', contactEmail: 'a@b.com', contactPhone: '123' }])) // legal entity
        .mockReturnValueOnce(chain([{ planId: 'plan-1', status: 'trialing', currentPeriodEnd: new Date('2026-03-01') }])) // subscription
        .mockReturnValueOnce(chain([{ name: 'Pro' }])) // plan
        .mockReturnValueOnce(chain([{ value: 3 }])) // location count
        .mockReturnValueOnce(chain([{ value: 5 }])); // device count

      const result = await service.getById('tenant-1');

      expect(result).toMatchObject({
        id: 'tenant-1',
        displayName: 'Konoba Mare',
        legalName: 'Konoba Mare d.o.o.',
        taxIdentifier: 'TX123',
        subscriptionStatus: 'TRIAL',
        technicalStatus: 'ACTIVE',
        planId: 'plan-1',
        planName: 'Pro',
        locationCount: 3,
        deviceCount: 5,
      });
    });

    it('falls back to the tenant name when there is no default legal entity, and EXPIRED/no defaults when there is no subscription', async () => {
      db.select
        .mockReturnValueOnce(chain([tenantRow]))
        .mockReturnValueOnce(chain([])) // no legal entity
        .mockReturnValueOnce(chain([])) // no subscription
        .mockReturnValueOnce(chain([{ value: 0 }]))
        .mockReturnValueOnce(chain([{ value: 0 }]));

      const result = await service.getById('tenant-1');

      expect(result.legalName).toBe('Konoba Mare');
      expect(result.subscriptionStatus).toBe('EXPIRED');
      expect(result.planId).toBeNull();
      expect(result.planName).toBeNull();
    });
  });

  describe('updateTechnicalStatus', () => {
    it('throws NotFoundException for an unknown tenant', async () => {
      db.select.mockReturnValueOnce(chain([]));
      await expect(service.updateTechnicalStatus('missing', 'ACTIVE')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('maps LOCKED and MAINTENANCE onto the same "suspended" db value (schema has no third state)', async () => {
      db.select.mockReturnValue(chain([tenantRow]));
      db.update.mockReturnValue({ set: () => chain(undefined) });

      const setSpy = jest.fn(() => chain(undefined));
      db.update.mockReturnValue({ set: setSpy });

      await service.updateTechnicalStatus('tenant-1', 'LOCKED');
      expect(setSpy).toHaveBeenCalledWith(expect.objectContaining({ status: 'suspended' }));

      await service.updateTechnicalStatus('tenant-1', 'MAINTENANCE');
      expect(setSpy).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'suspended' }));
    });

    it('rejects an unrecognized technicalStatus value', async () => {
      db.select.mockReturnValueOnce(chain([tenantRow]));
      await expect(service.updateTechnicalStatus('tenant-1', 'BOGUS')).rejects.toBeInstanceOf(BadRequestException);
    });
  });

  describe('list', () => {
    it('paginates and includes total/page/pageSize/totalPages', async () => {
      db.select
        .mockReturnValueOnce(chain([tenantRow])) // page of tenants
        .mockReturnValueOnce(chain([{ value: 1 }])) // total count
        .mockReturnValueOnce(chain([])) // legal entity
        .mockReturnValueOnce(chain([])) // subscription
        .mockReturnValueOnce(chain([{ value: 0 }])) // location count
        .mockReturnValueOnce(chain([{ value: 0 }])); // device count

      const result = await service.list({ page: 1, pageSize: 10 });

      expect(result.total).toBe(1);
      expect(result.page).toBe(1);
      expect(result.pageSize).toBe(10);
      expect(result.totalPages).toBe(1);
      expect(result.data).toHaveLength(1);
    });
  });
});
