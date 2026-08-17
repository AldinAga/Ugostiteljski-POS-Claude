import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CentralEntitlementService } from './central-entitlement.service';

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
  constructor(private readonly entitlementService: CentralEntitlementService) {}

  @Get()
  async list(@Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    return this.entitlementService.list({
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
    });
  }
}
