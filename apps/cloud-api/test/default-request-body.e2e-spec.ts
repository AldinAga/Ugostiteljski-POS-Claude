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

// Two handlers shaped like the inline-typed ones in InventoryController: no ValidationPipe in front
// of them, and the body is read directly.
@Controller('probe')
class ProbeController {
  @Post('keys')
  keys(@Body() data: { a?: string }) {
    return { keys: Object.keys(data) };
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

describe('AppModule wiring', () => {
  it('applies defaultRequestBody to every route', () => {
    const applied: unknown[] = [];
    const consumer = {
      apply: (...middleware: unknown[]) => {
        applied.push(...middleware);
        return { forRoutes: jest.fn() };
      },
    };
    new AppModule().configure(consumer);
    expect(applied).toContain(defaultRequestBody);
  });
});
