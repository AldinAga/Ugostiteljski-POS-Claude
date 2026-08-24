import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CentralAuditService } from './central-audit.service';
import { ListCentralAuditDto } from './central-admin.dto';

/**
 * `/central/audit?tenantId=&q=` — central-admin only, cross-tenant paginated read of
 * the real `audit_logs` table, newest first. Read-only by design: audit rows are
 * append-only and written exclusively by `AuditService`; there is deliberately no
 * write/delete route here. Same guard bypass pattern as the rest of
 * `CentralAdminModule`.
 */
@ApiTags('central-audit')
@Controller('central/audit')
@SkipTenancy()
@SkipAuth()
@UseGuards(CentralAuthGuard)
export class CentralAuditController {
  constructor(private readonly auditService: CentralAuditService) {}

  @Get()
  async list(@Query() query: ListCentralAuditDto) {
    return this.auditService.list({
      tenantId: query.tenantId,
      q: query.q,
      page: query.page,
      pageSize: query.pageSize,
    });
  }
}
