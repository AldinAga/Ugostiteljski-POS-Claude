import {
  BadRequestException,
  Body,
  Controller,
  INestApplication,
  MiddlewareConsumer,
  Module,
  NestModule,
  Post,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as http from 'http';
import { AppModule } from '../src/app.module';
import { defaultRequestBody } from '../src/common/middleware/default-request-body.middleware';
import { MetricsService } from '../src/modules/metrics/metrics.service';
import { TenantModule } from '../src/modules/tenant/tenant.module';

// Two handlers shaped like the inline-typed ones in InventoryController: no ValidationPipe in front
// of them, and the body is read directly.
@Controller('probe')
class ProbeController {
  @Post('keys')
  keys(@Body() data: { a?: string }) {
    return { keys: Object.keys(data) };
  }

  @Post('deep/a/b')
  deep() {
    return { ok: true };
  }

  @Post('required')
  required(@Body() data: { name?: string }) {
    if (!data.name) throw new BadRequestException('name is required');
    return { name: data.name };
  }
}

@Module({ controllers: [ProbeController] })
class ProbeModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(defaultRequestBody).forRoutes('{*splat}');
  }
}

function post(
  app: INestApplication,
  path: string,
  json?: unknown
): Promise<{ status: number; body: any }> {
  const addr: any = app.getHttpServer().address();
  const payload = json === undefined ? undefined : JSON.stringify(json);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: addr.port,
        path,
        method: 'POST',
        headers: payload ? { 'content-type': 'application/json' } : {},
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(data) }));
      }
    );
    req.on('error', reject);
    req.end(payload);
  });
}

describe('requests without a body (Express 5 leaves req.body undefined)', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [ProbeModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await app.listen(0);
  });

  afterAll(() => app.close());

  it('a handler that enumerates its body gets {} instead of a TypeError (500)', async () => {
    const res = await post(app, '/probe/keys');
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ keys: [] });
  });

  it('a handler that validates its body answers 400, not 500', async () => {
    const res = await post(app, '/probe/required');
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('name is required');
  });

  it('a body that was sent is passed through untouched', async () => {
    const res = await post(app, '/probe/required', { name: 'Kafa' });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ name: 'Kafa' });
  });
});

// Runs the REAL AppModule.configure and TenantModule.configure against a real Nest app, so the test
// fails when the middleware list changes, not when a mock is told so. It cannot tell '*' from
// '{*splat}': Nest converts a bare '*' silently ("all wildcard", no warning) to the same route, so
// that rename is syntax only and has nothing to assert. What the tests below do prove is that the
// pattern still matches every path, nested ones included.
// Only observeHttpRequest is called by the middleware. (A catch-all Proxy stub looks thenable to
// Nest, which then awaits it forever.)
const metricsStub = { observeHttpRequest: () => undefined };

@Module({
  controllers: [ProbeController],
  providers: [{ provide: MetricsService, useValue: metricsStub }],
})
class AppWiringModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    new AppModule().configure(consumer);
    new TenantModule().configure(consumer);
  }
}

describe('AppModule and TenantModule middleware wiring', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppWiringModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
    await app.listen(0);
  });

  afterAll(() => app.close());

  it('a bodiless request is defaulted to {} through the real AppModule middleware', async () => {
    const res = await post(app, '/probe/keys');
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ keys: [] });
  });

  it('the wildcard also covers a nested path (correlation id is set on it)', async () => {
    const addr: any = app.getHttpServer().address();
    const headers = await new Promise<http.IncomingHttpHeaders>((resolve, reject) => {
      const req = http.request(
        { host: '127.0.0.1', port: addr.port, path: '/probe/deep/a/b', method: 'POST' },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.headers));
        }
      );
      req.on('error', reject);
      req.end();
    });
    expect(headers['x-correlation-id']).toBeTruthy();
  });
});
