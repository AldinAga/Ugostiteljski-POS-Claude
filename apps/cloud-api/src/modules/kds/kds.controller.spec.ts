import { BadRequestException } from '@nestjs/common';
import { KdsController } from './kds.controller';
import type { KdsService } from './kds.service';

/**
 * WHY THIS FILE EXISTS, AND WHY THE POSTGRES TIER COULD NOT REPLACE IT.
 *
 * `test/postgres/tenant-isolation.postgres.spec.ts` proves KdsService's tenant
 * predicates work — it calls them with a tenant and the foreign rows stay
 * invisible. Every one of those assertions passed BEFORE the defect below was
 * fixed, and would have passed with it unfixed forever, because the service was
 * never the broken part.
 *
 * The defect was that the controller never gave the service a tenant. It read
 * `@Headers('x-tenant-id')` instead of `request.tenantId`; `TenancyGuard`
 * compares that header only when present; `TenantMiddleware` does not populate
 * it (it reads it, and its own comment calls itself a skeleton); and
 * `apps/kds-web` never sends it. So the shipped client's requests arrived with
 * `tenantId: undefined`, and every `if (tenantId)` predicate in the service
 * stopped applying.
 *
 * A test one layer too low cannot see that. This one asserts the only thing
 * that matters: WHAT THE CONTROLLER HANDS THE SERVICE, with no header present.
 */
describe('KdsController — tenant plumbing', () => {
  const TENANT = 'tenant-from-verified-session';

  /** A request as the guard chain leaves it: tenant set, no tenant header. */
  const request = { tenantId: TENANT, headers: {} };

  function makeService() {
    return {
      listStations: jest.fn().mockResolvedValue([]),
      createStation: jest.fn().mockResolvedValue({}),
      updateStation: jest.fn().mockResolvedValue({}),
      getBoard: jest.fn().mockResolvedValue({}),
      getExpo: jest.fn().mockResolvedValue({ orders: [] }),
      listItems: jest.fn().mockResolvedValue([]),
      bumpItem: jest.fn().mockResolvedValue({}),
      recallItem: jest.fn().mockResolvedValue({}),
    };
  }

  it('passes the authenticated tenant to every read, with no x-tenant-id header present', async () => {
    const service = makeService();
    const controller = new KdsController(service as unknown as KdsService);

    await controller.listStations({ locationId: 'loc' } as never, request);
    await controller.getBoard({ locationId: 'loc', stationId: 'st' } as never, request);
    await controller.getExpo({ locationId: 'loc' } as never, request);
    await controller.listItems({ locationId: 'loc' } as never, request);

    expect(service.listStations).toHaveBeenCalledWith('loc', TENANT, undefined);
    expect(service.getBoard).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT }));
    expect(service.getExpo).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT }));
    expect(service.listItems).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT }));
  });

  it('passes the authenticated tenant to every write, with no x-tenant-id header present', async () => {
    // The writes matter more than the reads: an unscoped bump mutates another
    // tenant's kitchen rather than merely reading it.
    const service = makeService();
    const controller = new KdsController(service as unknown as KdsService);

    await controller.createStation(
      { locationId: 'loc', code: 'K', name: 'Kuhinja' } as never,
      request
    );
    await controller.updateStation('st', { name: 'Nova' } as never, request);
    await controller.bumpItem('item', {} as never, request);
    await controller.recallItem('item', {} as never, request);

    expect(service.createStation).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT })
    );
    expect(service.updateStation).toHaveBeenCalledWith('st', { name: 'Nova' }, TENANT);
    expect(service.bumpItem).toHaveBeenCalledWith('item', {}, TENANT);
    expect(service.recallItem).toHaveBeenCalledWith('item', {}, TENANT);
  });

  it('ignores a client-supplied x-tenant-id that disagrees with the session', async () => {
    // TenancyGuard would reject a mismatching selector before the handler runs,
    // so this can only happen if that guard is ever bypassed. Reading the
    // request rather than the header means the header is not merely validated —
    // it is not consulted at all, which is one fewer thing to keep true.
    const service = makeService();
    const controller = new KdsController(service as unknown as KdsService);

    await controller.getBoard({ locationId: 'loc', stationId: 'st' } as never, {
      tenantId: TENANT,
      headers: { 'x-tenant-id': 'some-other-tenant' },
    });

    expect(service.getBoard).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT }));
  });

  it('refuses rather than querying unscoped when no tenant reached the handler', async () => {
    // Unreachable behind the guard chain, which throws on a missing tenant.
    // Asserted anyway, because the entire defect was a path where `undefined`
    // flowed onward and produced a successful, unscoped query.
    const service = makeService();
    const controller = new KdsController(service as unknown as KdsService);

    expect(() => controller.getBoard({ locationId: 'loc', stationId: 'st' } as never, {})).toThrow(
      BadRequestException
    );
    expect(service.getBoard).not.toHaveBeenCalled();
  });
});
