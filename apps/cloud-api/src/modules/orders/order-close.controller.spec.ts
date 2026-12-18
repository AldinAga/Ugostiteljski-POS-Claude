import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { PERMISSION_KEY } from '../../common/guards/permissions.decorator';
import { OrderController } from './order.controller';

/**
 * Closing an unpaid bill is a manager override (orders.force_close). The route guard keeps
 * orders.send (waiter, QR guest role); the override permission is resolved here for the
 * AUTHENTICATED employee, never body.employeeId, and OrderService does the claim.
 */
describe('OrderController close / status -> closed', () => {
  const PRINCIPAL = 'emp-principal';
  const BODY_EMPLOYEE = 'emp-from-body';
  const request = { tenantId: 't1', employeeId: PRINCIPAL };

  function controllerWith(grants: Set<string>) {
    const orderService = {
      closeOrder: jest.fn().mockResolvedValue({ id: 'o1' }),
      changeStatus: jest.fn().mockResolvedValue({ id: 'o1' }),
    };
    const rbac = {
      canAccess: jest.fn(async (t: string, e: string, k: string) => grants.has(`${t}|${e}|${k}`)),
    };
    return {
      controller: new OrderController(orderService as any, rbac as any),
      orderService,
      rbac,
    };
  }

  const manager = () => controllerWith(new Set([`t1|${PRINCIPAL}|orders.force_close`]));
  const waiter = () => controllerWith(new Set());

  it('a plain close asks for no extra permission and passes no force', async () => {
    const { controller, orderService, rbac } = waiter();

    await controller.close('o1', { employeeId: BODY_EMPLOYEE } as any, request);

    expect(rbac.canAccess).not.toHaveBeenCalled();
    expect(orderService.closeOrder).toHaveBeenCalledWith(
      'o1',
      expect.objectContaining({ tenantId: 't1', forceClose: undefined })
    );
  });

  it('a waiter asking for force gets 403 and the service is never called', async () => {
    const { controller, orderService } = waiter();

    await expect(
      controller.close('o1', { force: true, forceReason: 'x' } as any, request)
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(
      controller.changeStatus(
        'o1',
        { status: 'closed', force: true, forceReason: 'x' } as any,
        request
      )
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(orderService.closeOrder).not.toHaveBeenCalled();
    expect(orderService.changeStatus).not.toHaveBeenCalled();
  });

  it('the permission is read for the authenticated employee, not the body employee', async () => {
    // Only the body employee holds it: must not matter.
    const { controller } = controllerWith(new Set([`t1|${BODY_EMPLOYEE}|orders.force_close`]));

    await expect(
      controller.close(
        'o1',
        { force: true, forceReason: 'x', employeeId: BODY_EMPLOYEE } as any,
        request
      )
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('a manager without a reason gets 400', async () => {
    const { controller, orderService } = manager();

    for (const forceReason of [undefined, '', '  ']) {
      await expect(
        controller.close('o1', { force: true, forceReason } as any, request)
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(orderService.closeOrder).not.toHaveBeenCalled();
  });

  it('a manager with a reason passes the trimmed reason and the principal to the service', async () => {
    const { controller, orderService } = manager();

    await controller.close(
      'o1',
      { force: true, forceReason: '  gost otišao ', employeeId: BODY_EMPLOYEE } as any,
      request
    );
    await controller.changeStatus(
      'o1',
      { status: 'closed', force: true, forceReason: 'gost otišao' } as any,
      request
    );

    const expected = { reason: 'gost otišao', actorId: PRINCIPAL };
    expect(orderService.closeOrder).toHaveBeenCalledWith(
      'o1',
      expect.objectContaining({ forceClose: expected })
    );
    expect(orderService.changeStatus).toHaveBeenCalledWith(
      'o1',
      'closed',
      expect.objectContaining({ forceClose: expected })
    );
  });

  it('the route guards still ask orders.send; the override is the second check', () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, OrderController.prototype.close)).toBe(
      'orders.send'
    );
    expect(Reflect.getMetadata(PERMISSION_KEY, OrderController.prototype.changeStatus)).toBe(
      'orders.send'
    );
  });
});
