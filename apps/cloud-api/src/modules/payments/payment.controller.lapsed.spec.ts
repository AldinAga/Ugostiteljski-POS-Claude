import { PaymentController } from './payment.controller';

// POST /payments carries @AllowLapsedLicence: after a genuine expiry the service must be told so it
// can refuse a bill that was never started. If the controller stops passing the flag, an expired
// restaurant could start new bills through the payment route.
describe('PaymentController.capturePayment under a licence', () => {
  const run = async (state: string | undefined) => {
    const payments = { capturePayment: jest.fn(async () => ({})) };
    const controller = new PaymentController(payments as any);
    await controller.capturePayment(
      { orderId: 'o1', amountMinor: 100, methodType: 'cash', tenantId: 'evil' } as any,
      { tenantId: 't1', headers: {}, licence: state ? { state } : undefined }
    );
    return payments.capturePayment.mock.calls[0] as unknown as [Record<string, unknown>];
  };

  it('flags the capture as a lapsed finish only when the licence is EXPIRED', async () => {
    expect((await run('EXPIRED'))[0].lapsedFinish).toBe(true);
    expect((await run('VALID'))[0].lapsedFinish).toBe(false);
    expect((await run('GRACE'))[0].lapsedFinish).toBe(false);
    expect((await run(undefined))[0].lapsedFinish).toBe(false);
  });

  it("also flags it under the parent's cancelled 'none' (the till set passes it as NONE)", async () => {
    expect((await run('NONE'))[0].lapsedFinish).toBe(true);
  });

  it('hands the real licence to the service so a block is not reported as an expiry', async () => {
    const payments = { capturePayment: jest.fn(async () => ({})) };
    const controller = new PaymentController(payments as any);
    const licence = { state: 'EXPIRED', reason: 'suspended' };
    await controller.capturePayment({ orderId: 'o1', amountMinor: 100 } as any, {
      tenantId: 't1',
      headers: {},
      licence,
    });
    expect((payments.capturePayment.mock.calls[0] as any)[0].licence).toBe(licence);
  });

  it('still takes the tenant from the request and pins enforceRemaining', async () => {
    const [arg] = await run('EXPIRED');
    expect(arg.tenantId).toBe('t1');
    expect(arg.enforceRemaining).toBe(true);
  });
});
