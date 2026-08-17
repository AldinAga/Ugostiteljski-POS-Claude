import { CentralPlanService } from './central-plan.service';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { chain } from './test-helpers';

describe('CentralPlanService', () => {
  let db: any;
  let service: CentralPlanService;

  beforeEach(() => {
    db = { select: jest.fn(), insert: jest.fn(), update: jest.fn(), delete: jest.fn() };
    service = new CentralPlanService(db);
  });

  describe('create', () => {
    it('rejects an unknown module key in features', async () => {
      await expect(
        service.create({ code: 'pro', name: 'Pro', priceMonthlyCents: 5000, features: ['orders', 'not-a-real-module'] }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('accepts real module-registry keys and maps the response to the frontend Plan shape', async () => {
      const row = {
        id: 'plan-1',
        code: 'pro',
        name: 'Pro',
        priceMonthlyCents: 5000,
        features: ['orders', 'catalog'],
        isActive: true,
        createdAt: new Date('2026-01-01'),
        updatedAt: new Date('2026-01-01'),
      };
      db.insert.mockReturnValueOnce({ values: () => chain([row]) });

      const result = await service.create({ code: 'pro', name: 'Pro', priceMonthlyCents: 5000, features: ['orders', 'catalog'] });

      expect(result).toMatchObject({
        id: 'plan-1',
        name: 'Pro',
        slug: 'pro',
        priceMonthly: 5000,
        priceYearly: 0,
        moduleKeys: ['orders', 'catalog'],
        isActive: true,
        version: 1,
      });
      expect(result.limits).toEqual({ maxLocations: null, maxPosDevices: null, maxKdsDevices: null, maxOwnerMobileUsers: null });
    });

    it('defaults to an empty features array when none is given', async () => {
      const row = { id: 'plan-2', code: 'free', name: 'Free', priceMonthlyCents: 0, features: [], isActive: true, createdAt: new Date(), updatedAt: new Date() };
      db.insert.mockReturnValueOnce({ values: () => chain([row]) });

      const result = await service.create({ code: 'free', name: 'Free', priceMonthlyCents: 0 });
      expect(result.moduleKeys).toEqual([]);
    });
  });

  describe('update', () => {
    it('throws NotFoundException for an unknown plan id', async () => {
      db.select.mockReturnValueOnce(chain([]));
      await expect(service.update('missing', { name: 'X' })).rejects.toBeInstanceOf(NotFoundException);
    });

    it('re-validates features on update', async () => {
      db.select.mockReturnValueOnce(chain([{ id: 'plan-1' }]));
      await expect(service.update('plan-1', { features: ['bogus-module'] })).rejects.toBeInstanceOf(BadRequestException);
    });

    it('merges only the provided fields', async () => {
      db.select.mockReturnValueOnce(chain([{ id: 'plan-1', code: 'pro', name: 'Pro', priceMonthlyCents: 5000, features: [], isActive: true }]));
      const updatedRow = { id: 'plan-1', code: 'pro', name: 'Pro Plus', priceMonthlyCents: 5000, features: [], isActive: true, createdAt: new Date(), updatedAt: new Date() };
      db.update.mockReturnValueOnce({ set: () => chain([updatedRow]) });

      const result = await service.update('plan-1', { name: 'Pro Plus' });
      expect(result.name).toBe('Pro Plus');
    });
  });

  describe('delete', () => {
    it('throws NotFoundException for an unknown plan id', async () => {
      db.select.mockReturnValueOnce(chain([]));
      await expect(service.delete('missing')).rejects.toBeInstanceOf(NotFoundException);
      expect(db.delete).not.toHaveBeenCalled();
    });

    it('deletes an existing plan', async () => {
      db.select.mockReturnValueOnce(chain([{ id: 'plan-1' }]));
      db.delete.mockReturnValueOnce(chain(undefined));
      await service.delete('plan-1');
      expect(db.delete).toHaveBeenCalled();
    });
  });

  describe('findRawById', () => {
    it('normalizes a legacy non-array features value ({}) to an empty array', async () => {
      db.select.mockReturnValueOnce(chain([{ id: 'plan-1', features: {} }]));
      const result = await service.findRawById('plan-1');
      expect(result.features).toEqual([]);
    });

    it('passes through a real features array untouched', async () => {
      db.select.mockReturnValueOnce(chain([{ id: 'plan-1', features: ['orders'] }]));
      const result = await service.findRawById('plan-1');
      expect(result.features).toEqual(['orders']);
    });
  });
});
