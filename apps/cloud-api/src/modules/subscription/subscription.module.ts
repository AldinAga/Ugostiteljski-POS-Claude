import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { Ed25519Service } from '../../common/crypto/ed25519.service';
import { EntitlementSignerService } from './entitlement-signer.service';
import { EntitlementService } from './entitlement.service';
import { PlanService } from './plan.service';
import { SubscriptionService } from './subscription.service';
import { SubscriptionSnapshotGuard } from './subscription.guard';
import { SubscriptionWebhookSignatureService } from './subscription-webhook-signature.service';
import { PlanController } from './plan.controller';
import { SubscriptionController } from './subscription.controller';
import { EntitlementController } from './entitlement.controller';
import { NotificationsModule } from '../notifications/notifications.module';

// NotificationsModule only imports ConfigModule (see notifications.module.ts)
// — it does not import SubscriptionModule (directly or transitively) — so this
// import is a plain DAG edge, not a cycle; no forwardRef() needed.
@Module({
  imports: [ConfigModule, NotificationsModule],
  providers: [
    Ed25519Service,
    EntitlementSignerService,
    EntitlementService,
    PlanService,
    SubscriptionService,
    SubscriptionSnapshotGuard,
    SubscriptionWebhookSignatureService,
  ],
  controllers: [PlanController, SubscriptionController, EntitlementController],
  exports: [
    Ed25519Service,
    EntitlementSignerService,
    EntitlementService,
    PlanService,
    SubscriptionService,
    SubscriptionSnapshotGuard,
    SubscriptionWebhookSignatureService,
  ],
})
export class SubscriptionModule {}
