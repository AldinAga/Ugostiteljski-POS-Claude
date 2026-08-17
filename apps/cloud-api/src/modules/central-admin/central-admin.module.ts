import { Module } from '@nestjs/common';
import { CentralAuthModule } from '../central-auth/central-auth.module';
import { SubscriptionModule } from '../subscription/subscription.module';
import { CentralTenantController } from './central-tenant.controller';
import { CentralTenantService } from './central-tenant.service';
import { CentralPlanController } from './central-plan.controller';
import { CentralPlanService } from './central-plan.service';
import { CentralSubscriptionController } from './central-subscription.controller';
import { CentralSubscriptionService } from './central-subscription.service';

/**
 * Registers all real CRUD resources for the Central Subscription Platform admin
 * surface (Phase 7): `/central/tenants`, `/central/plans`, `/central/subscriptions`.
 * All controllers are guarded by CentralAuthGuard (imported from CentralAuthModule)
 * and bypass the tenant-scoped global guard chain via @SkipTenancy()+@SkipAuth(),
 * matching the pattern established by CentralAuthController.
 *
 * Reuses SubscriptionModule's SubscriptionService/EntitlementService rather than
 * duplicating subscription lifecycle or entitlement-signing logic.
 */
@Module({
  imports: [CentralAuthModule, SubscriptionModule],
  controllers: [CentralTenantController, CentralPlanController, CentralSubscriptionController],
  providers: [CentralTenantService, CentralPlanService, CentralSubscriptionService],
  exports: [CentralTenantService, CentralPlanService, CentralSubscriptionService],
})
export class CentralAdminModule {}
