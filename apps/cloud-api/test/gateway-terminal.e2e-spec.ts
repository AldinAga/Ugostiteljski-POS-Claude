/**
 * Gateway terminals, end to end through the REAL global guard chain, in the order app.module.ts
 * registers it: GatewayTerminalGuard, TerminalAwareThrottlerGuard, ProxyIdentityGuard,
 * JwtAuthGuard, TenancyGuard, PermissionGuard. Only the data sources are doubles: devices live in
 * an in-memory table that EVALUATES the guard's WHERE (test/helpers/fake-devices-db.ts), so a
 * predicate deleted from the guard fails a test here instead of passing vacuously; KdsService
 * records what the controller hands it; RbacService answers from a table.
 */
import { Controller, Get, INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule, JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { Throttle, ThrottlerModule } from '@nestjs/throttler';
import { createHash, randomUUID } from 'node:crypto';
import * as http from 'node:http';
import { CsrfService, GatewayTerminalGuard, ProxyIdentityGuard } from '../src/common/auth';
import { ProxyIdentityService } from '../src/common/auth/proxy-identity.service';
import { SessionCookieService } from '../src/common/auth/session-cookie.service';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { PermissionGuard } from '../src/common/guards/permission.guard';
import { AllowKdsTerminal, RequirePermission } from '../src/common/guards/permissions.decorator';
import { POS_SESSION_COOKIE } from '../src/common/auth/session-auth.constants';
import { TenancyGuard } from '../src/common/guards/tenancy.guard';
import { TerminalAwareThrottlerGuard } from '../src/common/guards/terminal-aware-throttler.guard';
import { AuthController } from '../src/modules/auth/auth.controller';
import { AuthTokenService } from '../src/modules/auth/auth-token.service';
import { EmployeeService } from '../src/modules/auth/employee.service';
import { EmployeeAssertionService } from '../src/modules/auth/employee-assertion.service';
import { LoginDiscoveryService } from '../src/modules/auth/login-discovery.service';
import { TurnstileService } from '../src/modules/platform/turnstile.service';
import { RbacService } from '../src/modules/auth/rbac.service';
import { WsTicketStore } from '../src/modules/auth/ws-ticket.store';
import { MetricsService } from '../src/modules/metrics/metrics.service';
import { KdsController } from '../src/modules/kds/kds.controller';
import { KdsEventsService } from '../src/modules/kds/kds-events.service';
import { KdsGateway } from '../src/modules/kds/kds.gateway';
import { KdsService } from '../src/modules/kds/kds.service';
import { GuestRequestsEventsService } from '../src/modules/guest-requests/guest-requests-events.service';
import { FakeDevicesDb, FakeDeviceRow } from './helpers/fake-devices-db';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const JWT_SECRET = 'gateway-terminal-e2e-secret';

@Controller('probe')
class ProbeController {
  /** A 5-a-minute route that a kitchen screen is allowed to call (Finding 15). */
  @Get('limited')
  @AllowKdsTerminal()
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  limited() {
    return { ok: true };
  }

  /** Names no permission and is NOT opted in: a kitchen screen must be refused here. */
  @Get('open')
  open() {
    return { ok: true };
  }

  /** A till route: an employee permission outside the kitchen screen's fixed set. */
  @Get('till')
  @RequirePermission('orders.view')
  till() {
    return { ok: true };
  }
}

interface World {
  app: INestApplication;
  db: FakeDevicesDb;
  tokens: AuthTokenService;
  jwt: JwtService;
  kds: { getBoard: jest.Mock; bumpItem: jest.Mock; createStation: jest.Mock };
  rbac: { canAccess: jest.Mock };
  gateway: FakeDeviceRow;
  credential: string;
  kdsT1: FakeDeviceRow;
  kdsT2: FakeDeviceRow;
  posT: FakeDeviceRow;
  gatewayHeaders(terminal: FakeDeviceRow, extra?: Record<string, string>): Record<string, string>;
}

function device(over: Partial<FakeDeviceRow> & Pick<FakeDeviceRow, 'deviceType'>): FakeDeviceRow {
  return {
    id: randomUUID(),
    tenantId: 'tenant-1',
    locationId: 'loc-1',
    status: 'active',
    credentialHash: null,
    parentDeviceId: null,
    kitchenStationId: null,
    ...over,
  };
}

async function buildWorld(): Promise<World> {
  const db = new FakeDevicesDb();
  const credential = 'gw-credential';
  const gateway = device({ deviceType: 'site_gateway', credentialHash: sha(credential) });
  const kdsT1 = device({ deviceType: 'kds', parentDeviceId: gateway.id });
  const kdsT2 = device({ deviceType: 'kds', parentDeviceId: gateway.id });
  const posT = device({ deviceType: 'pos', parentDeviceId: gateway.id });
  db.rows.push(gateway, kdsT1, kdsT2, posT);

  const kds = {
    // The board a location has: one ticket per location, so a leak across locations is visible.
    getBoard: jest.fn(async (p: { locationId: string }) => ({
      tickets: [`ticket-of-${p.locationId}`],
    })),
    bumpItem: jest.fn(async () => ({ ok: true })),
    createStation: jest.fn(async () => ({ id: 'created' })),
  };
  const rbac = { canAccess: jest.fn(async () => true) };

  const moduleRef = await Test.createTestingModule({
    imports: [
      JwtModule.register({ secret: JWT_SECRET }),
      ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 100 }]),
    ],
    controllers: [KdsController, AuthController, ProbeController],
    providers: [
      { provide: 'DRIZZLE_DB', useValue: db },
      { provide: ConfigService, useValue: new ConfigService({ appEnv: 'test' }) },
      ProxyIdentityService,
      SessionCookieService,
      CsrfService,
      WsTicketStore,
      AuthTokenService,
      { provide: MetricsService, useValue: { recordAuthFailure: jest.fn() } },
      { provide: RbacService, useValue: rbac },
      { provide: KdsService, useValue: kds },
      // AuthController collaborators this spec never reaches.
      { provide: EmployeeService, useValue: {} },
      { provide: TurnstileService, useValue: {} },
      { provide: EmployeeAssertionService, useValue: {} },
      { provide: LoginDiscoveryService, useValue: {} },
      // The same order as app.module.ts.
      { provide: APP_GUARD, useClass: GatewayTerminalGuard },
      { provide: APP_GUARD, useClass: TerminalAwareThrottlerGuard },
      { provide: APP_GUARD, useClass: ProxyIdentityGuard },
      { provide: APP_GUARD, useClass: JwtAuthGuard },
      { provide: APP_GUARD, useClass: TenancyGuard },
      { provide: APP_GUARD, useClass: PermissionGuard },
    ],
  }).compile();

  const app = moduleRef.createNestApplication();
  await app.init();
  await app.listen(0);

  return {
    app,
    db,
    tokens: moduleRef.get(AuthTokenService),
    jwt: moduleRef.get(JwtService),
    kds,
    rbac,
    gateway,
    credential,
    kdsT1,
    kdsT2,
    posT,
    gatewayHeaders: (terminal, extra = {}) => ({
      'x-device-id': gateway.id,
      'x-device-credential': credential,
      'x-terminal-id': terminal.id,
      ...extra,
    }),
  };
}

function call(
  app: INestApplication,
  method: string,
  path: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: any }> {
  const address = app.getHttpServer().address();
  const port = typeof address === 'object' && address ? address.port : 3000;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: { 'content-type': 'application/json', ...headers },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () => {
          let body: any = raw;
          try {
            body = raw ? JSON.parse(raw) : undefined;
          } catch {
            /* plain text */
          }
          resolve({ status: res.statusCode ?? 0, body });
        });
      }
    );
    req.on('error', reject);
    req.end(method === 'GET' ? undefined : '{}');
  });
}

/** Stands in for isKdsTerminalActive's SQL: active only while both fake rows are active. */
function liveDb(w: World, terminal: FakeDeviceRow) {
  return {
    execute: jest.fn(async () => ({
      rows:
        terminal.status === 'active' && w.gateway.status === 'active' ? [{ id: terminal.id }] : [],
    })),
  };
}

async function connectKitchenSocket(w: World, terminal: FakeDeviceRow, getBoard: jest.Mock) {
  const issued = await call(w.app, 'POST', '/auth/ws-ticket', w.gatewayHeaders(terminal));
  const gateway = new KdsGateway(
    w.tokens,
    { getBoard } as any,
    new KdsEventsService(),
    new ProxyIdentityService(new ConfigService({})),
    new GuestRequestsEventsService(),
    w.rbac as any,
    { getForTenant: jest.fn(async () => ({ state: 'VALID', modules: new Set() })) } as any,
    liveDb(w, terminal)
  );
  const socket: any = { readyState: 1, send: jest.fn(), close: jest.fn(), on: jest.fn() };
  await gateway.handleConnection(socket, {
    headers: {},
    url: `/ws/kds?token=${encodeURIComponent(issued.body.ticket)}`,
  } as any);
  const send = (type: string, payload: unknown = {}) =>
    (gateway as any).onMessage(socket, JSON.stringify({ type, payload }));
  return { gateway, socket, send };
}

describe('gateway terminals (e2e through the global guard chain)', () => {
  let w: World;

  beforeEach(async () => {
    w = await buildWorld();
  });
  afterEach(async () => {
    await w.app.close();
  });

  describe('kitchen screen (kds terminal)', () => {
    it("kds terminal reads only its gateway's location board", async () => {
      const own = await call(
        w.app,
        'GET',
        '/kds/board?locationId=loc-1&stationId=s1',
        w.gatewayHeaders(w.kdsT1)
      );
      expect(own.status).toBe(200);
      expect(own.body).toEqual({ tickets: ['ticket-of-loc-1'] });

      // A distinguishing fixture: loc-2 has its own ticket, and asking for it must not return it.
      const other = await call(
        w.app,
        'GET',
        '/kds/board?locationId=loc-2&stationId=s1',
        w.gatewayHeaders(w.kdsT1)
      );
      expect(other.status).toBe(200);
      expect(other.body).toEqual({ tickets: ['ticket-of-loc-1'] });
      expect(w.kds.getBoard).toHaveBeenLastCalledWith(
        expect.objectContaining({ locationId: 'loc-1', tenantId: 'tenant-1' })
      );
    });

    it('takes the tenant from the stored terminal, never from a header', async () => {
      const res = await call(
        w.app,
        'GET',
        '/kds/board?locationId=loc-1&stationId=s1',
        w.gatewayHeaders(w.kdsT1, { 'x-tenant-id': 'tenant-2' })
      );
      expect(res.status).toBe(403);
      expect(w.kds.getBoard).not.toHaveBeenCalled();
    });

    it('kds terminal cannot manage stations', async () => {
      const res = await call(w.app, 'POST', '/kds/stations', w.gatewayHeaders(w.kdsT1));
      expect(res.status).toBe(403);
      expect(w.kds.createStation).not.toHaveBeenCalled();
      // The permission service was never asked: the fixed set decided, not a role lookup.
      expect(w.rbac.canAccess).not.toHaveBeenCalled();
    });

    it('may bump, scoped to its own location', async () => {
      const res = await call(w.app, 'PATCH', '/kds/items/i1/bump', w.gatewayHeaders(w.kdsT1));
      expect(res.status).toBe(200);
      expect(w.kds.bumpItem).toHaveBeenCalledWith('i1', expect.anything(), 'tenant-1', {
        locationId: 'loc-1',
      });
    });

    it('is refused on a route that names no permission and did not opt in', async () => {
      const res = await call(w.app, 'GET', '/probe/open', w.gatewayHeaders(w.kdsT1));
      expect(res.status).toBe(403);
    });

    it('without x-terminal-id the same request is the unchanged 401 (no JWT)', async () => {
      const res = await call(w.app, 'GET', '/kds/board?locationId=loc-1&stationId=s1', {
        'x-device-id': w.gateway.id,
        'x-device-credential': w.credential,
      });
      expect(res.status).toBe(401);
    });
  });

  describe('a kitchen screen added by a 6-digit code while offline, then linked', () => {
    // The row exactly as DeviceService.recordGatewayHeartbeat inserts it for an offline-paired
    // terminal: no credential of its own, no station, the gateway's location, paired_offline.
    function offlineLinkedKitchen(): FakeDeviceRow {
      const row = device({
        deviceType: 'kds',
        parentDeviceId: w.gateway.id,
        locationId: w.gateway.locationId,
        credentialHash: null,
        kitchenStationId: null,
        pairedOffline: true,
        name: 'KDS',
      });
      w.db.rows.push(row);
      return row;
    }

    it('reads its board like a code-paired one', async () => {
      const kitchen = offlineLinkedKitchen();
      const res = await call(
        w.app,
        'GET',
        '/kds/board?locationId=loc-1&stationId=s1',
        w.gatewayHeaders(kitchen)
      );
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ tickets: ['ticket-of-loc-1'] });
    });

    it('gets its socket ticket like a code-paired one', async () => {
      const kitchen = offlineLinkedKitchen();
      const issued = await call(w.app, 'POST', '/auth/ws-ticket', w.gatewayHeaders(kitchen));
      expect(issued.status).toBe(200);
    });
  });

  describe("the staging 403s: a till's session presented as the kitchen screen", () => {
    // On staging the till and the kitchen screen shared their credential keys in one browser,
    // so after the kitchen screen paired the TILL's requests carried the kitchen screen's
    // identity. The cloud then reads the kitchen session cookie (none), not the till's, and holds
    // the caller to the kitchen screen's fixed permissions: every till route is a 403. That is the
    // right answer for that identity; the fix is that the till no longer presents it.
    it('is refused on a till route, while the same session as the till is let through', async () => {
      const token = w.tokens.issueAccessToken('emp-1', 'tenant-1').token;
      const cookie = { cookie: `${POS_SESSION_COOKIE}=${token}` };

      const asKitchen = await call(w.app, 'GET', '/probe/till', w.gatewayHeaders(w.kdsT1, cookie));
      expect(asKitchen.status).toBe(403);

      const asTill = await call(w.app, 'GET', '/probe/till', w.gatewayHeaders(w.posT, cookie));
      expect(asTill.status).toBe(200);
      expect(w.rbac.canAccess).toHaveBeenCalledWith('tenant-1', 'emp-1', 'orders.view');
    });
  });

  describe('ws-ticket', () => {
    it("a ws-ticket issued to a kds terminal carries its location, and the socket refuses another location's board", async () => {
      const issued = await call(w.app, 'POST', '/auth/ws-ticket', w.gatewayHeaders(w.kdsT1));
      expect(issued.status).toBe(200);
      expect(w.jwt.decode(issued.body.ticket)).toMatchObject({
        tenantId: 'tenant-1',
        tokenType: 'ws-ticket',
        kdsTerminal: { terminalId: w.kdsT1.id, locationId: 'loc-1' },
      });

      const getBoard = jest.fn(async (p: { locationId: string }) => ({ at: p.locationId }));
      const gateway = new KdsGateway(
        w.tokens,
        { getBoard } as any,
        new KdsEventsService(),
        new ProxyIdentityService(new ConfigService({})),
        new GuestRequestsEventsService(),
        w.rbac as any,
        { getForTenant: jest.fn(async () => ({ state: 'VALID', modules: new Set() })) } as any,
        liveDb(w, w.kdsT1)
      );
      const socket: any = { readyState: 1, send: jest.fn(), close: jest.fn(), on: jest.fn() };
      await gateway.handleConnection(socket, {
        headers: {},
        url: `/ws/kds?token=${encodeURIComponent(issued.body.ticket)}`,
      } as any);
      expect(socket.close).not.toHaveBeenCalled();
      expect(gateway.clientCount).toBe(1);

      const send = (type: string, payload: unknown) =>
        (gateway as any).onMessage(socket, JSON.stringify({ type, payload }));

      await send('board:subscribe', { locationId: 'loc-2', stationId: 's1' });
      expect(getBoard).not.toHaveBeenCalled();
      expect(socket.send).not.toHaveBeenCalled();

      await send('board:subscribe', { locationId: 'loc-1', stationId: 's1' });
      expect(getBoard).toHaveBeenCalledWith({
        locationId: 'loc-1',
        stationId: 's1',
        tenantId: 'tenant-1',
      });
      expect(JSON.parse(socket.send.mock.calls[0][0])).toEqual({
        type: 'board:sync',
        payload: { at: 'loc-1' },
      });

      // The till streams are outside a kitchen screen's fixed set.
      await send('order-ready:subscribe', { locationId: 'loc-1' });
      await send('guest-requests:subscribe', { locationId: 'loc-1' });
      const state = [...(gateway as any).clients.values()][0];
      expect(state.orderReadyLocationId).toBeUndefined();
      expect(state.guestRequestsLocationId).toBeUndefined();
      expect(w.rbac.canAccess).not.toHaveBeenCalled();
    });

    it('a kitchen socket is closed 1008 once its terminal is revoked, on the next frame', async () => {
      const getBoard = jest.fn(async () => ({ tickets: [] }));
      const { gateway, socket, send } = await connectKitchenSocket(w, w.kdsT1, getBoard);
      await send('board:subscribe', { locationId: 'loc-1', stationId: 's1' });
      expect(getBoard).toHaveBeenCalledTimes(1);
      expect(socket.close).not.toHaveBeenCalled();

      w.kdsT1.status = 'revoked';
      await send('board:snapshot:request');

      expect(socket.close).toHaveBeenCalledWith(1008, 'unauthorized');
      expect(gateway.clientCount).toBe(0);
      expect(getBoard).toHaveBeenCalledTimes(1);
    });

    it('a kitchen socket is closed by the 30 s broadcast re-check when its gateway is revoked', async () => {
      const getBoard = jest.fn(async () => ({ tickets: [] }));
      const { gateway, socket, send } = await connectKitchenSocket(w, w.kdsT1, getBoard);
      await send('board:subscribe', { locationId: 'loc-1', stationId: 's1' });
      const event = { tenantId: 'tenant-1', locationId: 'loc-1', stationId: 's1' };

      // Within the cache window a push still goes out and nothing is closed.
      await gateway.broadcastBoardChanged(event);
      expect(socket.close).not.toHaveBeenCalled();

      w.gateway.status = 'revoked';
      const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000);
      try {
        await gateway.broadcastBoardChanged(event);
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        now.mockRestore();
      }

      expect(socket.close).toHaveBeenCalledWith(1008, 'unauthorized');
      expect(gateway.clientCount).toBe(0);
    });

    it('a ticket is single use', async () => {
      const issued = await call(w.app, 'POST', '/auth/ws-ticket', w.gatewayHeaders(w.kdsT1));
      await expect(w.tokens.verifyWsTicket(issued.body.ticket)).resolves.toMatchObject({
        kdsTerminal: { locationId: 'loc-1' },
      });
      await expect(w.tokens.verifyWsTicket(issued.body.ticket)).resolves.toBeNull();
    });

    it('a pos terminal with no employee gets no ticket', async () => {
      const res = await call(w.app, 'POST', '/auth/ws-ticket', w.gatewayHeaders(w.posT));
      expect(res.status).toBe(401);
    });
  });

  describe('till (pos terminal)', () => {
    it('pos terminal with an employee of another tenant is 401', async () => {
      const foreign = w.tokens.issueAccessToken('emp-9', 'tenant-2').token;
      const res = await call(
        w.app,
        'GET',
        '/kds/board?locationId=loc-1&stationId=s1',
        w.gatewayHeaders(w.posT, { authorization: `Bearer ${foreign}` })
      );
      expect(res.status).toBe(401);
      expect(w.kds.getBoard).not.toHaveBeenCalled();
    });

    it('pos terminal with an employee of its own tenant is let through, scoped to its location', async () => {
      const own = w.tokens.issueAccessToken('emp-1', 'tenant-1').token;
      const res = await call(
        w.app,
        'GET',
        '/kds/board?locationId=loc-2&stationId=s1',
        w.gatewayHeaders(w.posT, { authorization: `Bearer ${own}` })
      );
      expect(res.status).toBe(200);
      expect(w.kds.getBoard).toHaveBeenCalledWith(
        expect.objectContaining({ locationId: 'loc-1', tenantId: 'tenant-1' })
      );
      expect(w.rbac.canAccess).toHaveBeenCalledWith('tenant-1', 'emp-1', 'kds.orders.view');
    });

    it('pos terminal without an employee is 401', async () => {
      const res = await call(
        w.app,
        'GET',
        '/kds/board?locationId=loc-1&stationId=s1',
        w.gatewayHeaders(w.posT)
      );
      expect(res.status).toBe(401);
    });
  });

  describe('who counts as a terminal', () => {
    it('terminal of a revoked gateway is 401', async () => {
      w.gateway.status = 'revoked';
      const res = await call(
        w.app,
        'GET',
        '/kds/board?locationId=loc-1&stationId=s1',
        w.gatewayHeaders(w.kdsT1)
      );
      expect(res.status).toBe(401);
    });

    it('a revoked terminal is 401', async () => {
      w.kdsT1.status = 'revoked';
      const res = await call(
        w.app,
        'GET',
        '/kds/board?locationId=loc-1&stationId=s1',
        w.gatewayHeaders(w.kdsT1)
      );
      expect(res.status).toBe(401);
    });

    it('a terminal id that is not a child of the presenting gateway is 401', async () => {
      const otherGateway = device({ deviceType: 'site_gateway', credentialHash: sha('other') });
      const theirs = device({ deviceType: 'kds', parentDeviceId: otherGateway.id });
      w.db.rows.push(otherGateway, theirs);
      const res = await call(w.app, 'GET', '/kds/board?locationId=loc-1&stationId=s1', {
        'x-device-id': w.gateway.id,
        'x-device-credential': w.credential,
        'x-terminal-id': theirs.id,
      });
      expect(res.status).toBe(401);
      expect(w.kds.getBoard).not.toHaveBeenCalled();
    });

    it('a child of the gateway owned by another tenant is 401', async () => {
      const foreign = device({
        deviceType: 'kds',
        parentDeviceId: w.gateway.id,
        tenantId: 'tenant-2',
      });
      w.db.rows.push(foreign);
      const res = await call(
        w.app,
        'GET',
        '/kds/board?locationId=loc-1&stationId=s1',
        w.gatewayHeaders(foreign)
      );
      expect(res.status).toBe(401);
    });
  });

  describe('rate limits', () => {
    it('two terminals of one gateway have separate rate-limit buckets', async () => {
      for (let i = 0; i < 5; i++) {
        const ok = await call(w.app, 'GET', '/probe/limited', w.gatewayHeaders(w.kdsT1));
        expect(ok.status).toBe(200);
      }
      const sixth = await call(w.app, 'GET', '/probe/limited', w.gatewayHeaders(w.kdsT1));
      expect(sixth.status).toBe(429);

      // Same address, same route, a different terminal: its own bucket.
      const other = await call(w.app, 'GET', '/probe/limited', w.gatewayHeaders(w.kdsT2));
      expect(other.status).toBe(200);
    });

    it('a revoked terminal that keeps polling does not block a valid sibling behind the same gateway', async () => {
      w.kdsT1.status = 'revoked';
      for (let i = 0; i < 20; i++) {
        const res = await call(w.app, 'GET', '/probe/limited', w.gatewayHeaders(w.kdsT1));
        expect(res.status).toBe(401);
      }
      expect((await call(w.app, 'GET', '/probe/limited', w.gatewayHeaders(w.kdsT1))).status).toBe(
        429
      );

      const sibling = await call(w.app, 'GET', '/probe/limited', w.gatewayHeaders(w.kdsT2));
      expect(sibling.status).toBe(200);
      const till = await call(w.app, 'GET', '/kds/board?locationId=loc-1&stationId=s1', {
        ...w.gatewayHeaders(w.posT),
        authorization: `Bearer ${w.tokens.issueAccessToken('emp-1', 'tenant-1').token}`,
      });
      expect(till.status).toBe(200);
    });

    it('twenty failed terminal authentications from one IP answer 429 without a database lookup', async () => {
      const bad = { ...w.gatewayHeaders(w.kdsT1), 'x-device-credential': 'wrong' };
      for (let i = 0; i < 20; i++) {
        const res = await call(w.app, 'GET', '/probe/limited', bad);
        expect(res.status).toBe(401);
      }
      const lookups = w.db.selects;

      const refused = await call(w.app, 'GET', '/probe/limited', bad);
      expect(refused.status).toBe(429);
      // Even the genuine, valid terminal is held off from that address, and nothing is queried.
      const genuine = await call(w.app, 'GET', '/probe/limited', w.gatewayHeaders(w.kdsT1));
      expect(genuine.status).toBe(429);
      expect(w.db.selects).toBe(lookups);
    });
  });
});
