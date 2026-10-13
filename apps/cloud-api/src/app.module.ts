import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { ThrottlerModule, ThrottlerGuard } from '@nestjs/throttler';
import { parseConfig, AppConfig } from './config';
import { DatabaseModule } from './database/database.module';
import { StorageModule } from './modules/storage/storage.module';
import { HealthModule } from './modules/health/health.module';
import { AuthModule } from './modules/auth/auth.module';
import { TenantModule } from './modules/tenant/tenant.module';
import { AuditModule } from './modules/audit/audit.module';
import { SubscriptionModule } from './modules/subscription/subscription.module';
import { CatalogModule } from './modules/catalog/catalog.module';
import { OrdersModule } from './modules/orders/orders.module';
import { GuestModule } from './modules/guest/guest.module';
import { GuestRequestsModule } from './modules/guest-requests/guest-requests.module';
import { DeliveryModule } from './modules/delivery/delivery.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { KdsModule } from './modules/kds/kds.module';
import { ShiftsModule } from './modules/shifts/shifts.module';
import { InventoryModule } from './modules/inventory/inventory.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { NotificationsModule } from './modules/notifications/notifications.module';
import { OwnerModule } from './modules/owner/owner.module';
import { ParentLinkModule } from './modules/parent-link/parent-link.module';
import { DevicesModule } from './modules/devices/devices.module';
import { SyncModule } from './modules/sync/sync.module';
import { TelemetryModule } from './modules/telemetry/telemetry.module';
import { CentralAuthModule } from './modules/central-auth/central-auth.module';
import { CentralAdminModule } from './modules/central-admin/central-admin.module';
import { DemoTenantModule } from './modules/demo-tenant/demo-tenant.module';
import { PlatformModule } from './modules/platform/platform.module';
import { CorrelationIdMiddleware } from './common/middleware/correlation-id.middleware';
import { RequestLoggingMiddleware } from './common/middleware/request-logging.middleware';
import { ErrorFilter } from './common/filters/error.filter';
import { TenancyGuard } from './common/guards/tenancy.guard';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { GuestTokenGuard } from './common/guards/guest-token.guard';
import { PermissionGuard } from './common/guards/permission.guard';
import { ModuleGuard } from './common/guards/module.guard';
import { LicenceGuard } from './modules/licence/licence.guard';
import { LicenceModule } from './modules/licence/licence.module';
import { IdempotencyModule } from './common/idempotency/idempotency.module';
import { IdempotencyInterceptor } from './common/idempotency/idempotency.interceptor';
import { MetricsModule } from './modules/metrics/metrics.module';
import { MetricsMiddleware } from './modules/metrics/metrics.middleware';
import { CsrfInterceptor, ProxyIdentityGuard, SessionAuthModule } from './common/auth';

@Module({
  imports: [
    // Configuration
    ConfigModule.forRoot({
      isGlobal: true,
      validate: (env): AppConfig => parseConfig(env as any),
      envFilePath: ['.env.local', '.env'],
    }),
    SessionAuthModule,

    // Global rate limiting. Default: 100 requests / 60s per IP+route-set.
    // Brute-force-sensitive endpoints (login/PIN endpoints) override this
    // with a stricter @Throttle() on the route itself — see auth.controller.ts,
    // employee.controller.ts (verify-pin) and central-auth.controller.ts.
    ThrottlerModule.forRoot([
      {
        name: 'default',
        ttl: 60_000,
        limit: 100,
      },
    ]),

    // Database
    DatabaseModule,

    // Object storage (S3-compatible) — global, optional (see config.schema.ts
    // `objectStorage`). ObjectStorageService itself checks configuration at
    // call time and throws a clear 503 if unset, so importing this module
    // unconditionally is safe even when object storage isn't configured.
    StorageModule,

    // Feature modules
    HealthModule,
    AuthModule,
    TenantModule,
    AuditModule,
    SubscriptionModule,
    LicenceModule,
    CatalogModule,
    OrdersModule,
    GuestModule,
    GuestRequestsModule,
    DeliveryModule,
    PaymentsModule,
    KdsModule,
    ShiftsModule,
    InventoryModule,
    AnalyticsModule,
    NotificationsModule,
    OwnerModule,
    ParentLinkModule,
    DevicesModule,
    SyncModule,
    // Client crash-report ingest (docs/crash-reporting.md). Always
    // registered — CrashReportingEnabledGuard, not module wiring, is what
    // keeps POST /api/v1/telemetry/crash disabled by default (404) until
    // CRASH_REPORTING_ENABLED=true. See telemetry.module.ts.
    TelemetryModule,
    IdempotencyModule,
    CentralAuthModule,
    CentralAdminModule,
    DemoTenantModule,
    PlatformModule,
    MetricsModule,
  ],
  providers: [
    // Global error filter
    {
      provide: APP_FILTER,
      useClass: ErrorFilter,
    },
    // Global rate-limit guard — runs FIRST in the guard chain, before
    // TenancyGuard/JwtAuthGuard/etc. A flood of requests (or a brute-force
    // login attempt) gets rejected with 429 before any tenancy resolution,
    // auth verification, or DB work happens. Per-route limits are set via
    // @Throttle() (see auth.controller.ts, employee.controller.ts,
    // central-auth.controller.ts) which override the ThrottlerModule.forRoot
    // default declared above.
    {
      provide: APP_GUARD,
      useClass: ThrottlerGuard,
    },
    // Proxy route-class trust boundary. Enforcement is rollout-gated; known
    // identities are still classified while disabled for cookie negotiation.
    {
      provide: APP_GUARD,
      useClass: ProxyIdentityGuard,
    },
    // JWT must establish tenant identity before TenancyGuard validates any
    // client-supplied selector against it.
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    // QR-guest containment, directly after JwtAuthGuard (which sets guestTableId):
    // a guest session token is refused on every route not marked @GuestAllowed(),
    // before any tenancy/subscription/permission work. See guest-token.guard.ts.
    {
      provide: APP_GUARD,
      useClass: GuestTokenGuard,
    },
    // Global tenancy guard
    {
      provide: APP_GUARD,
      useClass: TenancyGuard,
    },
    // Global licence hard-lock guard (state from Centralni admin), between JwtAuthGuard and PermissionGuard
    {
      provide: APP_GUARD,
      useClass: LicenceGuard,
    },
    // Global module-entitlement guard, between LicenceGuard and
    // PermissionGuard. No-op unless a route/controller has @RequireModule().
    {
      provide: APP_GUARD,
      useClass: ModuleGuard,
    },
    // Global RBAC permission guard
    {
      provide: APP_GUARD,
      useClass: PermissionGuard,
    },
    // CSRF runs before any handler/interceptor that can perform application
    // work. It observes authMethod after the complete guard chain has run.
    {
      provide: APP_INTERCEPTOR,
      useClass: CsrfInterceptor,
    },
    // Global idempotency interceptor — no-op unless the handler has @Idempotent(...)
    {
      provide: APP_INTERCEPTOR,
      useClass: IdempotencyInterceptor,
    },
  ],
})
export class AppModule {
  configure(consumer: any) {
    consumer
      .apply(CorrelationIdMiddleware, RequestLoggingMiddleware, MetricsMiddleware)
      .forRoutes('*');
  }
}
