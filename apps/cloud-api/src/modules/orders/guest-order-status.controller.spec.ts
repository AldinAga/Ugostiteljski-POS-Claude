import 'reflect-metadata';
import { ForbiddenException } from '@nestjs/common';
import { GuestOrderStatusController } from './guest-order-status.controller';

describe('GuestOrderStatusController', () => {
  let service: { statusForTable: jest.Mock };
  let controller: GuestOrderStatusController;

  beforeEach(() => {
    service = { statusForTable: jest.fn().mockResolvedValue({ orderId: 'o1' }) };
    controller = new GuestOrderStatusController(service as any);
  });

  it('takes tenant and table from the token claim, the order id from the path', async () => {
    await controller.status('o1', { tenantId: 't1', guestTableId: 'table-token' });
    expect(service.statusForTable).toHaveBeenCalledWith('t1', 'table-token', 'o1');
  });

  it('refuses a staff token (no guestTableId) without touching the service', async () => {
    await expect(controller.status('o1', { tenantId: 't1' })).rejects.toBeInstanceOf(
      ForbiddenException
    );
    expect(service.statusForTable).not.toHaveBeenCalled();
  });
});
