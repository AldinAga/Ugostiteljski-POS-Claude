import { ForbiddenException } from '@nestjs/common';
import { PERMISSION_KEY } from '../../common/guards/permissions.decorator';
import { OrderController } from './order.controller';

/**
 * Ending a bill from the controller: /close and /status -> closed claim the payment (service),
 * /force-close is the manager override behind its OWN permission, /status refuses the protected
 * endings. The actor is always the authenticated employee, never body.employeeId.
 */
describe('OrderController close / force-close / status', () => {
  const PRINCIPAL = 'emp-principal';
  const BODY_EMPLOYEE = 'emp-from-body';
  const request = { tenantId: 't1', employeeId: PRINCIPAL };

  function build() {
    const orderService = {
      closeOrder: jest.fn().mockResolvedValue({ id: 'o1' }),
      changeStatus: jest.fn().mockResolvedValue({ id: 'o1' }),
      cancelOrder: jest.fn().mockResolvedValue({ id: 'o1' }),
    };
    return { controller: new OrderController(orderService as any, {} as any), orderService };
  }

  it('the route guards: close/status keep orders.send, force-close asks orders.force_close ALONE', () => {
    const key = (fn: unknown) => Reflect.getMetadata(PERMISSION_KEY, fn as object);
    expect(key(OrderController.prototype.close)).toBe('orders.send');
    expect(key(OrderController.prototype.changeStatus)).toBe('orders.send');
    expect(key(OrderController.prototype.cancel)).toBe('orders.cancel_order');
    // Not orders.send: a manager role need not hold it, and a waiter's orders.send opens nothing.
    expect(key(OrderController.prototype.forceClose)).toBe('orders.force_close');
  });

  it('close passes the token principal, not body.employeeId, and no force', async () => {
    const { controller, orderService } = build();

    await controller.close('o1', { employeeId: BODY_EMPLOYEE } as any, request);

    const arg = orderService.closeOrder.mock.calls[0][1];
    expect(arg).toMatchObject({ tenantId: 't1', employeeId: PRINCIPAL });
    expect(arg.forceClose).toBeUndefined();
  });

  it('status -> closed passes the token principal, not body.employeeId', async () => {
    const { controller, orderService } = build();

    await controller.changeStatus(
      'o1',
      { status: 'closed', employeeId: BODY_EMPLOYEE } as any,
      request
    );

    expect(orderService.changeStatus).toHaveBeenCalledWith(
      'o1',
      'closed',
      expect.objectContaining({ employeeId: PRINCIPAL })
    );
  });

  it.each(['cancelled', 'voided'])(
    'status -> %s is refused on this route (orders.send must not open it); the service is never called',
    async (status) => {
      const { controller, orderService } = build();

      await expect(
        controller.changeStatus('o1', { status } as any, request)
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(orderService.changeStatus).not.toHaveBeenCalled();
    }
  );

  it('cancel passes the token principal, not body.employeeId', async () => {
    const { controller, orderService } = build();

    await controller.cancel('o1', { employeeId: BODY_EMPLOYEE, reason: 'x' } as any, request);

    expect(orderService.cancelOrder).toHaveBeenCalledWith(
      'o1',
      expect.objectContaining({ employeeId: PRINCIPAL })
    );
  });

  it('force-close passes the reason and the token principal to the service', async () => {
    const { controller, orderService } = build();

    await controller.forceClose('o1', { reason: 'gost otišao' } as any, request);

    expect(orderService.closeOrder).toHaveBeenCalledWith(
      'o1',
      expect.objectContaining({
        tenantId: 't1',
        employeeId: PRINCIPAL,
        forceClose: { reason: 'gost otišao' },
      })
    );
  });
});
