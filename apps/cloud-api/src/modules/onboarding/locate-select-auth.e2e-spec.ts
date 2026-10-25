/**
 * POST /onboarding/locate/select decides which announced gateway a restaurant's link code is bound
 * to, so it must only ever be callable from the restaurant's own authenticated management session.
 * This boots the REAL LocateController with the same global guard order app.module.ts uses and
 * proves: no token is 401, a session without settings.manage is 403, and a session with it reaches
 * the service with the tenant taken from the token, not the body.
 */
import { INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD, Reflector } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import * as http from 'http';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { SessionCookieService } from '../../common/auth/session-cookie.service';
import { AuthTokenService } from '../auth/auth-token.service';
import { RbacService } from '../auth/rbac.service';
import { MetricsService } from '../metrics/metrics.service';
import { LocateController } from './locate.controller';
import { LocateService } from './locate.service';

function post(app: INestApplication, headers: Record<string, string>, body: unknown) {
  const addr: any = app.getHttpServer().address();
  return new Promise<{ status: number }>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: addr.port,
        path: '/onboarding/locate/select',
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode ?? 0 }));
      }
    );
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}

describe('POST /onboarding/locate/select authentication', () => {
  let app: INestApplication;
  let tokens: AuthTokenService;
  const canAccess = jest.fn();
  const selectCandidate = jest.fn();
  const body = { code: 'K7QM3XPA', announceId: 'a'.repeat(24) };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [LocateController],
      providers: [
        { provide: LocateService, useValue: { selectCandidate } },
        { provide: SessionCookieService, useValue: new SessionCookieService(new ConfigService()) },
        Reflector,
        {
          provide: JwtService,
          useValue: new JwtService({ secret: 'test-secret-do-not-use-in-prod' }),
        },
        AuthTokenService,
        MetricsService,
        { provide: RbacService, useValue: { canAccess } },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: PermissionGuard },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await app.listen(0);
    tokens = moduleRef.get(AuthTokenService);
  });

  afterAll(() => app.close());
  beforeEach(() => {
    canAccess.mockReset();
    selectCandidate.mockReset();
  });

  it('answers 401 without a session and never reaches the service', async () => {
    expect((await post(app, {}, body)).status).toBe(401);
    expect(selectCandidate).not.toHaveBeenCalled();
  });

  it('answers 403 for a session without settings.manage', async () => {
    canAccess.mockResolvedValue(false);
    const { token } = tokens.issueAccessToken('emp-1', 't-1');
    const res = await post(app, { authorization: `Bearer ${token}`, 'x-tenant-id': 't-1' }, body);
    expect(res.status).toBe(403);
    expect(canAccess).toHaveBeenCalledWith('t-1', 'emp-1', 'settings.manage');
    expect(selectCandidate).not.toHaveBeenCalled();
  });

  it('lets a settings.manage session through with the tenant from the token', async () => {
    canAccess.mockResolvedValue(true);
    selectCandidate.mockResolvedValue({ ok: true });
    const { token } = tokens.issueAccessToken('emp-1', 't-1');
    const res = await post(app, { authorization: `Bearer ${token}`, 'x-tenant-id': 't-1' }, body);
    expect(res.status).toBe(200);
    expect(selectCandidate).toHaveBeenCalledWith(
      body.code,
      body.announceId,
      expect.anything(),
      't-1'
    );
  });
});
