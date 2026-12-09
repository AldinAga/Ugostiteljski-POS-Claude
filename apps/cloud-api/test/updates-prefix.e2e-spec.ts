import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'http';
import { GLOBAL_PREFIX, GLOBAL_PREFIX_OPTIONS } from '../src/common/global-prefix';
import { UpdatesModule } from '../src/modules/updates/updates.module';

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

  beforeAll(async () => {
    delete process.env.UPDATES_DIR;
    const moduleRef = await Test.createTestingModule({ imports: [UpdatesModule] }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix(GLOBAL_PREFIX, GLOBAL_PREFIX_OPTIONS);
    await app.init();
    await app.listen(0);
  });

  afterAll(async () => {
    if (saved !== undefined) process.env.UPDATES_DIR = saved;
    await app.close();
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
