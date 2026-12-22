import { KdsController } from './kds.controller';

// An EXPIRED licence keeps the board readable, but the board must not claim SLA alerts (a write
// that also sends push/email) for a lapsed restaurant.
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
