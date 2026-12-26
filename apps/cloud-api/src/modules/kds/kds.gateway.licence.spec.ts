import { KdsGateway } from './kds.gateway';

// The WebSocket path does not go through LicenceGuard, so the gateway applies the same rule:
// a genuine expiry reads the board without the SLA claim, everything else that is not licensed
// gets nothing, and a valid licence is unchanged.
describe('KdsGateway board access by licence', () => {
  const event = { tenantId: 't1', locationId: 'loc-1', stationId: 'st-1' };

  function build(licence: unknown) {
    const kdsService = { getBoard: jest.fn(async () => ({ orders: [] })) };
    const licenceState = { getForTenant: jest.fn(async () => licence) };
    const rbac = { canAccess: jest.fn(async () => true) };
    const noop = {
      onBoardChanged: jest.fn(),
      onOrderReady: jest.fn(),
      onCreated: jest.fn(),
      onAcknowledged: jest.fn(),
    };
    const gateway = new KdsGateway(
      {} as any,
      kdsService as any,
      noop as any,
      {} as any,
      noop as any,
      rbac as any,
      licenceState as any
    );
    const sent: string[] = [];
    const socket = { readyState: 1, send: (m: string) => sent.push(m) };
    (gateway as any).clients.set(socket, {
      tenantId: 't1',
      employeeId: 'e1',
      isGuest: false,
      locationId: 'loc-1',
      stationId: 'st-1',
    });
    return { gateway, kdsService, sent };
  }

  const flush = () => new Promise((r) => setImmediate(r));

  it('genuine expiry: the board is read without claiming SLA alerts (readOnly)', async () => {
    const { gateway, kdsService } = build({
      state: 'EXPIRED',
      lapsedReadable: true,
      modules: new Set(),
    });
    await gateway.broadcastBoardChanged(event);
    expect(kdsService.getBoard).toHaveBeenCalledWith(expect.objectContaining({ readOnly: true }));
  });

  it.each([
    ['suspended / revoked', { state: 'EXPIRED', lapsedReadable: false, modules: new Set() }],
    ['never licensed', { state: 'NONE', modules: new Set() }],
  ])('%s: nothing is read and nothing is pushed', async (_n, licence) => {
    const { gateway, kdsService, sent } = build(licence);
    await gateway.broadcastBoardChanged(event);
    await flush();
    expect(kdsService.getBoard).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it.each([
    ['suspended / revoked', { state: 'EXPIRED', lapsedReadable: false, modules: new Set() }],
    ['never licensed', { state: 'NONE', modules: new Set() }],
  ])('%s: a freshly connected screen gets no snapshot', async (_n, licence) => {
    const { gateway, kdsService, sent } = build(licence);
    const socket = [...(gateway as any).clients.keys()][0];
    const state = (gateway as any).clients.get(socket);
    await (gateway as any).sendSnapshot(socket, state);
    expect(kdsService.getBoard).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it('genuine expiry: a freshly connected screen gets the board, read-only', async () => {
    const { gateway, kdsService, sent } = build({
      state: 'EXPIRED',
      lapsedReadable: true,
      modules: new Set(),
    });
    const socket = [...(gateway as any).clients.keys()][0];
    await (gateway as any).sendSnapshot(socket, (gateway as any).clients.get(socket));
    expect(kdsService.getBoard).toHaveBeenCalledWith(expect.objectContaining({ readOnly: true }));
    expect(sent).toHaveLength(1);
  });

  it('a valid licence is unchanged: full board, SLA claim allowed', async () => {
    const { gateway, kdsService } = build({ state: 'VALID', modules: new Set(['production']) });
    await gateway.broadcastBoardChanged(event);
    expect(kdsService.getBoard).toHaveBeenCalledTimes(1);
    expect((kdsService.getBoard.mock.calls[0] as any[])[0].readOnly).toBeUndefined();
  });
});
