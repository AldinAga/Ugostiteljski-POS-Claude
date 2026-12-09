import { Module } from '@nestjs/common';
import { AnalyticsController } from './analytics.controller';
import { AnalyticsService } from './analytics.service';
import { FiscalAnalyticsService } from './fiscal-analytics.service';

@Module({
  controllers: [AnalyticsController],
  providers: [AnalyticsService, FiscalAnalyticsService],
  exports: [AnalyticsService],
})
export class AnalyticsModule {}
