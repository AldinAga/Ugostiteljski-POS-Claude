import { PERMISSION_KEY } from '../../common/guards/permissions.decorator';
import { OrderController } from './order.controller';

/**
 * PATCH /orders/:id/items/:itemId/quantity: the route needs orders.add_item, but LOWERING a line
 * already sent is a partial void. The controller resolves orders.cancel_sent_item for the
 * AUTHENTICATED employee (never body.employeeId) and the service enforces it inside the write.
 */
describe('OrderController updateItemQuantity', () => {
  const PRINCIPAL = 'emp-principal';
  const request = { tenantId: 't1', employeeId: PRINCIPAL };

  function build(canAccess: boolean) {
    const orderService = { updateItemQuantity: jest.fn().mockResolvedValue({ id: 'o1' }) };
    const rbac = { canAccess: jest.fn().mockResolvedValue(canAccess) };
    return {
      controller: new OrderController(orderService as any, rbac as any),
      orderService,
      rbac,
    };
  }

  it('keeps orders.add_item on the route', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, OrderController.prototype.updateItemQuantity)).toBe(
      'orders.add_item'
    );
  });

  it('asks RBAC for orders.cancel_sent_item for the principal and passes the answer, reason and principal on', async () => {
    const { controller, orderService, rbac } = build(true);

    await controller.updateItemQuantity(
      'o1',
      'i1',
      { quantity: 1, reason: 'otkazano', employeeId: 'emp-from-body' } as any,
      request
    );

    expect(rbac.canAccess).toHaveBeenCalledWith('t1', PRINCIPAL, 'orders.cancel_sent_item');
    expect(orderService.updateItemQuantity).toHaveBeenCalledWith(
      'o1',
      'i1',
      1,
      expect.objectContaining({
        tenantId: 't1',
        employeeId: PRINCIPAL,
        reason: 'otkazano',
        allowReduceSent: true,
      })
    );
  });

  it('a principal without the permission gets allowReduceSent false', async () => {
    const { controller, orderService } = build(false);

    await controller.updateItemQuantity('o1', 'i1', { quantity: 1 } as any, request);

    expect(orderService.updateItemQuantity.mock.calls[0][3]).toMatchObject({
      allowReduceSent: false,
    });
  });

  it('no authenticated principal means no permission, and RBAC is not asked', async () => {
    const { controller, orderService, rbac } = build(true);

    await controller.updateItemQuantity('o1', 'i1', { quantity: 1 } as any, { tenantId: 't1' });

    expect(rbac.canAccess).not.toHaveBeenCalled();
    expect(orderService.updateItemQuantity.mock.calls[0][3]).toMatchObject({
      allowReduceSent: false,
    });
  });
});
