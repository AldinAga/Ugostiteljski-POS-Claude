import {
  CanActivate,
  Controller,
  ExecutionContext,
  Get,
  INestApplication,
  Injectable,
  Req,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { JwtModule } from '@nestjs/jwt';
import { Test } from '@nestjs/testing';
import type { Request } from 'express';
import * as http from 'http';
import { SessionCookieService } from '../auth';
import { AuthTokenService } from '../../modules/auth/auth-token.service';
import { MetricsService } from '../../modules/metrics/metrics.service';
import { JwtAuthGuard } from './jwt-auth.guard';
import { TenancyGuard } from './tenancy.guard';

@Injectable()
class DownstreamTenantObserver implements CanActivate {
  seen: string[] = [];

  canActivate(context: ExecutionContext): boolean {
    this.seen.push(context.switchToHttp().getRequest().tenantId);
    return true;
  }
}

@Controller('guard-order')
class GuardOrderController {
  @Get('probe')
  probe(@Req() request: Request & { tenantId: string; employeeId: string }) {
    return { tenantId: request.tenantId, employeeId: request.employeeId };
  }
}

function request(
  app: INestApplication,
  token: string,
  tenantSelector?: string
): Promise<{ status: number; body: any }> {
  const address = app.getHttpServer().address();
  const port = typeof address === 'object' && address ? address.port : 3000;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/guard-order/probe',
        headers: {
          authorization: `Bearer ${token}`,
          ...(tenantSelector ? { 'x-tenant-id': tenantSelector } : {}),
        },
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => (raw += chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : undefined })
        );
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('real JwtAuthGuard -> TenancyGuard chain', () => {
  let app: INestApplication;
  let tokens: AuthTokenService;
  let observer: DownstreamTenantObserver;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [JwtModule.register({ secret: 'guard-order-test-secret' })],
      controllers: [GuardOrderController],
      providers: [
        AuthTokenService,
        SessionCookieService,
        DownstreamTenantObserver,
        { provide: ConfigService, useValue: new ConfigService({ appEnv: 'test' }) },
        { provide: MetricsService, useValue: { recordAuthFailure: jest.fn() } },
        { provide: APP_GUARD, useClass: JwtAuthGuard },
        { provide: APP_GUARD, useClass: TenancyGuard },
        { provide: APP_GUARD, useExisting: DownstreamTenantObserver },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.listen(0);
    tokens = app.get(AuthTokenService);
    observer = app.get(DownstreamTenantObserver);
  });

  afterAll(async () => app.close());

  it('lets a headerless authenticated request through and exposes token tenant downstream', async () => {
    const token = tokens.issueAccessToken('employee-1', 'tenant-A').token;
    const result = await request(app, token);
    expect(result).toEqual({
      status: 200,
      body: { tenantId: 'tenant-A', employeeId: 'employee-1' },
    });
    expect(observer.seen.at(-1)).toBe('tenant-A');
  });

  it('rejects a mismatched client selector before downstream guards run', async () => {
    const token = tokens.issueAccessToken('employee-1', 'tenant-A').token;
    const callsBefore = observer.seen.length;
    const result = await request(app, token, 'tenant-B');
    expect(result.status).toBe(403);
    expect(observer.seen).toHaveLength(callsBefore);
  });
});

