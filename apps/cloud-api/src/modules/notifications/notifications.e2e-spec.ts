/**
 * Notifications — e2e (integration) spec.
 *
 * Same pattern as kds.e2e-spec.ts / orders.e2e-spec.ts: a real NestJS app
 * (NotificationsModule) — DI, ValidationPipe, global ErrorFilter, the real
 * NotificationsController — against an in-memory store swapped in for
 * Drizzle (DRIZZLE_DB / DATABASE_CONNECTION), so there's no dependency on a
 * live Postgres server.
 *
 * NotificationsController reads `request.tenantId` / `request.employeeId`,
 * which in the real app are set by the globally-registered TenancyGuard /
 * JwtAuthGuard (see app.module.ts APP_GUARD providers). Per this repo's
 * established convention (see rbac-enforcement.e2e-spec.ts's comment),
 * per-module e2e specs bootstrap in isolation and don't pull in that global
 * guard stack — so this spec adds a tiny test-only middleware that copies
 * x-tenant-id / x-employee-id headers onto the request, standing in for
 * what TenancyGuard+JwtAuthGuard would have already done by the time the
 * controller runs in production.
 */
import {
  INestApplication,
  MiddlewareConsumer,
  Module,
  NestModule,
  ValidationPipe,
} from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import * as http from 'http';
import * as schema from '../../database/schema';
import { NotificationsController } from './notifications.controller';
import { NotificationsService } from './notifications.service';
import { NotificationRuleEngineService } from './notification-rule-engine.service';
import {
  NotificationDispatchService,
  NOTIFICATION_QUEUE_PROVIDER,
} from './notification-dispatch.service';
import { NoopNotificationQueueProvider } from './providers/noop-queue.provider';
import { DatabaseModule, DRIZZLE_DB, DATABASE_CONNECTION } from '../../database/database.module';
import { ErrorFilter } from '../../common/filters/error.filter';
import { createNotificationsTestStore } from './notifications.test-store';
// JwtAuthGuard gained this dependency in the httpOnly-cookie
// auth migration; this module builds its provider list by hand.
import { ConfigService } from '@nestjs/config';
import { SessionCookieService } from '../../common/auth/session-cookie.service';

type Row = Record<string, any>;
type HTTPRes = { status: number; body: any };

const TENANT = '11111111-1111-4111-8111-111111111111';
const OTHER_TENANT = '22222222-2222-4222-8222-222222222222';
const EMPLOYEE = '77777777-7777-4777-8777-777777777777';
const OTHER_EMPLOYEE = '88888888-8888-4888-8888-888888888888';

function httpCall(
  app: INestApplication,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<HTTPRes> {
  const server = app.getHttpServer();
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 3000;
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: {
          'content-type': 'application/json',
          ...(payload !== undefined ? { 'content-length': Buffer.byteLength(payload) } : {}),
          ...headers,
        },
      },
      (res) => {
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
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

// Test-only stand-in for TenancyGuard + JwtAuthGuard's request enrichment.
@Module({
  controllers: [NotificationsController],
  providers: [
    {
      provide: SessionCookieService,
      useValue: new SessionCookieService(new ConfigService()),
    },
    NotificationsService,
    NotificationRuleEngineService,
    NotificationDispatchService,
    { provide: NOTIFICATION_QUEUE_PROVIDER, useValue: new NoopNotificationQueueProvider() },
  ],
})
class TestNotificationsModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer
      .apply((req: any, _res: any, next: any) => {
        req.tenantId = req.headers['x-tenant-id'];
        req.employeeId = req.headers['x-employee-id'];
        next();
      })
      .forRoutes('*');
  }
}

describe('Notifications — e2e (pravi app + in-memory baza)', () => {
  let app: INestApplication;
  let store: any;

  const AUTH = { 'x-tenant-id': TENANT, 'x-employee-id': EMPLOYEE };

  beforeAll(async () => {
    store = createNotificationsTestStore();
    store._seed(schema.employees, [
      { id: EMPLOYEE, tenantId: TENANT, isActive: true },
      { id: OTHER_EMPLOYEE, tenantId: TENANT, isActive: true },
    ]);

    const moduleRef = await Test.createTestingModule({
      imports: [DatabaseModule, TestNotificationsModule],
      providers: [{ provide: APP_FILTER, useClass: ErrorFilter }],
    })
      .overrideProvider(DRIZZLE_DB)
      .useValue(store)
      .overrideProvider(DATABASE_CONNECTION)
      .useValue(store)
      .compile();

    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        transformOptions: { enableImplicitConversion: true },
      })
    );
    await app.init();
    await app.listen(0);
  });

  afterAll(async () => {
    await app.close();
  });

  const BASE = '/api/v1';

  it('GET /notification-rules — lazily provisions the full default catalog for a new tenant', async () => {
    const res = await httpCall(app, 'GET', `${BASE}/notification-rules`, undefined, AUTH);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBeGreaterThan(10);
    expect(res.body.some((r: Row) => r.ruleKey === 'inventory.low_stock')).toBe(true);
    expect(
      res.body.some(
        (r: Row) => r.ruleKey === 'fiscalization.provider_offline' && r.isLocked === true
      )
    ).toBe(true);
  });

  it('PATCH /notification-rules/:id — disables a non-locked rule', async () => {
    const rule = store
      ._table(schema.notificationRules)
      .find((r: Row) => r.ruleKey === 'kds.ticket_late');
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/notification-rules/${rule.id}`,
      { enabled: false },
      AUTH
    );
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(false);
  });

  it('PATCH /notification-rules/:id — refuses to disable a locked (critical/compliance) rule → 400', async () => {
    const rule = store
      ._table(schema.notificationRules)
      .find((r: Row) => r.ruleKey === 'fiscalization.provider_offline');
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/notification-rules/${rule.id}`,
      { enabled: false },
      AUTH
    );
    expect(res.status).toBe(400);
  });

  it('PATCH /notification-rules/:id — unknown rule id → 404', async () => {
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/notification-rules/00000000-0000-4000-8000-000000000000`,
      { enabled: false },
      AUTH
    );
    expect(res.status).toBe(404);
  });

  it('POST /notification-preferences — sets a preference for the current employee', async () => {
    const res = await httpCall(
      app,
      'POST',
      `${BASE}/notification-preferences`,
      { eventType: 'inventory.low_stock', channel: 'push', enabled: false },
      AUTH
    );
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      eventType: 'inventory.low_stock',
      channel: 'push',
      enabled: false,
    });
  });

  it('GET /notification-preferences — lists what was just set', async () => {
    const res = await httpCall(app, 'GET', `${BASE}/notification-preferences`, undefined, AUTH);
    expect(res.status).toBe(200);
    expect(
      res.body.some(
        (p: Row) =>
          p.eventType === 'inventory.low_stock' && p.channel === 'push' && p.enabled === false
      )
    ).toBe(true);
  });

  it('POST /notifications/push-tokens — registers a device token', async () => {
    const res = await httpCall(
      app,
      'POST',
      `${BASE}/notifications/push-tokens`,
      { token: 'expo-token-abc', platform: 'android' },
      AUTH
    );
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      token: 'expo-token-abc',
      platform: 'android',
      employeeId: EMPLOYEE,
    });
  });

  it('POST /notifications/push-tokens — validation: unknown platform → 400', async () => {
    const res = await httpCall(
      app,
      'POST',
      `${BASE}/notifications/push-tokens`,
      { token: 'x', platform: 'blackberry' },
      AUTH
    );
    expect(res.status).toBe(400);
  });

  it('POST /notification-webhook-endpoints — creates an endpoint and returns the secret exactly once', async () => {
    const res = await httpCall(
      app,
      'POST',
      `${BASE}/notification-webhook-endpoints`,
      { url: 'https://receiver.example.com/hooks', description: 'ERP integracija' },
      AUTH
    );
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      url: 'https://receiver.example.com/hooks',
      description: 'ERP integracija',
      enabled: true,
    });
    expect(typeof res.body.secret).toBe('string');
    expect(res.body.secret.length).toBeGreaterThanOrEqual(32);
  });

  it('POST /notification-webhook-endpoints — validation: not a URL → 400', async () => {
    const res = await httpCall(
      app,
      'POST',
      `${BASE}/notification-webhook-endpoints`,
      { url: 'not-a-url' },
      AUTH
    );
    expect(res.status).toBe(400);
  });

  it('GET /notification-webhook-endpoints — lists endpoints WITHOUT the secret field', async () => {
    const res = await httpCall(
      app,
      'GET',
      `${BASE}/notification-webhook-endpoints`,
      undefined,
      AUTH
    );
    expect(res.status).toBe(200);
    expect(res.body.length).toBeGreaterThan(0);
    for (const row of res.body) {
      expect(row).not.toHaveProperty('secret');
    }
  });

  it('PATCH /notification-webhook-endpoints/:id — disables an endpoint, without changing its secret', async () => {
    const created = await httpCall(
      app,
      'POST',
      `${BASE}/notification-webhook-endpoints`,
      { url: 'https://receiver.example.com/toggle-me' },
      AUTH
    );
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/notification-webhook-endpoints/${created.body.id}`,
      { enabled: false },
      AUTH
    );
    expect(res.status).toBe(200);
    expect(res.body.enabled).toBe(false);
    expect(res.body).not.toHaveProperty('secret');
  });

  it('PATCH /notification-webhook-endpoints/:id with regenerateSecret — returns a NEW secret, once', async () => {
    const created = await httpCall(
      app,
      'POST',
      `${BASE}/notification-webhook-endpoints`,
      { url: 'https://receiver.example.com/rotate-me' },
      AUTH
    );
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/notification-webhook-endpoints/${created.body.id}`,
      { regenerateSecret: true },
      AUTH
    );
    expect(res.status).toBe(200);
    expect(typeof res.body.secret).toBe('string');
    expect(res.body.secret).not.toBe(created.body.secret);
  });

  it("PATCH /notification-webhook-endpoints/:id — another tenant's id → 404, never leaks whether it exists", async () => {
    const created = await httpCall(
      app,
      'POST',
      `${BASE}/notification-webhook-endpoints`,
      { url: 'https://receiver.example.com/cross-tenant' },
      AUTH
    );
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/notification-webhook-endpoints/${created.body.id}`,
      { enabled: false },
      { 'x-tenant-id': OTHER_TENANT, 'x-employee-id': OTHER_EMPLOYEE }
    );
    expect(res.status).toBe(404);
  });

  it('DELETE /notification-webhook-endpoints/:id — removes it; a second delete 404s', async () => {
    const created = await httpCall(
      app,
      'POST',
      `${BASE}/notification-webhook-endpoints`,
      { url: 'https://receiver.example.com/delete-me' },
      AUTH
    );
    const first = await httpCall(
      app,
      'DELETE',
      `${BASE}/notification-webhook-endpoints/${created.body.id}`,
      undefined,
      AUTH
    );
    expect(first.status).toBe(200);

    const second = await httpCall(
      app,
      'DELETE',
      `${BASE}/notification-webhook-endpoints/${created.body.id}`,
      undefined,
      AUTH
    );
    expect(second.status).toBe(404);
  });

  it('raiseEvent (service) → GET /notifications shows the resulting in-app delivery for the recipient', async () => {
    const service = app.get(NotificationsService);
    await service.raiseEvent({
      tenantId: TENANT,
      eventType: 'subscription.entitlement_changed',
      dedupKey: 'subscription.entitlement_changed:e2e-1',
      title: 'Entitlement promenjen',
      body: 'Modul Inventory je uključen',
      recipientEmployeeIds: [EMPLOYEE, OTHER_EMPLOYEE],
    });

    const res = await httpCall(app, 'GET', `${BASE}/notifications`, undefined, AUTH);
    expect(res.status).toBe(200);
    // Paginated envelope (same shape as the payments/orders list endpoints).
    expect(res.body).toMatchObject({ page: 1, pageSize: 50 });
    expect(Array.isArray(res.body.items)).toBe(true);
    const match = res.body.items.find(
      (n: Row) => n.eventType === 'subscription.entitlement_changed'
    );
    expect(match).toBeDefined();
    expect(match.deliveryStatus).toBe('delivered');
    expect(match.status).toBe('active');
  });

  it('PATCH /notifications/:deliveryId/ack — acknowledges a delivery belonging to the caller', async () => {
    const listRes = await httpCall(app, 'GET', `${BASE}/notifications`, undefined, AUTH);
    const delivery = listRes.body.items[0];
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/notifications/${delivery.deliveryId}/ack`,
      undefined,
      AUTH
    );
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('delivered');
  });

  it('PATCH /notifications/:deliveryId/ack — a delivery belonging to another tenant is not visible → 404', async () => {
    const listRes = await httpCall(app, 'GET', `${BASE}/notifications`, undefined, AUTH);
    const delivery = listRes.body.items[0];
    const res = await httpCall(
      app,
      'PATCH',
      `${BASE}/notifications/${delivery.deliveryId}/ack`,
      undefined,
      {
        'x-tenant-id': OTHER_TENANT,
        'x-employee-id': EMPLOYEE,
      }
    );
    expect(res.status).toBe(404);
  });

  it('recovery flow: a recovered firing flips the event to RECOVERED and is visible via GET /notifications?status=recovered', async () => {
    const service = app.get(NotificationsService);
    await service.raiseEvent({
      tenantId: TENANT,
      eventType: 'kds.station_offline',
      dedupKey: 'kds.station_offline:e2e-station',
      title: 'Kitchen offline',
      recipientEmployeeIds: [EMPLOYEE],
    });
    await service.raiseEvent({
      tenantId: TENANT,
      eventType: 'kds.station_offline',
      dedupKey: 'kds.station_offline:e2e-station',
      title: 'Kitchen online',
      recovered: true,
      recipientEmployeeIds: [EMPLOYEE],
    });

    const res = await httpCall(
      app,
      'GET',
      `${BASE}/notifications?status=recovered`,
      undefined,
      AUTH
    );
    expect(res.status).toBe(200);
    expect(
      res.body.items.some(
        (n: Row) => n.eventType === 'kds.station_offline' && n.status === 'recovered'
      )
    ).toBe(true);
    // The status filter is now a SQL predicate, not a post-fetch JS filter —
    // so nothing ACTIVE may come back, and `total` must reflect the filter.
    expect(res.body.items.every((n: Row) => n.status === 'recovered')).toBe(true);
    expect(res.body.total).toBe(res.body.items.length);
  });

  it('GET /notifications — pageSize bounds the result set and the envelope reports the true total', async () => {
    const service = app.get(NotificationsService);
    for (let i = 0; i < 5; i += 1) {
      await service.raiseEvent({
        tenantId: TENANT,
        eventType: 'subscription.entitlement_changed',
        dedupKey: `subscription.entitlement_changed:page-${i}`,
        title: `Paged ${i}`,
        recipientEmployeeIds: [EMPLOYEE],
      });
    }

    const all = await httpCall(app, 'GET', `${BASE}/notifications`, undefined, AUTH);
    expect(all.body.total).toBeGreaterThanOrEqual(5);

    const firstPage = await httpCall(
      app,
      'GET',
      `${BASE}/notifications?page=1&pageSize=2`,
      undefined,
      AUTH
    );
    expect(firstPage.status).toBe(200);
    expect(firstPage.body.items).toHaveLength(2);
    expect(firstPage.body.pageSize).toBe(2);
    // `total` counts every matching row, not just the page.
    expect(firstPage.body.total).toBe(all.body.total);
    expect(firstPage.body.pageCount).toBe(Math.ceil(all.body.total / 2));

    const secondPage = await httpCall(
      app,
      'GET',
      `${BASE}/notifications?page=2&pageSize=2`,
      undefined,
      AUTH
    );
    expect(secondPage.body.items).toHaveLength(2);
    const firstIds = firstPage.body.items.map((n: Row) => n.deliveryId);
    expect(secondPage.body.items.some((n: Row) => firstIds.includes(n.deliveryId))).toBe(false);
  });

  it('GET /notifications — rejects an out-of-range pageSize at the validation layer', async () => {
    const res = await httpCall(app, 'GET', `${BASE}/notifications?pageSize=5000`, undefined, AUTH);
    expect(res.status).toBe(400);
  });
});
