import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { EntitlementService } from '../subscription/entitlement.service';
import { CentralEntitlementService } from './central-entitlement.service';
import { CentralPaginationQueryDto } from './central-admin.dto';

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
    private readonly entitlements: EntitlementService
  ) {}

  @Get()
  async list(@Query() query: CentralPaginationQueryDto) {
    return this.entitlementService.list({ page: query.page, pageSize: query.pageSize });
  }

  /**
   * Revoke a signed entitlement snapshot (remote kill switch). Moved here from the
   * tenant-token `POST /entitlements/revoke/:id`, where any authenticated employee of
   * any tenant could revoke any tenant's licence by id: revocation is a platform
   * operator's act, so it takes the central-admin principal.
   */
  @Post(':id/revoke')
  @HttpCode(HttpStatus.NO_CONTENT)
  async revoke(@Param('id') id: string) {
    await this.entitlements.revokeSnapshot(id);
  }
}
