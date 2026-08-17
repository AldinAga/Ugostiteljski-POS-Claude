import { Module } from '@nestjs/common';
import { TenantModule } from '../tenant/tenant.module';
import { AnalyticsModule } from '../analytics/analytics.module';
import { OwnerController } from './owner.controller';
import { RestaurantsController } from './restaurants.controller';
import { OwnerService } from './owner.service';

@Module({
  imports: [TenantModule, AnalyticsModule],
  controllers: [OwnerController, RestaurantsController],
  providers: [OwnerService],
  exports: [OwnerService],
})
export class OwnerModule {}
