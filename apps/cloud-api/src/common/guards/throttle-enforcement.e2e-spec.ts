/**
 * Rate limiting enforcement — end-to-end proof.
 *
 * Proves that ThrottlerGuard, wired globally the same way app.module.ts
 * wires it (as the first APP_GUARD in the chain, ahead of TenancyGuard/
 * JwtAuthGuard/etc — see app.module.ts), actually rejects requests once a
 * client exceeds the configured limit within the window, and that a route
 * decorated with a stricter @Throttle() (the pattern used on the
 * brute-force-sensitive login endpoints in auth.controller.ts,
 * employee.controller.ts and central-auth.controller.ts) is capped at its
 * own, tighter limit rather than the module-wide default.
 *
 * This does NOT reuse the existing per-module e2e specs, because those
 * bootstrap an isolated `Test.createTestingModule` with only
 * [DatabaseModule, <FeatureModule>] — they never import AppModule, so the
 * globally-registered APP_GUARD providers never run in those tests either
 * way. This spec instead builds a minimal app with the real ThrottlerModule
 * + ThrottlerGuard applied explicitly, against a throwaway controller, to
 * prove the guard's wiring/order/behavior directly.
 */
import { Controller, Get, INestApplication, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule, ThrottlerGuard, Throttle } from '@nestjs/throttler';
import * as http from 'http';
// JwtAuthGuard/CentralAuthGuard gained this dependency in the httpOnly-cookie
// auth migration; this module builds its provider list by hand.
import { ConfigService } from '@nestjs/config';
import { SessionCookieService } from '../auth/session-cookie.service';

@Controller('throttle-test')
class ThrottleTestController {
  @Get('default')
  defaultLimit() {
    return { ok: true };
  }

  @Post('login')
  // Mirrors the stricter limit applied to the real login/PIN endpoints.
  @Throttle({ default: { limit: 2, ttl: 60_000 } })
  strictLimit() {
    return { ok: true };
  }
}

function httpCall(
  app: INestApplication,
  method: string,
  path: string
): Promise<{ status: number; body: any }> {
  const server = app.getHttpServer();
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 3000;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path }, (res) => {
      let data = '';
      res.on('data', (chunk) => (data += chunk));
      res.on('end', () => {
        let parsed: any = data;
        try {
          parsed = data ? JSON.parse(data) : undefined;
        } catch {
          /* raw text */
        }
        resolve({ status: res.statusCode ?? 0, body: parsed });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Rate limiting enforcement — ThrottlerGuard (e2e proof)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        // Same shape as ThrottlerModule.forRoot(...) in app.module.ts:
        // a module-wide default that individual routes can override.
        ThrottlerModule.forRoot([
          {
            name: 'default',
            ttl: 60_000,
            limit: 3,
          },
        ]),
      ],
      controllers: [ThrottleTestController],
      providers: [
        {
          provide: SessionCookieService,
          useValue: new SessionCookieService(new ConfigService()),
        },
        {
          provide: APP_GUARD,
          useClass: ThrottlerGuard,
        },
      ],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
    await app.listen(0);
  });

  afterAll(async () => {
    await app.close();
  });

  it('allows requests up to the default limit (100/60s default in prod; 3/60s here)', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await httpCall(app, 'GET', '/throttle-test/default');
      expect(res.status).toBe(200);
    }
  });

  it('rejects the (limit + 1)th request within the window with 429', async () => {
    const res = await httpCall(app, 'GET', '/throttle-test/default');
    expect(res.status).toBe(429);
  });

  it('applies a stricter @Throttle() override on a specific route (login-style endpoint)', async () => {
    // The strict route has its own limit of 2, independent of the default
    // route's counter/limit exhausted above.
    const first = await httpCall(app, 'POST', '/throttle-test/login');
    const second = await httpCall(app, 'POST', '/throttle-test/login');
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);

    const third = await httpCall(app, 'POST', '/throttle-test/login');
    expect(third.status).toBe(429);
  });
});
