import { Module } from '@nestjs/common';
import { TelemetryController } from './telemetry.controller';
import { CrashReportService } from './crash-report.service';
import { CrashReportingEnabledGuard } from './crash-reporting-enabled.guard';
import { CrashThrottleGuard } from './crash-throttle.guard';

/**
 * Client crash reporting ingest (docs/crash-reporting.md, PLAN.md B2).
 * `DatabaseModule` is `@Global()` so `DRIZZLE_DB` needs no explicit import
 * here (same pattern as `sync.module.ts`).
 */
@Module({
  controllers: [TelemetryController],
  providers: [CrashReportService, CrashReportingEnabledGuard, CrashThrottleGuard],
})
export class TelemetryModule {}
