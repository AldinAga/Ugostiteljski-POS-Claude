import { Module } from '@nestjs/common';
import { AnalyticsController } from './analytics.controller';
import { AnalyticsService } from './analytics.service';
import { FiscalAnalyticsService } from './fiscal-analytics.service';
import { CogsMarginService } from './cogs-margin.service';

@Module({
  controllers: [AnalyticsController],
  providers: [AnalyticsService, FiscalAnalyticsService, CogsMarginService],
  exports: [AnalyticsService],
})
export class AnalyticsModule {}
