import { HttpException } from '@nestjs/common';
import { OrderController } from './order.controller';

// PATCH :id/status is marked @AllowLapsedLicence, so after a genuine expiry it must only FINISH.
describe('OrderController.changeStatus under an expired licence', () => {
  const make = () => {
    const orders = { changeStatus: jest.fn(async () => ({})) };
    const controller = new OrderController(orders as any, {} as any);
    return { orders, controller };
  };
  const req = (state: string) => ({
    tenantId: 't1',
    employeeId: 'e1',
    // A real EXPIRED licence always carries its reason (resolveLicence); a genuine expiry says so.
    licence: { state, reason: state === 'EXPIRED' ? 'expired' : undefined },
  });

  it('a suspension is refused as licence_blocked/suspended, not as an expiry', async () => {
    const { controller } = make();
    const request = { ...req('EXPIRED'), licence: { state: 'EXPIRED', reason: 'suspended' } };
    const err: any = await controller
      .changeStatus('o1', { status: 'sent' } as any, request)
      .catch((e: any) => e);
    expect(err.getResponse()).toMatchObject({ code: 'licence_blocked', reason: 'suspended' });
  });

  it.each(['sent', 'open', 'draft', 'cancelled', 'voided'])(
    "refuses target '%s' with 402 subscription_expired and never reaches the service",
    async (status) => {
      const { controller, orders } = make();
      const err: any = await controller
        .changeStatus('o1', { status } as any, req('EXPIRED'))
        .catch((e) => e);
      expect(err).toBeInstanceOf(HttpException);
      if (status !== 'cancelled' && status !== 'voided') {
        expect(err.getStatus()).toBe(402);
        expect(err.getResponse()).toMatchObject({ code: 'subscription_expired' });
      }
      expect(orders.changeStatus).not.toHaveBeenCalled();
    }
  );

  it.each(['in_progress', 'ready', 'served', 'closed'])(
    "lets finishing target '%s' through and tells the service it is a lapsed finish",
    async (status) => {
      const { controller, orders } = make();
      await controller.changeStatus('o1', { status } as any, req('EXPIRED'));
      expect(orders.changeStatus).toHaveBeenCalledWith(
        'o1',
        status,
        expect.objectContaining({ lapsedFinish: true, tenantId: 't1' })
      );
    }
  );

  it('close tells the service it is a lapsed finish only under EXPIRED', async () => {
    for (const [state, expected] of [
      ['EXPIRED', true],
      ['NONE', true],
      ['VALID', false],
      ['GRACE', false],
    ] as const) {
      const orders = { closeOrder: jest.fn(async () => ({})) };
      const controller = new OrderController(orders as any, {} as any);
      await controller.close('o1', {} as any, req(state));
      expect(orders.closeOrder).toHaveBeenCalledWith(
        'o1',
        expect.objectContaining({ tenantId: 't1', lapsedFinish: expected })
      );
    }
  });

  it('does not restrict anything while the licence is valid', async () => {
    const { controller, orders } = make();
    await controller.changeStatus('o1', { status: 'sent' } as any, req('VALID'));
    expect(orders.changeStatus).toHaveBeenCalledWith(
      'o1',
      'sent',
      expect.objectContaining({ lapsedFinish: false })
    );
  });
});
