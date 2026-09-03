import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CrashReportDto } from './crash-report.dto';
import { CrashReportService } from './crash-report.service';
import { CrashReportingEnabledGuard } from './crash-reporting-enabled.guard';
import { CrashThrottleGuard } from './crash-throttle.guard';

/**
 * POST /api/v1/telemetry/crash — docs/crash-reporting.md's contract.
 *
 * `@SkipAuth()` + `@SkipTenancy()`: decorator mechanics only cited from
 * `sync.controller.ts` (../sync/sync.controller.ts) — NOT an auth precedent.
 * `sync.controller.ts`'s route skips the GLOBAL guards precisely so a SECOND
 * gate (`SyncDeviceAuthGuard`, a per-device credential check) can run
 * instead; it is never actually unauthenticated. This route has no such
 * second gate — there is no credential a browser tab crashing before login
 * could ever present (PLAN.md B2, docs/crash-reporting.md: "a crash in the
 * auth bootstrap — the case that matters most — happens before a token
 * exists"). That absence of a second gate is exactly why every other control
 * on this route (DTO validation bounding every field, server-side route
 * templating, redaction, the 64 KB pre-parse body limit mounted in main.ts,
 * the two-tier throttle below, and CrashReportingEnabledGuard keeping this
 * off by default) has to carry the full weight that `SyncDeviceAuthGuard`
 * carries for `/sync/events` — there, PLAN.md B2 says "that is the whole
 * reason B2's limits and validation carry the weight."
 *
 * Guard order: CrashReportingEnabledGuard (404 while disabled — see its own
 * header comment for why 404 and not 503) runs before CrashThrottleGuard, so
 * a disabled deployment does not spend its rate-limit budget rejecting
 * requests it was always going to reject. Both run AFTER the global
 * `ThrottlerGuard` (APP_GUARD, app.module.ts) since Nest evaluates
 * `APP_GUARD` providers before any route-level `@UseGuards()`.
 *
 * The 64 KB pre-parse body-size ceiling is NOT enforced here — see
 * src/common/middleware/crash-ingest-body-limit.middleware.ts and its mount
 * point in main.ts for why a route/DTO-level check is too late for that.
 */
@ApiTags('telemetry')
@Controller('telemetry')
export class TelemetryController {
  constructor(private readonly crashReportService: CrashReportService) {}

  @Post('crash')
  @SkipAuth()
  @SkipTenancy()
  @UseGuards(CrashReportingEnabledGuard, CrashThrottleGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Ingest one client crash report (unauthenticated, disabled by default)',
  })
  @ApiResponse({
    status: 202,
    description: 'Stored (new incident, or merged into an existing one)',
  })
  @ApiResponse({ status: 400, description: 'Payload failed validation' })
  @ApiResponse({ status: 404, description: 'Route disabled (CRASH_REPORTING_ENABLED is not set)' })
  @ApiResponse({ status: 413, description: 'Body exceeds the 64 KB pre-parse limit' })
  @ApiResponse({ status: 429, description: 'Rate limit exceeded (short- or long-window)' })
  async ingestCrash(@Body() dto: CrashReportDto): Promise<void> {
    await this.crashReportService.upsert(dto);
  }
}
