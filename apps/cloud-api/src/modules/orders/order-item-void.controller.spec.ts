import { PERMISSION_KEY } from '../../common/guards/permissions.decorator';
import { OrderController } from './order.controller';

/**
 * Who may void an item on the cloud route (ruling): a NOT-yet-sent line needs orders.add_item
 * (the route guard); a line already sent to the kitchen additionally needs
 * orders.cancel_sent_item. The second check depends on the item's status, so the controller
 * resolves the permission for the AUTHENTICATED employee and the service enforces it inside the
 * write (OrderService.voidItem's `allowSent`, pinned on Postgres in split-payment.postgres.spec).
 */
describe('OrderController.voidItem', () => {
  const PRINCIPAL = 'emp-principal';
  const BODY_EMPLOYEE = 'emp-from-body';

  function controllerWith(grants: Set<string>) {
    const orderService = { voidItem: jest.fn().mockResolvedValue({ id: 'order-1' }) };
    const rbac = {
      canAccess: jest.fn(async (tenantId: string, employeeId: string, key: string) =>
        grants.has(`${tenantId}|${employeeId}|${key}`)
      ),
    };
    const controller = new OrderController(orderService as any, rbac as any);
    return { controller, orderService, rbac };
  }

  const request = { tenantId: 't1', employeeId: PRINCIPAL };

  it('the route guard asks only orders.add_item (pending removal)', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, OrderController.prototype.voidItem)).toBe(
      'orders.add_item'
    );
  });

  it('allows sent items only when the AUTHENTICATED employee holds orders.cancel_sent_item', async () => {
    const { controller, orderService, rbac } = controllerWith(
      new Set([`t1|${PRINCIPAL}|orders.cancel_sent_item`])
    );

    await controller.voidItem('order-1', 'item-1', { employeeId: BODY_EMPLOYEE } as any, request);

    expect(rbac.canAccess).toHaveBeenCalledWith('t1', PRINCIPAL, 'orders.cancel_sent_item');
    expect(orderService.voidItem).toHaveBeenCalledWith(
      'order-1',
      'item-1',
      expect.objectContaining({ tenantId: 't1', employeeId: PRINCIPAL, allowSent: true })
    );
  });

  it('a waiter (no orders.cancel_sent_item) may void pending items only', async () => {
    // The body names someone who DOES hold the key: it must not matter.
    const { controller, orderService } = controllerWith(
      new Set([`t1|${BODY_EMPLOYEE}|orders.cancel_sent_item`])
    );

    await controller.voidItem('order-1', 'item-1', { employeeId: BODY_EMPLOYEE } as any, request);

    expect(orderService.voidItem).toHaveBeenCalledWith(
      'order-1',
      'item-1',
      expect.objectContaining({ employeeId: PRINCIPAL, allowSent: false })
    );
  });
});
