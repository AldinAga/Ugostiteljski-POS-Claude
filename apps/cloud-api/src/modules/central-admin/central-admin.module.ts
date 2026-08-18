import { Module } from '@nestjs/common';
import { CentralAuthModule } from '../central-auth/central-auth.module';
import { SubscriptionModule } from '../subscription/subscription.module';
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

/**
 * Registers all real CRUD resources for the Central Subscription Platform admin
 * surface (Phase 7): `/central/tenants`, `/central/plans`, `/central/subscriptions`,
 * `/central/modules`, `/central/entitlements`, `/central/devices`,
 * `/central/health/summary`. All controllers are guarded by CentralAuthGuard
 * (imported from CentralAuthModule) and bypass the tenant-scoped global guard chain
 * via @SkipTenancy()+@SkipAuth(), matching the pattern established by
 * CentralAuthController.
 *
 * Reuses SubscriptionModule's SubscriptionService/EntitlementService rather than
 * duplicating subscription lifecycle, entitlement-signing, or module-registry
 * validation logic.
 */
@Module({
  imports: [CentralAuthModule, SubscriptionModule],
  controllers: [
    CentralTenantController,
    CentralPlanController,
    CentralSubscriptionController,
    CentralModuleController,
    CentralEntitlementController,
    CentralDeviceController,
    CentralHealthController,
    CentralEntitlementKeyController,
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
  ],
})
export class CentralAdminModule {}
