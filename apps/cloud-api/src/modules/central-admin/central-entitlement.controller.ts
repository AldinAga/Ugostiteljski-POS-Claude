import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { EntitlementService } from '../subscription/entitlement.service';
import { AuditService } from '../audit/audit.service';
import { CentralEntitlementService } from './central-entitlement.service';
import { CentralPaginationQueryDto } from './central-admin.dto';
import { centralAuditActor } from './central-audit-actor';

/**
 * `/central/entitlements` — central-admin only, cross-tenant paginated entitlement
 * revision history. Same guard bypass pattern as the rest of `CentralAdminModule`.
 */
@ApiTags('central-entitlements')
@Controller('central/entitlements')
@SkipTenancy()
@SkipAuth()
@UseGuards(CentralAuthGuard)
export class CentralEntitlementController {
  constructor(
    private readonly entitlementService: CentralEntitlementService,
    private readonly entitlements: EntitlementService,
    private readonly audit: AuditService
  ) {}

  @Get()
  async list(@Query() query: CentralPaginationQueryDto) {
    return this.entitlementService.list({ page: query.page, pageSize: query.pageSize });
  }

  /**
   * Revoke a signed entitlement snapshot (remote kill switch). Moved here from the
   * tenant-token `POST /entitlements/revoke/:id`, where any authenticated employee of
   * any tenant could revoke any tenant's licence by id: revocation is a platform
   * operator's act, so it takes the central-admin principal. An unknown id is a 404,
   * never a 204 for a revocation that did not happen, and every revocation lands in
   * the revoked tenant's audit log with the central admin as actor.
   */
  @Post(':id/revoke')
  @HttpCode(HttpStatus.NO_CONTENT)
  async revoke(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: any) {
    const revoked = await this.entitlements.revokeSnapshot(id);
    if (!revoked) throw new NotFoundException('Entitlement snapshot not found');
    await this.audit.log({
      ...centralAuditActor(request),
      tenantId: revoked.tenantId,
      action: 'entitlement.revoked',
      resourceType: 'entitlement_snapshot',
      resourceId: id,
    });
  }
}
