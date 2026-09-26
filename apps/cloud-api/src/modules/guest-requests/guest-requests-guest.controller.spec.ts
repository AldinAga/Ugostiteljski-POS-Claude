import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { GuestRequestsGuestController } from './guest-requests-guest.controller';

const THROTTLER_SKIP = 'THROTTLER:SKIP';
const THROTTLER_LIMIT = 'THROTTLER:LIMIT';
const THROTTLER_TTL = 'THROTTLER:TTL';

describe('GuestRequestsGuestController', () => {
  const view = { id: 'r1', tableId: 'table-token' } as any;
  let service: any;
  let controller: GuestRequestsGuestController;
  const res = () => ({ status: jest.fn() });

  beforeEach(() => {
    service = {
      createForTable: jest.fn().mockResolvedValue({ request: view, created: true }),
      listForTable: jest.fn().mockResolvedValue([view]),
    };
    controller = new GuestRequestsGuestController(service);
  });

  it('takes tenant and table from the token, never from the body', async () => {
    const body = { type: 'call_waiter', tableId: 'table-evil', tenantId: 'tenant-evil' } as any;
    await controller.create(body, { tenantId: 't1', guestTableId: 'table-token' }, res() as any);
    expect(service.createForTable).toHaveBeenCalledWith({
      tenantId: 't1',
      tableId: 'table-token',
      type: 'call_waiter',
    });
  });

  it('answers 201 for a new request and 200 for the existing open one', async () => {
    const r1 = res();
    await controller.create(
      { type: 'call_waiter' } as any,
      { tenantId: 't1', guestTableId: 'x' },
      r1 as any
    );
    expect(r1.status).toHaveBeenCalledWith(201);
    service.createForTable.mockResolvedValueOnce({ request: view, created: false });
    const r2 = res();
    await controller.create(
      { type: 'call_waiter' } as any,
      { tenantId: 't1', guestTableId: 'x' },
      r2 as any
    );
    expect(r2.status).toHaveBeenCalledWith(200);
  });

  it('rejects a staff token (no guestTableId)', async () => {
    await expect(
      controller.create({ type: 'call_waiter' } as any, { tenantId: 't1' }, res() as any)
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(controller.list({ tenantId: 't1' })).rejects.toBeInstanceOf(ForbiddenException);
    expect(service.createForTable).not.toHaveBeenCalled();
    expect(service.listForTable).not.toHaveBeenCalled();
  });

  it('does not @SkipThrottle() the global IP-keyed guard -- an unauthenticated flood must still be capped before JwtAuthGuard runs', () => {
    expect(
      Reflect.getMetadata(THROTTLER_SKIP + 'default', GuestRequestsGuestController)
    ).toBeUndefined();
  });

  it('carries a coarse 300/min IP-keyed override instead of the app-wide 100/min default', () => {
    expect(Reflect.getMetadata(THROTTLER_LIMIT + 'default', GuestRequestsGuestController)).toBe(
      300
    );
    expect(Reflect.getMetadata(THROTTLER_TTL + 'default', GuestRequestsGuestController)).toBe(
      60_000
    );
  });
});
