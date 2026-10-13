/**
 * Owner activation over HTTP: the real controller, the real DTO validation and the real
 * ThrottlerGuard, with the service mocked (the service has its own Postgres-tier spec).
 * Proves the things that live only at the HTTP layer: the sixth attempt in a minute is a 429,
 * the body is exactly {email, code, password}, and a successful activation answers in the
 * login shape.
 */
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler';
import * as http from 'http';
import { CsrfService, ProxyIdentityService, SessionCookieService } from '../../common/auth';
import { AuthTokenService } from './auth-token.service';
import { OwnerActivationController } from './owner-activation.controller';
import { OwnerActivationService } from './owner-activation.service';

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
        path: '/auth/owner-activation',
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

describe('POST /auth/owner-activation (HTTP layer)', () => {
  let app: INestApplication;
  const activate = jest.fn();
  const valid = {
    email: 'vlasnik@example.rs',
    code: 'ABCD-EFGH-JKLM',
    password: 'dovoljno-dugacka-lozinka',
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      // Same global default as app.module.ts; the route's own @Throttle must override it.
      imports: [ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 100 }])],
      controllers: [OwnerActivationController],
      providers: [
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        { provide: OwnerActivationService, useValue: { activate } },
        {
          provide: AuthTokenService,
          useValue: { issueAccessToken: () => ({ token: 'jwt', expiresIn: 900 }) },
        },
        { provide: ProxyIdentityService, useValue: { isCookieCapable: () => false } },
        { provide: SessionCookieService, useValue: {} },
        { provide: CsrfService, useValue: {} },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true }));
    await app.init();
    await app.listen(0);
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    activate.mockReset();
    activate.mockResolvedValue({
      id: 'emp-1',
      tenantId: 't-1',
      email: valid.email,
      firstName: 'Vlasnik',
      lastName: null,
    });
  });

  it('answers a good activation in the login shape', async () => {
    const res = await post(app, valid);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      accessToken: 'jwt',
      expiresIn: 900,
      employee: { id: 'emp-1', firstName: 'Vlasnik', lastName: null, email: valid.email },
    });
    expect(activate).toHaveBeenCalledWith(valid);
  });

  it('refuses a client-supplied tenant id: the body is only {email, code, password}', async () => {
    const res = await post(app, { ...valid, tenantId: '00000000-0000-4000-8000-000000000001' });
    expect(res.status).toBe(400);
    expect(activate).not.toHaveBeenCalled();
  });

  it('allows five attempts a minute and answers the sixth with 429', async () => {
    // One request was already made by each test above; the counter is shared per IP, so
    // top up to exactly five total before the sixth.
    const made = 2; // the two requests that reached the controller or DTO in the tests above
    for (let i = made; i < 5; i++) {
      expect((await post(app, valid)).status).toBe(200);
    }
    expect((await post(app, valid)).status).toBe(429);
  });
});
