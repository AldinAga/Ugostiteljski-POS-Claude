import { KdsGateway } from './kds.gateway';
import { KdsEventsService } from './kds-events.service';
import { GuestRequestsEventsService } from '../guest-requests/guest-requests-events.service';

/**
 * /ws/kds subscriptions need the permission of the REST route they mirror,
 * resolved by RbacService exactly as PermissionGuard does. A socket that is
 * authenticated but lacks it is ignored: no subscription state, no pushes.
 *
 * The grant table is the oracle, stated here: a waiter holds orders.read (the
 * POS till streams) but not kds.orders.view; a kitchen login the reverse.
 */
const GRANTS: Record<string, string[]> = {
  waiter: ['orders.read'],
  kitchen: ['kds.orders.view'],
};

function fakeSocket() {
  return { readyState: 1, send: jest.fn(), close: jest.fn(), on: jest.fn() } as any;
}

describe('KdsGateway subscription permissions', () => {
  let gateway: KdsGateway;
  let kdsEvents: KdsEventsService;
  let guestEvents: GuestRequestsEventsService;
  let getBoard: jest.Mock;
  let canAccess: jest.Mock;

  beforeEach(() => {
    kdsEvents = new KdsEventsService();
    guestEvents = new GuestRequestsEventsService();
    getBoard = jest.fn(async () => ({ tickets: [] }));
    canAccess = jest.fn(async (tenantId: string, employeeId: string, key: string) =>
      tenantId === 't1' ? (GRANTS[employeeId] ?? []).includes(key) : false
    );
    gateway = new KdsGateway(
      { verifyAccessToken: jest.fn(), verifyWsTicket: jest.fn() } as any,
      { getBoard } as any,
      kdsEvents,
      {} as any,
      guestEvents,
      { canAccess } as any,
      { getForTenant: jest.fn(async () => ({ state: 'VALID', modules: new Set() })) } as any
    );
    gateway.onModuleInit();
  });

  function connect(employeeId: string) {
    const socket = fakeSocket();
    (gateway as any).clients.set(socket, { tenantId: 't1', employeeId, isGuest: false });
    return socket;
  }

  const send = (socket: any, type: string, payload: unknown = {}) =>
    (gateway as any).onMessage(socket, JSON.stringify({ type, payload }));
  const state = (socket: any) => (gateway as any).clients.get(socket);

  it('kitchen login gets a board snapshot on board:subscribe', async () => {
    const kitchen = connect('kitchen');
    await send(kitchen, 'board:subscribe', { locationId: 'loc-1', stationId: 'st-1' });
    expect(canAccess).toHaveBeenCalledWith('t1', 'kitchen', 'kds.orders.view');
    expect(state(kitchen).stationId).toBe('st-1');
    expect(getBoard).toHaveBeenCalledTimes(1);
    expect(JSON.parse(kitchen.send.mock.calls[0][0]).type).toBe('board:sync');
  });

  it('waiter board:subscribe and board:snapshot:request are ignored', async () => {
    const waiter = connect('waiter');
    await send(waiter, 'board:subscribe', { locationId: 'loc-1', stationId: 'st-1' });
    await send(waiter, 'board:snapshot:request');
    expect(state(waiter).stationId).toBeUndefined();
    expect(getBoard).not.toHaveBeenCalled();
    expect(waiter.send).not.toHaveBeenCalled();
  });

  it('waiter hears order:ready after order-ready:subscribe; kitchen-only login does not', async () => {
    const waiter = connect('waiter');
    const kitchen = connect('kitchen');
    await send(waiter, 'order-ready:subscribe', { locationId: 'loc-1' });
    await send(kitchen, 'order-ready:subscribe', { locationId: 'loc-1' });
    expect(state(kitchen).orderReadyLocationId).toBeUndefined();

    kdsEvents.emitOrderReady({
      tenantId: 't1',
      locationId: 'loc-1',
      orderId: 'o1',
      orderNumber: 7,
      tableId: 'tb1',
      tableDisplayName: 'Sto 1',
    } as any);

    expect(JSON.parse(waiter.send.mock.calls[0][0]).type).toBe('order:ready');
    expect(kitchen.send).not.toHaveBeenCalled();
  });

  it('guest-requests:subscribe needs orders.read', async () => {
    const waiter = connect('waiter');
    const kitchen = connect('kitchen');
    await send(waiter, 'guest-requests:subscribe', { locationId: 'loc-1' });
    await send(kitchen, 'guest-requests:subscribe', { locationId: 'loc-1' });
    expect(canAccess).toHaveBeenCalledWith('t1', 'kitchen', 'orders.read');
    expect(state(waiter).guestRequestsLocationId).toBe('loc-1');
    expect(state(kitchen).guestRequestsLocationId).toBeUndefined();
  });

  it('revoking orders.read stops order:ready pushes within the 30 s cache window', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const waiter = connect('waiter');
      await send(waiter, 'order-ready:subscribe', { locationId: 'loc-1' });
      const ready = {
        tenantId: 't1',
        locationId: 'loc-1',
        orderId: 'o1',
        orderNumber: 7,
        tableId: 'tb1',
        tableDisplayName: 'Sto 1',
      } as any;

      kdsEvents.emitOrderReady(ready);
      expect(waiter.send).toHaveBeenCalledTimes(1);

      // The owner removes orders.read from the waiter's role.
      GRANTS.waiter = [];
      now.mockReturnValue(1_000_000 + 29_000);
      kdsEvents.emitOrderReady(ready); // still inside the cache window
      expect(waiter.send).toHaveBeenCalledTimes(2);

      now.mockReturnValue(1_000_000 + 31_000);
      kdsEvents.emitOrderReady(ready);
      await new Promise((resolve) => setImmediate(resolve));
      expect(waiter.send).toHaveBeenCalledTimes(2);
      expect(state(waiter).orderReadyLocationId).toBeUndefined();

      kdsEvents.emitOrderReady(ready); // subscription dropped: not even re-checked
      await new Promise((resolve) => setImmediate(resolve));
      expect(waiter.send).toHaveBeenCalledTimes(2);
    } finally {
      GRANTS.waiter = ['orders.read'];
      now.mockRestore();
    }
  });

  it('an employee with no grants is refused every subscription', async () => {
    const nobody = connect('nobody');
    await send(nobody, 'board:subscribe', { locationId: 'loc-1', stationId: 'st-1' });
    await send(nobody, 'order-ready:subscribe', { locationId: 'loc-1' });
    await send(nobody, 'guest-requests:subscribe', { locationId: 'loc-1' });
    expect(state(nobody)).toEqual({ tenantId: 't1', employeeId: 'nobody', isGuest: false });
    expect(canAccess).toHaveBeenCalledTimes(3);
  });
});
