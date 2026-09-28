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

describe('GuestRequestsService guest.request_created', () => {
  const events: any = { emitCreated: jest.fn(), emitAcknowledged: jest.fn() };
  const view: any = {
    id: 'req-1',
    locationId: 'loc-1',
    tableId: 'table-1',
    tableLabel: 'Sto 5',
    type: 'call_waiter',
    status: 'open',
    createdAt: new Date(),
    acknowledgedAt: null,
    acknowledgedBy: null,
  };

  function dbFor(insertResult: unknown[], existing: unknown[] = []) {
    const tableRow = {
      number: 5,
      name: null,
      tableActive: true,
      areaActive: true,
      locationId: 'loc-1',
    };
    const chain: any = {
      select: jest.fn(() => chain),
      from: jest.fn(() => chain),
      innerJoin: jest.fn(() => chain),
      where: jest.fn(() => chain),
      limit: jest.fn().mockResolvedValueOnce([tableRow]).mockResolvedValueOnce(existing),
      insert: jest.fn(() => chain),
      values: jest.fn(() => chain),
      onConflictDoNothing: jest.fn(() => chain),
      returning: jest.fn().mockResolvedValue(insertResult),
    };
    return chain;
  }

  it('raises the event to owners only, keyed by request id', async () => {
    const notifications: any = { raiseEvent: jest.fn().mockResolvedValue({}) };
    const owners: any = { resolve: jest.fn().mockResolvedValue(['emp-owner']) };
    const service = new GuestRequestsService(dbFor([]), events, notifications, owners);
    await service.notifyCreated('tenant-1', view);
    expect(notifications.raiseEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        eventType: 'guest.request_created',
        dedupKey: 'guest.request_created:req-1',
        locationId: 'loc-1',
        recipientEmployeeIds: ['emp-owner'],
        title: 'Sto 5 poziva konobara',
      })
    );
  });

  it('titles a bill request in proper Serbian', async () => {
    const notifications: any = { raiseEvent: jest.fn().mockResolvedValue({}) };
    const owners: any = { resolve: jest.fn().mockResolvedValue(['emp-owner']) };
    await new GuestRequestsService(dbFor([]), events, notifications, owners).notifyCreated(
      'tenant-1',
      { ...view, type: 'request_bill' }
    );
    expect(notifications.raiseEvent).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Sto 5 traži račun', body: 'Zahtev gosta: Sto 5' })
    );
  });

  it('does not fall back to every employee when the tenant has no owner', async () => {
    const notifications: any = { raiseEvent: jest.fn() };
    const owners: any = { resolve: jest.fn().mockResolvedValue([]) };
    await new GuestRequestsService(dbFor([]), events, notifications, owners).notifyCreated(
      'tenant-1',
      view
    );
    expect(notifications.raiseEvent).not.toHaveBeenCalled();
  });

  it('never fails the guest when the notification pipeline throws', async () => {
    const notifications: any = { raiseEvent: jest.fn().mockRejectedValue(new Error('redis down')) };
    const owners: any = { resolve: jest.fn().mockResolvedValue(['emp-owner']) };
    await expect(
      new GuestRequestsService(dbFor([]), events, notifications, owners).notifyCreated(
        'tenant-1',
        view
      )
    ).resolves.toBeUndefined();
  });

  it('notifies on a fresh insert but not when an open request already existed', async () => {
    const owners: any = { resolve: jest.fn().mockResolvedValue(['emp-owner']) };
    const inserted = {
      id: 'req-9',
      tenantId: 'tenant-1',
      locationId: 'loc-1',
      tableId: 'table-1',
      type: 'call_waiter',
      status: 'open',
      createdAt: new Date(),
    };

    const n1: any = { raiseEvent: jest.fn().mockResolvedValue({}) };
    const s1 = new GuestRequestsService(dbFor([inserted]), events, n1, owners);
    const r1 = await s1.createForTable({
      tenantId: 'tenant-1',
      tableId: 'table-1',
      type: 'call_waiter',
    });
    await new Promise((r) => setImmediate(r));
    expect(r1.created).toBe(true);
    expect(n1.raiseEvent).toHaveBeenCalledTimes(1);

    const n2: any = { raiseEvent: jest.fn().mockResolvedValue({}) };
    const s2 = new GuestRequestsService(dbFor([], [inserted]), events, n2, owners);
    const r2 = await s2.createForTable({
      tenantId: 'tenant-1',
      tableId: 'table-1',
      type: 'call_waiter',
    });
    await new Promise((r) => setImmediate(r));
    expect(r2.created).toBe(false);
    expect(n2.raiseEvent).not.toHaveBeenCalled();
  });
});
