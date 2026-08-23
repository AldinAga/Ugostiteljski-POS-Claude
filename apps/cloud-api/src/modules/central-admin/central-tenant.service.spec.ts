import { CentralTenantService } from './central-tenant.service';
import { BadRequestException, NotFoundException, ValidationPipe } from '@nestjs/common';
import { chain } from './test-helpers';
import {
  CentralPaginationQueryDto,
  ListCentralDevicesDto,
  ListCentralTenantsDto,
} from './central-admin.dto';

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
        .mockReturnValueOnce(
          chain([
            {
              name: 'Konoba Mare d.o.o.',
              taxId: 'TX123',
              registrationNumber: 'REG1',
              contactEmail: 'a@b.com',
              contactPhone: '123',
            },
          ])
        ) // legal entity
        .mockReturnValueOnce(
          chain([
            { planId: 'plan-1', status: 'trialing', currentPeriodEnd: new Date('2026-03-01') },
          ])
        ) // subscription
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
      await expect(service.updateTechnicalStatus('missing', 'ACTIVE')).rejects.toBeInstanceOf(
        NotFoundException
      );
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
      await expect(service.updateTechnicalStatus('tenant-1', 'BOGUS')).rejects.toBeInstanceOf(
        BadRequestException
      );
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

/**
 * Every paginated `/central/*` list endpoint used to read `?page=`/`?pageSize=` as raw strings
 * and do `page ? Number(page) : undefined` with no NaN check. `Number('abc')` is NaN, which
 * survives `Math.max(NaN, 1)` (still NaN) and lands in `.limit(NaN).offset(NaN)` — a driver
 * error surfacing as a 500 with a raw DB message, or undefined pagination behavior.
 *
 * The four list endpoints now take these DTOs via `@Query()`, so the app's global
 * ValidationPipe rejects the bad value with a 400 before any service or SQL is reached.
 * This block exercises that pipe with main.ts's exact configuration.
 */
describe('central-admin pagination query DTOs', () => {
  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
    transformOptions: { enableImplicitConversion: true },
  });

  const dtos: Array<[string, any]> = [
    ['CentralPaginationQueryDto (subscriptions, entitlements)', CentralPaginationQueryDto],
    ['ListCentralTenantsDto (tenants)', ListCentralTenantsDto],
    ['ListCentralDevicesDto (devices)', ListCentralDevicesDto],
  ];

  describe.each(dtos)('%s', (_name, metatype) => {
    const metadata = () => ({ type: 'query' as const, metatype });

    it.each(['abc', '', '1.5', '1e', 'Infinity', 'NaN'])(
      'rejects ?page=%p instead of letting it become NaN',
      async (page) => {
        await expect(pipe.transform({ page }, metadata())).rejects.toBeInstanceOf(
          BadRequestException
        );
      }
    );

    it.each(['abc', '0', '-5', '201'])('rejects ?pageSize=%p', async (pageSize) => {
      await expect(pipe.transform({ pageSize }, metadata())).rejects.toBeInstanceOf(
        BadRequestException
      );
    });

    it('rejects a page below 1', async () => {
      await expect(pipe.transform({ page: '0' }, metadata())).rejects.toBeInstanceOf(
        BadRequestException
      );
      await expect(pipe.transform({ page: '-3' }, metadata())).rejects.toBeInstanceOf(
        BadRequestException
      );
    });

    it('coerces valid numeric strings to real numbers', async () => {
      const result: any = await pipe.transform({ page: '2', pageSize: '25' }, metadata());
      expect(result.page).toBe(2);
      expect(result.pageSize).toBe(25);
      expect(Number.isNaN(result.page)).toBe(false);
      expect(Number.isNaN(result.pageSize)).toBe(false);
    });

    it('leaves both undefined when neither is supplied, so the service defaults apply', async () => {
      const result: any = await pipe.transform({}, metadata());
      expect(result.page).toBeUndefined();
      expect(result.pageSize).toBeUndefined();
    });
  });

  it('still accepts the tenant list `q` search param', async () => {
    const result: any = await pipe.transform(
      { q: 'konoba', page: '1' },
      { type: 'query', metatype: ListCentralTenantsDto }
    );
    expect(result.q).toBe('konoba');
    expect(result.page).toBe(1);
  });

  it('still accepts the device list `tenantId` filter param', async () => {
    const result: any = await pipe.transform(
      { tenantId: 'tenant-1', pageSize: '10' },
      { type: 'query', metatype: ListCentralDevicesDto }
    );
    expect(result.tenantId).toBe('tenant-1');
    expect(result.pageSize).toBe(10);
  });

  /**
   * The end-to-end point of the DTO: what the service receives can no longer be NaN, so
   * `.limit()`/`.offset()` always get real integers.
   */
  it('a validated page/pageSize flows into the service as real numbers (never NaN offsets)', async () => {
    const query: any = await pipe.transform(
      { page: '3', pageSize: '10' },
      { type: 'query', metatype: ListCentralTenantsDto }
    );

    const limit = jest.fn(() => ({ offset: jest.fn(() => chain([])) }));
    const db = {
      select: jest
        .fn()
        .mockReturnValueOnce({ from: () => ({ where: () => ({ orderBy: () => ({ limit }) }) }) })
        .mockReturnValueOnce(chain([{ value: 0 }])),
    };
    const service = new CentralTenantService(db);

    const result = await service.list({ q: query.q, page: query.page, pageSize: query.pageSize });

    expect(limit).toHaveBeenCalledWith(10);
    const offsetArg = limit.mock.results[0].value.offset.mock.calls[0][0];
    expect(offsetArg).toBe(20); // (3 - 1) * 10
    expect(Number.isNaN(offsetArg)).toBe(false);
    expect(result.page).toBe(3);
    expect(result.pageSize).toBe(10);
  });
});
