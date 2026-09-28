import { CentralPlanService } from './central-plan.service';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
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
        service.create({
          code: 'pro',
          name: 'Pro',
          priceMonthlyCents: 5000,
          features: ['orders', 'not-a-real-module'],
        })
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(db.insert).not.toHaveBeenCalled();
    });

    /**
     * `key in ALL_MODULES` walks the prototype chain, so these Object.prototype members would
     * pass a naive registry check and get persisted into plans.features as bogus module keys.
     */
    it.each(['__proto__', 'toString', 'constructor', 'hasOwnProperty'])(
      'rejects the Object.prototype member %p as a feature key',
      async (key) => {
        await expect(
          service.create({ code: 'pro', name: 'Pro', priceMonthlyCents: 5000, features: [key] })
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(db.insert).not.toHaveBeenCalled();
      }
    );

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

      const result = await service.create({
        code: 'pro',
        name: 'Pro',
        priceMonthlyCents: 5000,
        features: ['orders', 'catalog'],
      });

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
      expect(result.limits).toEqual({
        maxLocations: null,
        maxPosDevices: null,
        maxKdsDevices: null,
        maxOwnerMobileUsers: null,
      });
    });

    it('defaults to an empty features array when none is given', async () => {
      const row = {
        id: 'plan-2',
        code: 'free',
        name: 'Free',
        priceMonthlyCents: 0,
        features: [],
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      db.insert.mockReturnValueOnce({ values: () => chain([row]) });

      const result = await service.create({ code: 'free', name: 'Free', priceMonthlyCents: 0 });
      expect(result.moduleKeys).toEqual([]);
    });
  });

  describe('update', () => {
    it('throws NotFoundException for an unknown plan id', async () => {
      db.select.mockReturnValueOnce(chain([]));
      await expect(service.update('missing', { name: 'X' })).rejects.toBeInstanceOf(
        NotFoundException
      );
    });

    it('re-validates features on update', async () => {
      db.select.mockReturnValueOnce(chain([{ id: 'plan-1' }]));
      await expect(service.update('plan-1', { features: ['bogus-module'] })).rejects.toBeInstanceOf(
        BadRequestException
      );
    });

    it('merges only the provided fields', async () => {
      db.select.mockReturnValueOnce(
        chain([
          {
            id: 'plan-1',
            code: 'pro',
            name: 'Pro',
            priceMonthlyCents: 5000,
            features: [],
            isActive: true,
          },
        ])
      );
      const updatedRow = {
        id: 'plan-1',
        code: 'pro',
        name: 'Pro Plus',
        priceMonthlyCents: 5000,
        features: [],
        isActive: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      };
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

    /**
     * `subscriptions.plan_id` is FK-restrict, so the DELETE itself raises 23503 when the plan
     * is still assigned. Before the fix nothing caught it and the operator got a 500 with the
     * raw Postgres message; it must be a 409 that explains the plan is still in use.
     */
    it('translates the FK-restrict violation from an in-use plan into a 409 Conflict, not a 500', async () => {
      db.select.mockReturnValueOnce(chain([{ id: 'plan-1' }]));
      db.delete.mockImplementationOnce(() => {
        throw Object.assign(
          new Error('update or delete on table "plans" violates foreign key constraint'),
          {
            code: '23503',
          }
        );
      });

      const error = await service.delete('plan-1').catch((e) => e);

      expect(error).toBeInstanceOf(ConflictException);
      expect(error.getStatus()).toBe(409);
      expect(error.message).toContain('still assigned');
      // The raw Postgres text must not be what the operator sees.
      expect(error.message).not.toContain('foreign key constraint');
    });

    it('also unwraps a 23503 hidden behind a wrapper error `cause`', async () => {
      db.select.mockReturnValueOnce(chain([{ id: 'plan-1' }]));
      db.delete.mockImplementationOnce(() => {
        throw Object.assign(new Error('Failed query'), { cause: { code: '23503' } });
      });

      await expect(service.delete('plan-1')).rejects.toBeInstanceOf(ConflictException);
    });

    it('does NOT swallow unrelated database errors as a conflict', async () => {
      db.select.mockReturnValueOnce(chain([{ id: 'plan-1' }]));
      db.delete.mockImplementationOnce(() => {
        throw Object.assign(new Error('connection terminated'), { code: '08006' });
      });

      const error = await service.delete('plan-1').catch((e) => e);
      expect(error).not.toBeInstanceOf(ConflictException);
      expect(error.message).toBe('connection terminated');
    });
  });

  describe('findRawById', () => {
    it('normalizes a legacy non-array features value ({}) to an empty array', async () => {
      db.select.mockReturnValueOnce(chain([{ id: 'plan-1', features: {} }]));
      const result = await service.findRawById('plan-1');
      expect(result.features).toEqual([]);
    });

    it('reads a registry-keyed object map as the keys whose value is true', async () => {
      db.select.mockReturnValueOnce(
        chain([{ id: 'plan-1', features: { orders: true, catalog: false } }])
      );
      const result = await service.findRawById('plan-1');
      expect(result.features).toEqual(['orders']);
    });

    it('passes through a real features array untouched', async () => {
      db.select.mockReturnValueOnce(chain([{ id: 'plan-1', features: ['orders'] }]));
      const result = await service.findRawById('plan-1');
      expect(result.features).toEqual(['orders']);
    });
  });
});
