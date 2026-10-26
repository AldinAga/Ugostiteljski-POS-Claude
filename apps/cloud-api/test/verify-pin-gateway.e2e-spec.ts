/**
 * PIN-only login on a paired till, and the kitchen screen's manager PIN, end to end through the
 * REAL global guard chain (same order as app.module.ts) and the REAL EmployeeController and
 * PinAttemptLimiter. Doubles: devices (a table that evaluates the guard's WHERE), the employee
 * lookup (a table keyed by tenant AND pin, so a lookup that ignored the tenant would find the
 * wrong person), RBAC (a table), audit.
 *
 * Owner decision: 10 wrong PINs lock ONE terminal. There is no restaurant-wide lock.
 */
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import { ThrottlerModule } from '@nestjs/throttler';
import { createHash, randomUUID } from 'node:crypto';
import * as http from 'node:http';
import { CsrfService, GatewayTerminalGuard, ProxyIdentityGuard } from '../src/common/auth';
import { ProxyIdentityService } from '../src/common/auth/proxy-identity.service';
import { SessionCookieService } from '../src/common/auth/session-cookie.service';
import { JwtAuthGuard } from '../src/common/guards/jwt-auth.guard';
import { PermissionGuard } from '../src/common/guards/permission.guard';
import { TenancyGuard } from '../src/common/guards/tenancy.guard';
import { TerminalAwareThrottlerGuard } from '../src/common/guards/terminal-aware-throttler.guard';
import { AuthTokenService } from '../src/modules/auth/auth-token.service';
import { EmployeeController } from '../src/modules/auth/employee.controller';
import { EmployeeService } from '../src/modules/auth/employee.service';
import { PinAttemptLimiter } from '../src/modules/auth/pin-attempt-limiter';
import { RbacService } from '../src/modules/auth/rbac.service';
import { AuditService } from '../src/modules/audit/audit.service';
import { MetricsService } from '../src/modules/metrics/metrics.service';
import { FakeDevicesDb, FakeDeviceRow } from './helpers/fake-devices-db';

const sha = (v: string) => createHash('sha256').update(v).digest('hex');

interface FakeEmployee {
  id: string;
  tenantId: string;
  pin: string;
  /** null = a legacy PIN: it has a hash but no lookup digest, so it cannot be found by PIN. */
  pinLookup: string | null;
  locationId: string | null;
  manager: boolean;
}

function device(over: Partial<FakeDeviceRow> & Pick<FakeDeviceRow, 'deviceType'>): FakeDeviceRow {
  return {
    id: randomUUID(),
    tenantId: 'tenant-A',
    locationId: 'loc-1',
    status: 'active',
    credentialHash: null,
    parentDeviceId: null,
    kitchenStationId: null,
    ...over,
  };
}

interface World {
  app: INestApplication;
  clock: { now: number };
  findByPin: jest.Mock;
  canAccess: jest.Mock;
  employees: FakeEmployee[];
  config: Record<string, unknown>;
  headers(terminal: FakeDeviceRow): Record<string, string>;
  pos1: FakeDeviceRow;
  pos2: FakeDeviceRow;
  kds: FakeDeviceRow;
  kds2: FakeDeviceRow;
  /** Paired an hour ago: they share the gateway's new-terminal budget. */
  new1: FakeDeviceRow;
  new2: FakeDeviceRow;
  new3: FakeDeviceRow;
}

async function buildWorld(opts: { throttle?: boolean; legacy?: boolean } = {}): Promise<World> {
  const db = new FakeDevicesDb();
  const credential = 'gw-credential';
  const gateway = device({ deviceType: 'site_gateway', credentialHash: sha(credential) });
  const pos1 = device({ deviceType: 'pos', parentDeviceId: gateway.id });
  const pos2 = device({ deviceType: 'pos', parentDeviceId: gateway.id });
  const kds = device({ deviceType: 'kds', parentDeviceId: gateway.id });
  const kds2 = device({ deviceType: 'kds', parentDeviceId: gateway.id });
  const clock = { now: 1_000_000_000 };
  // The other rows carry no createdAt: an old terminal, outside the new-terminal budget.
  const hourAgo = new Date(clock.now - 3600_000);
  const new1 = device({ deviceType: 'pos', parentDeviceId: gateway.id, createdAt: hourAgo });
  const new2 = device({ deviceType: 'pos', parentDeviceId: gateway.id, createdAt: hourAgo });
  const new3 = device({ deviceType: 'pos', parentDeviceId: gateway.id, createdAt: hourAgo });
  db.rows.push(gateway, pos1, pos2, kds, kds2, new1, new2, new3);

  const employees: FakeEmployee[] = [
    {
      id: 'cashier-A',
      tenantId: 'tenant-A',
      pin: '1234',
      pinLookup: 'x',
      locationId: null,
      manager: false,
    },
    {
      id: 'manager-A',
      tenantId: 'tenant-A',
      pin: '9999',
      pinLookup: 'x',
      locationId: null,
      manager: true,
    },
    {
      id: 'cashier-B',
      tenantId: 'tenant-B',
      pin: '1234',
      pinLookup: 'x',
      locationId: null,
      manager: false,
    },
    {
      id: 'other-loc-A',
      tenantId: 'tenant-A',
      pin: '2222',
      pinLookup: 'x',
      locationId: 'loc-2',
      manager: false,
    },
    {
      id: 'legacy-A',
      tenantId: 'tenant-A',
      pin: '3333',
      pinLookup: null,
      locationId: null,
      manager: false,
    },
  ];
  // Mirrors findByPin's contract: tenant-scoped, and only an employee with a lookup digest.
  const findByPin = jest.fn(async (tenantId: string, pin: string) => {
    const row = employees.find(
      (e) => e.tenantId === tenantId && e.pin === pin && e.pinLookup !== null
    );
    return row
      ? { id: row.id, tenantId: row.tenantId, locationId: row.locationId, pinLookup: row.pinLookup }
      : null;
  });
  const canAccess = jest.fn(async (tenantId: string, employeeId: string, key: string) =>
    employees.some(
      (e) =>
        e.tenantId === tenantId && e.id === employeeId && e.manager && key === 'settings.manage'
    )
  );
  const config: Record<string, unknown> = {
    appEnv: 'test',
    auth: { legacyPinLoginEnabled: opts.legacy ?? false },
  };

  const moduleRef = await Test.createTestingModule({
    imports: [
      JwtModule.register({ secret: 'verify-pin-e2e-secret' }),
      ThrottlerModule.forRoot({
        throttlers: [{ name: 'default', ttl: 60_000, limit: 100 }],
        // The route's own 5-a-minute limit would stop ten attempts before the PIN lock could be
        // reached inside one test; the lock is what is under test here. The throttle itself has a
        // dedicated test below that turns it on.
        skipIf: () => opts.throttle !== true,
      }),
    ],
    controllers: [EmployeeController],
    providers: [
      { provide: 'DRIZZLE_DB', useValue: db },
      { provide: ConfigService, useValue: new ConfigService(config) },
      ProxyIdentityService,
      SessionCookieService,
      CsrfService,
      AuthTokenService,
      { provide: EmployeeService, useValue: { findByPin } },
      { provide: RbacService, useValue: { canAccess } },
      { provide: AuditService, useValue: { log: jest.fn() } },
      { provide: MetricsService, useValue: { recordAuthFailure: jest.fn() } },
      { provide: PinAttemptLimiter, useValue: new PinAttemptLimiter(() => clock.now) },
      { provide: APP_GUARD, useClass: GatewayTerminalGuard },
      { provide: APP_GUARD, useClass: TerminalAwareThrottlerGuard },
      { provide: APP_GUARD, useClass: ProxyIdentityGuard },
      { provide: APP_GUARD, useClass: JwtAuthGuard },
      { provide: APP_GUARD, useClass: TenancyGuard },
      { provide: APP_GUARD, useClass: PermissionGuard },
    ],
  }).compile();
  // Real JwtAuthGuard dependency the harness does not need to observe.
  const app = moduleRef.createNestApplication();
  await app.init();
  await app.listen(0);

  return {
    app,
    clock,
    findByPin,
    canAccess,
    employees,
    config,
    pos1,
    pos2,
    kds,
    kds2,
    new1,
    new2,
    new3,
    headers: (terminal) => ({
      'x-device-id': gateway.id,
      'x-device-credential': credential,
      'x-terminal-id': terminal.id,
    }),
  };
}

function post(
  app: INestApplication,
  path: string,
  headers: Record<string, string>,
  body: unknown
): Promise<{ status: number; body: any; headers: http.IncomingHttpHeaders }> {
  const address = app.getHttpServer().address();
  const port = typeof address === 'object' && address ? address.port : 3000;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path,
        headers: { 'content-type': 'application/json', ...headers },
      },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          let parsed: any = raw;
          try {
            parsed = raw ? JSON.parse(raw) : undefined;
          } catch {
            /* plain text */
          }
          resolve({ status: res.statusCode ?? 0, body: parsed, headers: res.headers });
        });
      }
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

describe('PIN-only login on a paired till (e2e through the global guard chain)', () => {
  let w: World;
  afterEach(async () => {
    await w.app.close();
  });

  const verify = (terminal: FakeDeviceRow, body: unknown) =>
    post(w.app, '/employees/verify-pin', w.headers(terminal), body);
  const manager = (terminal: FakeDeviceRow, body: unknown) =>
    post(w.app, '/employees/verify-manager-pin', w.headers(terminal), body);
  async function wrong(terminal: FakeDeviceRow, n: number) {
    for (let i = 0; i < n; i++)
      expect((await verify(terminal, { pin: '0000' })).body.verified).toBe(false);
  }

  describe('verify-pin', () => {
    beforeEach(async () => {
      w = await buildWorld();
    });

    it('pin alone logs in through a paired till', async () => {
      const res = await verify(w.pos1, { pin: '1234' });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ verified: true, employeeId: 'cashier-A' });
      expect(typeof res.body.accessToken).toBe('string');
    });

    it('a body tenantId is ignored on the terminal path', async () => {
      // The body names tenant B. The gateway belongs to tenant A, so A's cashier logs in...
      const res = await verify(w.pos1, { tenantId: 'tenant-B', pin: '1234' });
      expect(res.body).toMatchObject({ verified: true, employeeId: 'cashier-A' });
      expect(w.findByPin).toHaveBeenCalledWith('tenant-A', '1234');
      // ...and tenant B's employee, who has a PIN only B uses, is not reachable from this till.
      w.employees.push({
        id: 'only-B',
        tenantId: 'tenant-B',
        pin: '5555',
        pinLookup: 'x',
        locationId: null,
        manager: false,
      });
      const miss = await verify(w.pos1, { tenantId: 'tenant-B', pin: '5555' });
      expect(miss.body.verified).toBe(false);
    });

    it('employee bound to another location is refused', async () => {
      const res = await verify(w.pos1, { pin: '2222' });
      expect(res.status).toBe(201);
      expect(res.body.verified).toBe(false);
      expect(res.body.accessToken).toBeUndefined();
    });

    it('employee without pin_lookup cannot log in by PIN, and is told who can fix it', async () => {
      const res = await verify(w.pos1, { pin: '3333' });
      expect(res.body.verified).toBe(false);
      expect(res.body.accessToken).toBeUndefined();
      expect(res.body.message).toBe(
        'PIN nije prihvaćen. Ako ste imali PIN pre nadogradnje, menadžer mora ponovo da ga postavi u Upravljanju lokalom (Zaposleni → Postavi PIN).'
      );
    });

    it('a PIN the lookup returned without a lookup digest is still refused', async () => {
      w.findByPin.mockResolvedValueOnce({
        id: 'legacy-A',
        tenantId: 'tenant-A',
        locationId: null,
        pinLookup: null,
      });
      const res = await verify(w.pos1, { pin: '3333' });
      expect(res.body.verified).toBe(false);
      expect(res.body.accessToken).toBeUndefined();
    });

    it('a kds terminal on verify-pin is 403', async () => {
      const res = await verify(w.kds, { pin: '1234' });
      expect(res.status).toBe(403);
      expect(w.findByPin).not.toHaveBeenCalled();
    });

    it('without a terminal and with the legacy flag off it is 401', async () => {
      const res = await post(
        w.app,
        '/employees/verify-pin',
        {},
        {
          tenantId: 'tenant-A',
          employeeCode: '001',
          pin: '1234',
        }
      );
      expect(res.status).toBe(401);
    });

    it('a bad gateway credential is the uniform 401 and never reaches the PIN lookup', async () => {
      const res = await post(
        w.app,
        '/employees/verify-pin',
        { ...w.headers(w.pos1), 'x-device-credential': 'nope' },
        { pin: '1234' }
      );
      expect(res.status).toBe(401);
      expect(w.findByPin).not.toHaveBeenCalled();
    });
  });

  describe('attempt limits (10 per terminal, no restaurant-wide lock)', () => {
    beforeEach(async () => {
      w = await buildWorld();
    });

    it('locks a terminal after ten wrong PINs, with PIN_LOCKED and a Serbian message', async () => {
      await wrong(w.pos1, 10);
      const locked = await verify(w.pos1, { pin: '1234' });
      expect(locked.status).toBe(429);
      expect(locked.body).toMatchObject({
        code: 'PIN_LOCKED',
        message: 'Previše pogrešnih PIN-ova. Pokušajte ponovo za 1 min.',
      });
    });

    it('nine wrong PINs do not lock', async () => {
      await wrong(w.pos1, 9);
      expect((await verify(w.pos1, { pin: '1234' })).body.verified).toBe(true);
    });

    it("a second terminal is not locked by the first terminal's failures", async () => {
      await wrong(w.pos1, 10);
      expect((await verify(w.pos1, { pin: '1234' })).status).toBe(429);
      const other = await verify(w.pos2, { pin: '1234' });
      expect(other.status).toBe(201);
      expect(other.body.verified).toBe(true);
    });

    it('failures on other terminals never lock a terminal that failed fewer than ten times', async () => {
      await wrong(w.pos1, 9);
      await wrong(w.pos2, 9);
      // A kitchen screen's manager-PIN failures sit on its own terminal key too.
      for (let i = 0; i < 9; i++) await manager(w.kds, { pin: '0000' });
      expect((await verify(w.pos1, { pin: '1234' })).body.verified).toBe(true);
      expect((await verify(w.pos2, { pin: '1234' })).body.verified).toBe(true);
    });

    it('a locked terminal gets PIN_LOCKED without a PIN lookup', async () => {
      await wrong(w.pos1, 10);
      w.findByPin.mockClear();
      const res = await verify(w.pos1, { pin: '1234' });
      expect(res.status).toBe(429);
      expect(w.findByPin).not.toHaveBeenCalled();
    });

    it('a correct PIN does not clear the failures: 9 wrong, 1 right, 1 wrong locks the terminal', async () => {
      await wrong(w.pos1, 9);
      expect((await verify(w.pos1, { pin: '1234' })).body.verified).toBe(true);
      await wrong(w.pos1, 1);
      const locked = await verify(w.pos1, { pin: '1234' });
      expect(locked.status).toBe(429);
      expect(locked.body.code).toBe('PIN_LOCKED');
    });

    it('nine wrong, one right, then another right is not locked', async () => {
      await wrong(w.pos1, 9);
      expect((await verify(w.pos1, { pin: '1234' })).body.verified).toBe(true);
      const again = await verify(w.pos1, { pin: '1234' });
      expect(again.status).toBe(201);
      expect(again.body.verified).toBe(true);
    });

    it('failures spread over the window with logins in between still lock', async () => {
      for (let round = 0; round < 2; round++) {
        await wrong(w.pos1, 3);
        w.clock.now += 60_000;
        expect((await verify(w.pos1, { pin: '1234' })).body.verified).toBe(true);
      }
      await wrong(w.pos1, 4);
      expect((await verify(w.pos1, { pin: '1234' })).status).toBe(429);
    });

    it('the lock ends, and the next one is longer', async () => {
      await wrong(w.pos1, 10);
      w.clock.now += 60_000;
      // The lock has ended: one guess is let through, and it locks again for twice as long.
      await wrong(w.pos1, 1);
      const locked = await verify(w.pos1, { pin: '1234' });
      expect(locked.body.message).toBe('Previše pogrešnih PIN-ova. Pokušajte ponovo za 2 min.');
    });

    it("a staff member's own correct PIN after a lock does not shorten the next one", async () => {
      await wrong(w.pos1, 10);
      w.clock.now += 60_000;
      expect((await verify(w.pos1, { pin: '1234' })).body.verified).toBe(true);
      const locked = await verify(w.pos1, { pin: '0000' });
      expect(locked.status).toBe(429);
      expect(locked.body.message).toBe('Previše pogrešnih PIN-ova. Pokušajte ponovo za 2 min.');
    });

    it("new terminals share one budget of 20 per gateway; old terminals' failures add nothing", async () => {
      // 27 failures on old terminals, then 9 + 9 on the new ones: 18 in the shared budget.
      await wrong(w.pos1, 9);
      await wrong(w.pos2, 9);
      for (let i = 0; i < 9; i++) await manager(w.kds, { pin: '0000' });
      await wrong(w.new1, 9);
      await wrong(w.new2, 9);
      // A success hands back only its own attempt.
      expect((await verify(w.new1, { pin: '1234' })).body.verified).toBe(true);
      await wrong(w.new3, 2);
      // 20 failures of new terminals, none of them at its own limit: the next attempt on a new
      // terminal is refused before any lookup.
      w.findByPin.mockClear();
      const locked = await verify(w.new3, { pin: '1234' });
      expect(locked.status).toBe(429);
      expect(locked.body.code).toBe('PIN_LOCKED');
      expect(w.findByPin).not.toHaveBeenCalled();
    });

    it('the 21st failure across two new terminals locks both; an old terminal still logs in', async () => {
      await wrong(w.new1, 10);
      await wrong(w.new2, 10);
      // Each terminal's own one-minute lock is over; the shared 15-minute window is not.
      w.clock.now += 60_000;
      for (const t of [w.new1, w.new2]) {
        const res = await verify(t, { pin: '1234' });
        expect(res.status).toBe(429);
        expect(res.body).toMatchObject({
          code: 'PIN_LOCKED',
          message: 'Previše pogrešnih PIN-ova. Pokušajte ponovo za 14 min.',
        });
      }
      const old = await verify(w.pos1, { pin: '1234' });
      expect(old.status).toBe(201);
      expect(old.body.verified).toBe(true);
    });

    it('an attempt that fails the location rule counts as a failure', async () => {
      for (let i = 0; i < 10; i++)
        expect((await verify(w.pos1, { pin: '2222' })).body.verified).toBe(false);
      expect((await verify(w.pos1, { pin: '1234' })).status).toBe(429);
    });
  });

  describe('route throttle', () => {
    it('is still 5 a minute per terminal and answers 429 without PIN_LOCKED', async () => {
      w = await buildWorld({ throttle: true });
      for (let i = 0; i < 5; i++) await verify(w.pos1, { pin: '0000' });
      const res = await verify(w.pos1, { pin: '0000' });
      expect(res.status).toBe(429);
      expect(res.body.code).not.toBe('PIN_LOCKED');
      expect((await verify(w.pos2, { pin: '1234' })).status).toBe(201);
    });

    it('verify-manager-pin is throttled per terminal too, and a sibling kitchen screen is not', async () => {
      w = await buildWorld({ throttle: true });
      for (let i = 0; i < 5; i++) await manager(w.kds, { pin: '0000' });
      const res = await manager(w.kds, { pin: '0000' });
      expect(res.status).toBe(429);
      expect(res.body.code).not.toBe('PIN_LOCKED');
      const sibling = await manager(w.kds2, { pin: '9999' });
      expect(sibling.status).toBe(201);
      expect(sibling.body).toEqual({ allowed: true });
    });
  });

  describe('legacy code+PIN path', () => {
    it('is refused when LEGACY_PIN_LOGIN_ENABLED is false (default)', async () => {
      w = await buildWorld({ legacy: false });
      const res = await post(
        w.app,
        '/employees/verify-pin',
        {},
        { tenantId: 'tenant-A', employeeCode: '001', pin: '1234' }
      );
      expect(res.status).toBe(401);
    });
  });

  describe('verify-manager-pin', () => {
    beforeEach(async () => {
      w = await buildWorld();
    });

    it('allows a settings.manage employee, refuses others, and sets no cookie', async () => {
      const yes = await manager(w.kds, { pin: '9999' });
      expect(yes.status).toBe(201);
      expect(yes.body).toEqual({ allowed: true });
      expect(yes.headers['set-cookie']).toBeUndefined();

      const cashier = await manager(w.kds, { pin: '1234' });
      expect(cashier.body).toEqual({ allowed: false });
      expect(cashier.headers['set-cookie']).toBeUndefined();

      const unknown = await manager(w.kds, { pin: '0000' });
      expect(unknown.body).toEqual({ allowed: false });
    });

    it('takes the tenant from the terminal, not the body', async () => {
      const res = await manager(w.kds, { tenantId: 'tenant-B', pin: '9999' });
      expect(res.body).toEqual({ allowed: true });
      expect(w.findByPin).toHaveBeenCalledWith('tenant-A', '9999');
      expect(w.canAccess).toHaveBeenCalledWith('tenant-A', 'manager-A', 'settings.manage');
    });

    it('refuses a manager PIN that is not a manager of this restaurant', async () => {
      w.employees.push({
        id: 'mgr-B',
        tenantId: 'tenant-B',
        pin: '7777',
        pinLookup: 'x',
        locationId: null,
        manager: true,
      });
      expect((await manager(w.kds, { pin: '7777' })).body).toEqual({ allowed: false });
    });

    it('refuses a manager bound to another location', async () => {
      w.employees.push({
        id: 'mgr-loc2',
        tenantId: 'tenant-A',
        pin: '8888',
        pinLookup: 'x',
        locationId: 'loc-2',
        manager: true,
      });
      expect((await manager(w.kds, { pin: '8888' })).body).toEqual({ allowed: false });
    });

    it('is closed to a till and to a caller with no terminal', async () => {
      expect((await manager(w.pos1, { pin: '9999' })).status).toBe(403);
      const bare = await post(w.app, '/employees/verify-manager-pin', {}, { pin: '9999' });
      expect(bare.status).toBe(401);
      expect(w.findByPin).not.toHaveBeenCalled();
    });

    it('shares the terminal counter: ten wrong manager PINs lock the terminal, with no lookup while locked', async () => {
      for (let i = 0; i < 10; i++)
        expect((await manager(w.kds, { pin: '0000' })).body).toEqual({ allowed: false });
      w.findByPin.mockClear();
      const locked = await manager(w.kds, { pin: '9999' });
      expect(locked.status).toBe(429);
      expect(locked.body.code).toBe('PIN_LOCKED');
      expect(w.findByPin).not.toHaveBeenCalled();
    });
  });
});
