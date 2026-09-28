import { Module } from '@nestjs/common';
import { TenantModule } from '../tenant/tenant.module';
import { AnalyticsModule } from '../analytics/analytics.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { OwnerController } from './owner.controller';
import { RestaurantsController } from './restaurants.controller';
import { OwnerService } from './owner.service';
import { OwnerDigestService } from './owner-digest.service';
import { OwnerLiveService } from './owner-live.service';
import { InternalJobsController, INTERNAL_JOB_TOKEN } from './internal-jobs.controller';

@Module({
  imports: [TenantModule, AnalyticsModule, NotificationsModule],
  controllers: [OwnerController, RestaurantsController, InternalJobsController],
  providers: [
    OwnerService,
    OwnerDigestService,
    OwnerLiveService,
    { provide: INTERNAL_JOB_TOKEN, useFactory: () => process.env.INTERNAL_JOB_TOKEN ?? '' },
  ],
  exports: [OwnerService],
})
export class OwnerModule {}
