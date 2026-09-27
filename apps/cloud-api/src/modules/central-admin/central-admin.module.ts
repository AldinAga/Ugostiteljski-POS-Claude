import { Module } from '@nestjs/common';
import { CentralAuthModule } from '../central-auth/central-auth.module';
import { SubscriptionModule } from '../subscription/subscription.module';
import { TenantModule } from '../tenant/tenant.module';
import { AuditModule } from '../audit/audit.module';
import { CentralTenantController } from './central-tenant.controller';
import { CentralTenantService } from './central-tenant.service';
import { CentralPlanController } from './central-plan.controller';
import { CentralPlanService } from './central-plan.service';
import { CentralSubscriptionController } from './central-subscription.controller';
import { CentralSubscriptionService } from './central-subscription.service';
import { CentralModuleController } from './central-module.controller';
import { CentralModuleService } from './central-module.service';
import { CentralEntitlementController } from './central-entitlement.controller';
import { CentralEntitlementService } from './central-entitlement.service';
import { CentralDeviceController } from './central-device.controller';
import { CentralDeviceService } from './central-device.service';
import { CentralHealthController } from './central-health.controller';
import { CentralHealthService } from './central-health.service';
import { CentralEntitlementKeyController } from './central-entitlement-key.controller';
import { CentralEntitlementKeyService } from './central-entitlement-key.service';
import { CentralLocationController } from './central-location.controller';
import { CentralLocationService } from './central-location.service';
import { CentralAuditController } from './central-audit.controller';
import { CentralAuditService } from './central-audit.service';
import { CentralCrashReportController } from './central-crash-report.controller';
import { CentralCrashReportService } from './central-crash-report.service';

/**
 * Registers all real CRUD resources for the Central Subscription Platform admin
 * surface (Phase 7): `/central/tenants`, `/central/plans`, `/central/subscriptions`,
 * `/central/modules`, `/central/entitlements`, `/central/devices`,
 * `/central/locations`, `/central/audit`, `/central/health/summary`,
 * `/central/crash-reports`. All controllers are guarded by CentralAuthGuard
 * (imported from CentralAuthModule) and bypass the tenant-scoped global guard chain
 * via @SkipTenancy()+@SkipAuth(), matching the pattern established by
 * CentralAuthController.
 *
 * Reuses SubscriptionModule's SubscriptionService/EntitlementService rather than
 * duplicating subscription lifecycle, entitlement-signing, or module-registry
 * validation logic.
 */
@Module({
  imports: [CentralAuthModule, SubscriptionModule, TenantModule, AuditModule],
  controllers: [
    CentralTenantController,
    CentralPlanController,
    CentralSubscriptionController,
    CentralModuleController,
    CentralEntitlementController,
    CentralDeviceController,
    CentralHealthController,
    CentralEntitlementKeyController,
    CentralLocationController,
    CentralAuditController,
    CentralCrashReportController,
  ],
  providers: [
    CentralTenantService,
    CentralPlanService,
    CentralSubscriptionService,
    CentralModuleService,
    CentralEntitlementService,
    CentralDeviceService,
    CentralHealthService,
    CentralEntitlementKeyService,
    CentralLocationService,
    CentralAuditService,
    CentralCrashReportService,
  ],
  exports: [
    CentralTenantService,
    CentralPlanService,
    CentralSubscriptionService,
    CentralModuleService,
    CentralEntitlementService,
    CentralDeviceService,
    CentralHealthService,
    CentralEntitlementKeyService,
    CentralLocationService,
    CentralAuditService,
    CentralCrashReportService,
  ],
})
export class CentralAdminModule {}
