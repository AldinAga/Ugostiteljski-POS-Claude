import { Controller, Get, INestApplication, Req } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'http';
import { applyTrustProxy } from '../src/common/trust-proxy';

@Controller('whoami')
class WhoAmIController {
  @Get()
  who(@Req() request: any) {
    return { ip: request.ip };
  }
}

function get(app: INestApplication, headers: Record<string, string>): Promise<any> {
  const addr: any = app.getHttpServer().address();
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: addr.port, path: '/whoami', method: 'GET', headers },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve(JSON.parse(data)));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

async function boot(hops: number): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ controllers: [WhoAmIController] }).compile();
  const app = moduleRef.createNestApplication();
  applyTrustProxy(app, hops);
  await app.init();
  await app.listen(0);
  return app;
}

// Finding 23: every IP-keyed throttle and the announcement match read request.ip, so whether
// X-Forwarded-For counts is a security setting, not a detail.
describe('TRUST_PROXY_HOPS', () => {
  it('X-Forwarded-For is ignored at 0 hops and used at 1', async () => {
    const zero = await boot(0);
    const one = await boot(1);
    try {
      const ignored = await get(zero, { 'X-Forwarded-For': '203.0.113.9' });
      expect(ignored.ip).not.toContain('203.0.113.9');
      const used = await get(one, { 'X-Forwarded-For': '203.0.113.9' });
      expect(used.ip).toBe('203.0.113.9');
    } finally {
      await zero.close();
      await one.close();
    }
  });
});
