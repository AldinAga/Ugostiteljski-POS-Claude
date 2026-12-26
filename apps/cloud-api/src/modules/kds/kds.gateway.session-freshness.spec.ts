import { KdsGateway } from './kds.gateway';
import { KdsEventsService } from './kds-events.service';
import { GuestRequestsEventsService } from '../guest-requests/guest-requests-events.service';

/**
 * /ws/kds does not go through JwtAuthGuard, so a staff access token has to be checked here against
 * the employee's last PIN, role or active-flag change; otherwise a token stolen before a reset
 * would still open the kitchen stream.
 */
function fakeSocket() {
  return { readyState: 1, send: jest.fn(), close: jest.fn(), on: jest.fn() } as any;
}

describe('KdsGateway refuses a token issued before the last credential change', () => {
  const build = (payload: any, stale: boolean) => {
    const sessions = { isStale: jest.fn(async (..._args: any[]) => stale) };
    const gateway = new KdsGateway(
      {
        verifyAccessToken: jest.fn(() => payload),
        verifyWsTicket: jest.fn(async () => null),
      } as any,
      {} as any,
      new KdsEventsService(),
      { identifyRequest: () => null, enforcementEnabled: false } as any,
      new GuestRequestsEventsService(),
      { canAccess: jest.fn(async () => true) } as any,
      { getForTenant: jest.fn(async () => ({ state: 'VALID', modules: new Set() })) } as any,
      undefined,
      sessions as any
    );
    gateway.onModuleInit();
    return { gateway, sessions };
  };
  const staff = { employeeId: 'e1', tenantId: 't1', tokenType: 'access', jti: 'j', iat: 100 };

  async function authFrame(gateway: KdsGateway) {
    const socket = fakeSocket();
    (gateway as any).pending.set(
      socket,
      setTimeout(() => undefined, 60_000)
    );
    await (gateway as any).onMessage(
      socket,
      JSON.stringify({ type: 'auth', payload: { token: 'x' } })
    );
    return socket;
  }

  it('auth frame: a stale staff token closes the socket with 1008 and registers nothing', async () => {
    const { gateway, sessions } = build(staff, true);
    const socket = await authFrame(gateway);
    expect(sessions.isStale).toHaveBeenCalledWith('t1', 'e1', 100);
    expect(socket.close).toHaveBeenCalledWith(1008, 'unauthorized');
    expect((gateway as any).clients.has(socket)).toBe(false);
  });

  it('auth frame: a fresh staff token is accepted', async () => {
    const { gateway } = build(staff, false);
    const socket = await authFrame(gateway);
    expect(socket.close).not.toHaveBeenCalled();
    expect((gateway as any).clients.has(socket)).toBe(true);
  });

  it('auth frame: a QR-guest token is not asked about (it carries no staff credentials)', async () => {
    const { gateway, sessions } = build({ ...staff, guestTableId: 'table-1' }, true);
    const socket = await authFrame(gateway);
    expect(sessions.isStale).not.toHaveBeenCalled();
    expect(socket.close).not.toHaveBeenCalled();
  });

  it('an open socket is closed on its next permission re-check once the session went stale', async () => {
    const { gateway, sessions } = build(staff, false);
    const socket = await authFrame(gateway);
    expect((gateway as any).clients.has(socket)).toBe(true);
    sessions.isStale.mockResolvedValue(true); // the PIN was reset after sign-in
    const state = (gateway as any).clients.get(socket);
    expect(state.tokenIat).toBe(100);
    await expect((gateway as any).checkPermission(state, 'orders.read', socket)).resolves.toBe(
      false
    );
    expect(socket.close).toHaveBeenCalledWith(1008, 'unauthorized');
    expect((gateway as any).clients.has(socket)).toBe(false);
  });

  it('a ticket socket (what kds-web and pos-web use) carries the ticket iat and is closed the same way', async () => {
    const sessions = { isStale: jest.fn(async (..._args: any[]) => false) };
    const ticket = { employeeId: 'e1', tenantId: 't1', tokenType: 'ws-ticket', jti: 'j', iat: 200 };
    const gateway = new KdsGateway(
      {
        verifyAccessToken: jest.fn(() => null),
        verifyWsTicket: jest.fn(async () => ticket),
      } as any,
      {} as any,
      new KdsEventsService(),
      { identifyRequest: () => null, enforcementEnabled: false } as any,
      new GuestRequestsEventsService(),
      { canAccess: jest.fn(async () => true) } as any,
      { getForTenant: jest.fn(async () => ({ state: 'VALID', modules: new Set() })) } as any,
      undefined,
      sessions as any
    );
    gateway.onModuleInit();
    const socket = await authFrame(gateway);
    const state = (gateway as any).clients.get(socket);
    expect(state.tokenIat).toBe(200);
    sessions.isStale.mockResolvedValue(true);
    await expect((gateway as any).checkPermission(state, 'orders.read', socket)).resolves.toBe(
      false
    );
    expect(sessions.isStale).toHaveBeenLastCalledWith('t1', 'e1', 200);
    expect(socket.close).toHaveBeenCalledWith(1008, 'unauthorized');
  });

  it("a stale socket's refusal does not overwrite a fresh socket's cached answer", async () => {
    const { gateway, sessions } = build(staff, false);
    const fresh = { tenantId: 't1', employeeId: 'e1', tokenIat: 300, isGuest: false };
    const old = { tenantId: 't1', employeeId: 'e1', tokenIat: 100, isGuest: false };
    await (gateway as any).checkPermission(fresh, 'orders.read');
    sessions.isStale.mockImplementation(async (_t: string, _e: string, iat: number) => iat < 300);
    await (gateway as any).checkPermission(old, 'orders.read', fakeSocket());
    const cache = (gateway as any).permissionCache as Map<string, { allowed: boolean }>;
    const answers = [...cache.entries()].filter(([k]) => k.includes('orders.read'));
    expect(answers).toHaveLength(2); // one entry per session, not one shared entry
    expect(answers.filter(([, v]) => v.allowed)).toHaveLength(1);
  });

  it('query mode: a stale staff token is refused at the handshake', async () => {
    const { gateway } = build(staff, true);
    const socket = fakeSocket();
    await gateway.handleConnection(socket, {
      url: '/ws/kds?token=x',
      headers: { host: 'localhost' },
    } as any);
    expect(socket.close).toHaveBeenCalledWith(1008, 'unauthorized');
    expect((gateway as any).clients.has(socket)).toBe(false);
  });
});
