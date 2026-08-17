import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { parseConfig, AppConfig } from './config';
import { DatabaseModule } from './database/database.module';
import { HealthModule } from './modules/health/health.module';
import { AuthModule } from './modules/auth/auth.module';
import { TenantModule } from './modules/tenant/tenant.module';
import { AuditModule } from './modules/audit/audit.module';
import { SubscriptionModule } from './modules/subscription/subscription.module';
import { CatalogModule } from './modules/catalog/catalog.module';
import { OrdersModule } from './modules/orders/orders.module';
import { PaymentsModule } from './modules/payments/payments.module';
import { KdsModule } from './modules/kds/kds.module';
import { InventoryModule } from './modules/inventory/inventory.module';
import { AnalyticsModule } from './modules/analytics/analytics.module';
import { DevicesModule } from './modules/devices/devices.module';
import { SyncModule } from './modules/sync/sync.module';
import { CentralAuthModule } from './modules/central-auth/central-auth.module';
import { CentralAdminModule } from './modules/central-admin/central-admin.module';
import { CorrelationIdMiddleware } from './common/middleware/correlation-id.middleware';
import { RequestLoggingMiddleware } from './common/middleware/request-logging.middleware';
import { ErrorFilter } from './common/filters/error.filter';
import { TenancyGuard } from './common/guards/tenancy.guard';
import { JwtAuthGuard } from './common/guards/jwt-auth.guard';
import { PermissionGuard } from './common/guards/permission.guard';
import { ModuleGuard } from './common/guards/module.guard';
import { SubscriptionSnapshotGuard } from './modules/subscription/subscription.guard';
import { IdempotencyModule } from './common/idempotency/idempotency.module';
import { IdempotencyInterceptor } from './common/idempotency/idempotency.interceptor';

@Module({
  imports: [
    // Configuration
    ConfigModule.forRoot({
      isGlobal: true,
      validate: (env): AppConfig => parseConfig(env as any),
      envFilePath: ['.env.local', '.env'],
    }),

    // Database
    DatabaseModule,

    // Feature modules
    HealthModule,
    AuthModule,
    TenantModule,
    AuditModule,
    SubscriptionModule,
    CatalogModule,
    OrdersModule,
    PaymentsModule,
    KdsModule,
    InventoryModule,
    AnalyticsModule,
    DevicesModule,
    SyncModule,
    IdempotencyModule,
    CentralAuthModule,
    CentralAdminModule,
  ],
  providers: [
    // Global error filter
    {
      provide: APP_FILTER,
      useClass: ErrorFilter,
    },
    // Global tenancy guard
    {
      provide: APP_GUARD,
      useClass: TenancyGuard,
    },
    // Global JWT auth guard (must run after TenancyGuard, before RBAC/subscription guards)
    {
      provide: APP_GUARD,
      useClass: JwtAuthGuard,
    },
    // Global subscription hard-lock guard, between JwtAuthGuard and PermissionGuard
    {
      provide: APP_GUARD,
      useClass: SubscriptionSnapshotGuard,
    },
    // Global module-entitlement guard, between SubscriptionSnapshotGuard and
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
      .apply(CorrelationIdMiddleware, RequestLoggingMiddleware)
      .forRoutes('*');
  }
}