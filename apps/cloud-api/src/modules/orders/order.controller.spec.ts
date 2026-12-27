import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { REJECT_API_KEY_KEY } from '../../common/guards/jwt-auth.decorator';
import { OrderController } from './order.controller';

/**
 * The QR guest restrictions (adopted / staff-managed tables) are decided in OrderService, but
 * only if the controller tells it the caller is a guest. That flag comes from the token claim
 * (request.guestTableId) and nothing else -- this pins it at the layer that sets it (review N5).
 */
describe('OrderController -- guest flag from the token claim', () => {
  const TENANT = 'tenant-1';
  let service: { create: jest.Mock; addItem: jest.Mock; sendItemsToKitchen: jest.Mock };
  let controller: OrderController;

  beforeEach(() => {
    service = {
      create: jest.fn().mockResolvedValue({ id: 'o-1' }),
      addItem: jest.fn().mockResolvedValue({ id: 'o-1' }),
      sendItemsToKitchen: jest.fn().mockResolvedValue({ id: 'o-1' }),
    };
    const rbac = { canAccess: jest.fn().mockResolvedValue(false) };
    controller = new OrderController(service as any, rbac as any);
  });

  const guest = { tenantId: TENANT, employeeId: 'qr-guest', guestTableId: 'table-7' };
  const staff = { tenantId: TENANT, employeeId: 'waiter' };

  it('create: passes the guest table from the token, and nothing for staff', async () => {
    await controller.create({ locationId: 'loc', tableId: 'table-9' } as any, guest);
    expect(service.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ tenantId: TENANT, tableId: 'table-9' }),
      { guestTableId: 'table-7' }
    );

    await controller.create({ locationId: 'loc' } as any, staff);
    expect(service.create.mock.calls[1]).toHaveLength(1);
  });

  it('create: an API key may not set currency or businessDate, and the service is not reached', async () => {
    const key = { tenantId: TENANT, employeeId: 'owner', authMethod: 'mcp' };
    for (const body of [{ currency: 'EUR' }, { businessDate: '2020-01-01' }]) {
      await expect(
        controller.create({ locationId: 'loc', ...body } as any, key)
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(service.create).not.toHaveBeenCalled();
    await controller.create({ locationId: 'loc' } as any, key);
    expect(service.create).toHaveBeenCalledTimes(1);
    // a signed-in person keeps both fields
    await controller.create({ locationId: 'loc', currency: 'EUR' } as any, staff);
    expect(service.create).toHaveBeenCalledTimes(2);
  });

  it('add-item: guest true only for a guest token', async () => {
    const body = { productName: 'Pivo', quantity: 1, unitPriceMinor: 100 } as any;
    await controller.addItem('o-1', body, guest);
    expect(service.addItem.mock.calls[0][2]).toMatchObject({ guestTableId: 'table-7' });
    await controller.addItem('o-1', body, staff);
    expect(service.addItem.mock.calls[1][2]).toMatchObject({ guestTableId: undefined });
  });

  it('send-to-kitchen: guest true only for a guest token', async () => {
    await controller.sendToKitchen('o-1', {} as any, guest);
    expect(service.sendItemsToKitchen.mock.calls[0][2]).toMatchObject({ guestTableId: 'table-7' });
    await controller.sendToKitchen('o-1', {} as any, staff);
    expect(service.sendItemsToKitchen.mock.calls[1][2]).toMatchObject({ guestTableId: undefined });
  });

  it('an API key gets 403 on a line discount and on closing via status, service not reached', async () => {
    const key = { tenantId: TENANT, employeeId: 'owner', authMethod: 'mcp' };
    await expect(
      controller.addItem('o-1', { productName: 'Pivo', quantity: 1, discountMinor: 50 } as any, key)
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(service.addItem).not.toHaveBeenCalled();
    await expect(
      controller.changeStatus('o-1', { status: 'closed' } as any, key)
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(Reflect.getMetadata(REJECT_API_KEY_KEY, OrderController.prototype.addItem)).toBe(true);
    expect(Reflect.getMetadata(REJECT_API_KEY_KEY, OrderController.prototype.close)).toBe(true);
  });
});
