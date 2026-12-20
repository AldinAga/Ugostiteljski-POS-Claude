import { Controller, Get, INestApplication, Logger } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'http';
import { GLOBAL_PREFIX, GLOBAL_PREFIX_OPTIONS } from '../src/common/global-prefix';
import { UpdatesModule } from '../src/modules/updates/updates.module';

// A route that must keep the /api/v1 prefix, so the exclusion is proven to be narrow.
@Controller('ping')
class PingController {
  @Get()
  ping() {
    return { ok: true };
  }
}

function get(app: INestApplication, path: string): Promise<{ status: number; body: any }> {
  const addr: any = app.getHttpServer().address();
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port: addr.port, path }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) }));
      })
      .on('error', reject);
  });
}

describe('updates route lives outside the global prefix', () => {
  let app: INestApplication;
  const saved = process.env.UPDATES_DIR;
  let warn: jest.SpyInstance;

  beforeAll(async () => {
    delete process.env.UPDATES_DIR;
    // Nest 11 auto-converts a legacy wildcard such as 'updates/(.*)' and only logs a warning, so a
    // route test alone stays green on the old syntax; the warning is what shows it is still used.
    warn = jest.spyOn(Logger.prototype, 'warn');
    const moduleRef = await Test.createTestingModule({
      imports: [UpdatesModule],
      controllers: [PingController],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix(GLOBAL_PREFIX, GLOBAL_PREFIX_OPTIONS);
    await app.init();
    await app.listen(0);
  });

  afterAll(async () => {
    warn.mockRestore();
    if (saved !== undefined) process.env.UPDATES_DIR = saved;
    await app.close();
  });

  it('the prefix exclusion uses Express 5 syntax (no legacy-route warning at startup)', () => {
    const legacy = warn.mock.calls.filter((c) => String(c[0]).includes('Unsupported route path'));
    expect(legacy).toEqual([]);
  });

  it('other routes still carry the prefix: /api/v1/ping works, /ping does not', async () => {
    expect((await get(app, '/api/v1/ping')).status).toBe(200);
    const bare = await get(app, '/ping');
    expect(bare.status).toBe(404);
    expect(bare.body.message).toMatch(/^Cannot GET/);
  });

  it('GET /updates/... reaches the controller (UPDATES_DIR reason, not Nest "Cannot GET")', async () => {
    const res = await get(app, '/updates/stable/site-gateway/1.0.0/manifest.json');
    expect(res.status).toBe(404);
    expect(res.body.message).toContain('UPDATES_DIR');
  });

  it('GET /api/v1/updates/... is not routed', async () => {
    const res = await get(app, '/api/v1/updates/stable/site-gateway/1.0.0/manifest.json');
    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/^Cannot GET/);
  });
});
