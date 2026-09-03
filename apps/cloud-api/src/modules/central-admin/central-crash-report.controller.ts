import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CentralCrashReportService } from './central-crash-report.service';
import { ListCrashReportsDto } from './central-admin.dto';

/**
 * `/central/crash-reports` — central-admin only, read-only view of
 * `crash_reports` (Task 1's schema; written exclusively by the anonymous
 * `POST /api/v1/telemetry/crash` ingest route — Task 2). Same guard-bypass
 * pattern as the rest of `CentralAdminModule`: skips the tenant-scoped guard
 * chain via `@SkipTenancy()`+`@SkipAuth()`, then re-gates with
 * `CentralAuthGuard`.
 *
 * Unlike every other `/central/*` list route, `list` is keyset-paginated
 * (`?cursor=&limit=`, `{ items, pagination }` envelope from `@pos/contracts`)
 * rather than offset-paginated (`?page=&pageSize=`) — see
 * `CentralCrashReportService`'s header comment for why.
 */
@ApiTags('central-crash-reports')
@Controller('central/crash-reports')
@SkipTenancy()
@SkipAuth()
@UseGuards(CentralAuthGuard)
export class CentralCrashReportController {
  constructor(private readonly crashReportService: CentralCrashReportService) {}

  @Get()
  async list(@Query() query: ListCrashReportsDto) {
    return this.crashReportService.list({
      app: query.app,
      from: query.from,
      to: query.to,
      cursor: query.cursor,
      limit: query.limit,
    });
  }

  @Get(':id')
  async getById(@Param('id') id: string) {
    return this.crashReportService.getById(id);
  }
}
