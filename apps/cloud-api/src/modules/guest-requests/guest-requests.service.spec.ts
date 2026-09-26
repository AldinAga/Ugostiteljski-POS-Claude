import { NotFoundException } from '@nestjs/common';
import { GuestRequestsService } from './guest-requests.service';

/**
 * Builds a fake drizzle query chain that resolves `resolveTable`'s
 * select/innerJoin/innerJoin/where/limit chain to `row`.
 */
function fakeDb(row: unknown) {
  const chain: any = {
    select: jest.fn(() => chain),
    from: jest.fn(() => chain),
    innerJoin: jest.fn(() => chain),
    where: jest.fn(() => chain),
    limit: jest.fn(() => Promise.resolve(row ? [row] : [])),
    orderBy: jest.fn(() => Promise.resolve([])),
  };
  return chain;
}

describe('GuestRequestsService.resolveTable (via listForTable)', () => {
  const events: any = { emitCreated: jest.fn(), emitAcknowledged: jest.fn() };

  it('rejects an inactive table the same way GuestService.redeemTableToken does', async () => {
    const db = fakeDb({
      number: 5,
      name: null,
      tableActive: false,
      areaActive: true,
      locationId: 'loc-1',
    });
    const service = new GuestRequestsService(db, events);

    await expect(service.listForTable('tenant-1', 'table-1')).rejects.toBeInstanceOf(
      NotFoundException
    );
  });

  it('rejects a table whose area is inactive', async () => {
    const db = fakeDb({
      number: 5,
      name: null,
      tableActive: true,
      areaActive: false,
      locationId: 'loc-1',
    });
    const service = new GuestRequestsService(db, events);

    await expect(service.listForTable('tenant-1', 'table-1')).rejects.toBeInstanceOf(
      NotFoundException
    );
  });

  it('accepts an active table in an active area', async () => {
    const db = fakeDb({
      number: 5,
      name: null,
      tableActive: true,
      areaActive: true,
      locationId: 'loc-1',
    });
    const service = new GuestRequestsService(db, events);

    await expect(service.listForTable('tenant-1', 'table-1')).resolves.toEqual([]);
  });
});
