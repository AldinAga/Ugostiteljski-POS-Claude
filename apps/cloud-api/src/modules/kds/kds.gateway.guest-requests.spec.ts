import { KdsGateway } from './kds.gateway';
import { KdsEventsService } from './kds-events.service';
import { GuestRequestsEventsService } from '../guest-requests/guest-requests-events.service';

function fakeSocket() {
  return { readyState: 1, send: jest.fn(), close: jest.fn(), on: jest.fn() } as any;
}

describe('KdsGateway guest-request push', () => {
  let gateway: KdsGateway;
  let guestEvents: GuestRequestsEventsService;
  const view = {
    id: 'r1',
    locationId: 'loc-1',
    tableId: 'tb-4',
    tableLabel: 'Sto 4',
    type: 'request_bill',
    status: 'open',
    createdAt: new Date('2026-09-26T10:00:00Z'),
    acknowledgedAt: null,
    acknowledgedBy: null,
  } as const;

  beforeEach(() => {
    guestEvents = new GuestRequestsEventsService();
    gateway = new KdsGateway(
      { verifyAccessToken: jest.fn(), verifyWsTicket: jest.fn() } as any,
      {} as any,
      new KdsEventsService(),
      {} as any,
      guestEvents
    );
    gateway.onModuleInit();
  });

  function connect(state: Record<string, unknown>) {
    const socket = fakeSocket();
    (gateway as any).clients.set(socket, state);
    return socket;
  }

  async function subscribe(socket: any, locationId: string) {
    await (gateway as any).onMessage(
      socket,
      JSON.stringify({ type: 'guest-requests:subscribe', payload: { locationId } })
    );
  }

  it('pushes created and acknowledged to subscribers of that tenant + location only', async () => {
    const mine = connect({ tenantId: 't1', employeeId: 'e1', isGuest: false });
    const otherLocation = connect({ tenantId: 't1', employeeId: 'e2', isGuest: false });
    const otherTenant = connect({ tenantId: 't2', employeeId: 'e3', isGuest: false });
    const notSubscribed = connect({ tenantId: 't1', employeeId: 'e4', isGuest: false });
    await subscribe(mine, 'loc-1');
    await subscribe(otherLocation, 'loc-2');
    await subscribe(otherTenant, 'loc-1');

    guestEvents.emitCreated({ tenantId: 't1', request: view as any });
    guestEvents.emitAcknowledged({
      tenantId: 't1',
      request: { ...view, status: 'acknowledged' } as any,
    });

    const sent = mine.send.mock.calls.map((c: any[]) => JSON.parse(c[0]));
    expect(sent.map((m: any) => m.type)).toEqual([
      'guest-request:created',
      'guest-request:acknowledged',
    ]);
    expect(sent[0].payload).toMatchObject({ id: 'r1', tableLabel: 'Sto 4', type: 'request_bill' });
    expect(sent[0].payload).not.toHaveProperty('tenantId');
    expect(otherLocation.send).not.toHaveBeenCalled();
    expect(otherTenant.send).not.toHaveBeenCalled();
    expect(notSubscribed.send).not.toHaveBeenCalled();
  });

  it('ignores guest-requests:subscribe from a QR-guest socket', async () => {
    const guest = connect({ tenantId: 't1', employeeId: 'qr', isGuest: true });
    await subscribe(guest, 'loc-1');
    // The subscribe handler itself must refuse — the broadcast filter below is a
    // second layer, so asserting only on send() would hide a missing check here.
    expect((gateway as any).clients.get(guest).guestRequestsLocationId).toBeUndefined();
    guestEvents.emitCreated({ tenantId: 't1', request: view as any });
    expect(guest.send).not.toHaveBeenCalled();
  });

  it('never broadcasts to a guest socket even if it holds a subscription', () => {
    const guest = connect({
      tenantId: 't1',
      employeeId: 'qr',
      isGuest: true,
      guestRequestsLocationId: 'loc-1',
    });
    guestEvents.emitCreated({ tenantId: 't1', request: view as any });
    expect(guest.send).not.toHaveBeenCalled();
  });

  it('marks a socket authenticated with a guest token as a guest', async () => {
    const auth = (gateway as any).authTokenService;
    auth.verifyAccessToken.mockReturnValue({
      employeeId: 'qr',
      tenantId: 't1',
      tokenType: 'access',
      jti: 'j',
      guestTableId: 'tb-4',
    });
    const socket = fakeSocket();
    (gateway as any).pending.set(
      socket,
      setTimeout(() => undefined, 10_000)
    );
    await (gateway as any).onMessage(
      socket,
      JSON.stringify({ type: 'auth', payload: { token: 'guest-token' } })
    );
    expect((gateway as any).clients.get(socket)).toMatchObject({ isGuest: true });
  });
});
