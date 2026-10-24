/**
 * DeviceThrottlerGuard — e2e proof that gateways behind one IP get their own rate-limit bucket on
 * a @ThrottleByDevice() route, and that nothing else changed: an unmarked route still throttles
 * by IP no matter which X-Device-ID is sent (so the header cannot be rotated to dodge a limit
 * where the device is not authenticated).
 */
import { Controller, INestApplication, Post } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule, Throttle } from '@nestjs/throttler';
import * as http from 'http';
import { DeviceThrottlerGuard, ThrottleByDevice } from './device-throttler.guard';

const GW1 = '11111111-1111-4111-8111-111111111111';
const GW2 = '22222222-2222-4222-8222-222222222222';

@Controller('t')
class TestController {
  @Post('by-device')
  @ThrottleByDevice()
  @Throttle({ default: { limit: 2, ttl: 60_000 } })
  byDevice() {
    return { ok: true };
  }

  @Post('by-ip')
  @Throttle({ default: { limit: 2, ttl: 60_000 } })
  byIp() {
    return { ok: true };
  }
}

function post(app: INestApplication, path: string, deviceId?: string): Promise<number> {
  const addr = app.getHttpServer().address();
  const port = typeof addr === 'object' && addr ? addr.port : 3000;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method: 'POST',
        path,
        headers: deviceId ? { 'x-device-id': deviceId } : {},
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

describe('DeviceThrottlerGuard (e2e)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ name: 'default', ttl: 60_000, limit: 100 }])],
      controllers: [TestController],
      providers: [{ provide: APP_GUARD, useClass: DeviceThrottlerGuard }],
    }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await app.listen(0);
  });

  afterAll(async () => {
    await app.close();
  });

  it('two gateways from the same IP each get their own bucket', async () => {
    expect(await post(app, '/t/by-device', GW1)).toBe(201);
    expect(await post(app, '/t/by-device', GW1)).toBe(201);
    expect(await post(app, '/t/by-device', GW1)).toBe(429);

    // Same IP, same route, other gateway: untouched by the first one's exhaustion.
    expect(await post(app, '/t/by-device', GW2)).toBe(201);
    expect(await post(app, '/t/by-device', GW2)).toBe(201);
    expect(await post(app, '/t/by-device', GW2)).toBe(429);
  });

  it('falls back to the IP when the header is absent or malformed', async () => {
    expect(await post(app, '/t/by-device')).toBe(201);
    expect(await post(app, '/t/by-device', 'not-a-uuid')).toBe(201);
    // Both landed in the one IP bucket; a rotated bogus header does not open a new one.
    expect(await post(app, '/t/by-device', 'another-bogus')).toBe(429);
  });

  it('does not key an unmarked route on the header', async () => {
    expect(await post(app, '/t/by-ip', GW1)).toBe(201);
    expect(await post(app, '/t/by-ip', GW2)).toBe(201);
    expect(await post(app, '/t/by-ip', '33333333-3333-4333-8333-333333333333')).toBe(429);
  });
});
