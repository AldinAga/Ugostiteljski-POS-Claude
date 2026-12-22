import { KdsController } from './kds.controller';

// An EXPIRED licence keeps the board readable, but the board must not claim SLA alerts (a write
// that also sends push/email) for a lapsed restaurant.
describe('KdsController.bumpItem under a lapsed licence', () => {
  const bump = async (licence: unknown) => {
    const kds = { bumpItem: jest.fn(async () => ({})) };
    const c = new KdsController(kds as any);
    await c.bumpItem('i1', { orderId: 'o1', toStatus: 'ready' } as any, {
      tenantId: 't1',
      licence,
    });
    return kds.bumpItem.mock.calls[0] as unknown as unknown[];
  };

  it('EXPIRED: bumps quietly (no push/email from a lapsed restaurant)', async () => {
    const args = await bump({ state: 'EXPIRED' });
    expect(args[4]).toEqual({ quiet: true });
  });

  it('VALID or no licence attached: a normal, noisy bump', async () => {
    expect((await bump({ state: 'VALID' }))[4]).toBeUndefined();
    expect((await bump(undefined))[4]).toBeUndefined();
  });
});

describe('KdsController.getBoard under a lapsed licence', () => {
  const call = (licence: unknown) => {
    const kds = { getBoard: jest.fn(async () => ({})) };
    const c = new KdsController(kds as any);
    c.getBoard({ stationId: 's1', locationId: 'l1' } as any, {
      tenantId: 't1',
      licence,
    });
    return kds.getBoard.mock.calls[0] as unknown as [{ readOnly?: boolean }];
  };

  it('passes readOnly=true when the licence is EXPIRED', () => {
    expect(call({ state: 'EXPIRED' })[0].readOnly).toBe(true);
  });

  it('passes readOnly=false for a VALID licence and when no licence is attached', () => {
    expect(call({ state: 'VALID' })[0].readOnly).toBe(false);
    expect(call(undefined)[0].readOnly).toBe(false);
  });
});
