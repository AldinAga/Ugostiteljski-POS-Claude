/**
 * POST /auth/login without a tenantId over HTTP: the real controller, the real DTO validation,
 * the real ErrorFilter and ThrottlerGuard; the services are stubs. Proves what only exists on
 * the wire: tenantId is optional, a 409 carries `code` and `tenants` all the way to the client
 * (the ErrorFilter used to drop both), and the throttle is still 5 a minute.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import * as http from 'http';
import { ErrorFilter } from '../../common/filters/error.filter';
import { AuthController } from './auth.controller';
import { LoginDiscoveryService } from './login-discovery.service';
import { EmployeeService } from './employee.service';
import { AuthTokenService } from './auth-token.service';
import { RbacService } from './rbac.service';
import { EmployeeAssertionService } from './employee-assertion.service';
import { CsrfService, ProxyIdentityService, SessionCookieService } from '../../common/auth';
import { TurnstileService } from '../platform/turnstile.service';

const T1 = '11111111-1111-4111-8111-111111111111';
const T2 = '22222222-2222-4222-8222-222222222222';

function post(app: INestApplication, body: unknown): Promise<{ status: number; body: any }> {
  const addr = app.getHttpServer().address();
  const port = typeof addr === 'object' && addr ? addr.port : 3000;
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path: '/auth/login',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: data ? JSON.parse(data) : undefined })
        );
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

describe('POST /auth/login without a tenantId (HTTP layer)', () => {
  let app: INestApplication;
  const discover = jest.fn();
  const verifyPassword = jest.fn();
  const credentials = { email: 'vlasnik@example.rs', password: 'dovoljno-dugacka-lozinka' };

  beforeEach(async () => {
    discover.mockReset();
    verifyPassword.mockReset();
    verifyPassword.mockImplementation(async (tenantId: string) => ({
      id: `emp-${tenantId}`,
      tenantId,
      email: credentials.email,
      firstName: 'Vlasnik',
      lastName: null,
    }));
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 100 }])],
      controllers: [AuthController],
      providers: [
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        { provide: APP_FILTER, useClass: ErrorFilter },
        { provide: EmployeeService, useValue: { verifyPassword } },
        { provide: LoginDiscoveryService, useValue: { discover } },
        {
          provide: AuthTokenService,
          useValue: { issueAccessToken: () => ({ token: 'jwt', expiresIn: 900 }) },
        },
        { provide: RbacService, useValue: {} },
        { provide: ProxyIdentityService, useValue: { isCookieCapable: () => false } },
        { provide: SessionCookieService, useValue: {} },
        { provide: CsrfService, useValue: {} },
        { provide: TurnstileService, useValue: { isEnabled: async () => false } },
        { provide: EmployeeAssertionService, useValue: {} },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
    await app.init();
    await app.listen(0);
  });
  afterEach(async () => {
    await app.close();
  });

  it('accepts a body with no tenantId and logs in to the one restaurant that matches', async () => {
    discover.mockResolvedValue([{ tenantId: T1, tenantName: 'Kafana' }]);
    const res = await post(app, credentials);
    expect(res.status).toBe(200);
    expect(res.body.employee.id).toBe(`emp-${T1}`);
    expect(verifyPassword).toHaveBeenCalledWith(T1, credentials.email, credentials.password);
  });

  it('sends 409 tenant_choice_required WITH the restaurant list to the client', async () => {
    discover.mockResolvedValue([
      { tenantId: T1, tenantName: 'Kafana' },
      { tenantId: T2, tenantName: 'Bistro' },
    ]);
    const res = await post(app, credentials);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('tenant_choice_required');
    expect(res.body.tenants).toEqual([
      { id: T1, name: 'Kafana' },
      { id: T2, name: 'Bistro' },
    ]);
    expect(typeof res.body.message).toBe('string');
  });

  it('answers 401 with no code and no tenants when nothing matches', async () => {
    discover.mockResolvedValue([]);
    const res = await post(app, credentials);
    expect(res.status).toBe(401);
    expect(res.body.tenants).toBeUndefined();
    expect(res.body.code).toBeUndefined();
  });

  it('an explicit tenantId still works and skips the cross-tenant lookup', async () => {
    const res = await post(app, { ...credentials, tenantId: T2 });
    expect(res.status).toBe(200);
    expect(discover).not.toHaveBeenCalled();
    expect(verifyPassword).toHaveBeenCalledWith(T2, credentials.email, credentials.password);
  });

  it('still rejects a malformed tenantId with 400', async () => {
    expect((await post(app, { ...credentials, tenantId: 'not-a-uuid' })).status).toBe(400);
  });

  it('keeps the login throttle: the sixth attempt in a minute is a 429', async () => {
    discover.mockResolvedValue([{ tenantId: T1, tenantName: 'Kafana' }]);
    for (let i = 0; i < 5; i++) expect((await post(app, credentials)).status).toBe(200);
    expect((await post(app, credentials)).status).toBe(429);
  });
});
