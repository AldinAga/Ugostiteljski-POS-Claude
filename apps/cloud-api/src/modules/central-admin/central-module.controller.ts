import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CentralModuleService } from './central-module.service';

/**
 * `/central/modules` — the static `@pos/module-registry` catalog, central-admin only.
 * Same guard bypass pattern as the rest of `CentralAdminModule` (see
 * CentralTenantController for the detailed rationale).
 */
@ApiTags('central-modules')
@Controller('central/modules')
@SkipTenancy()
@SkipAuth()
@UseGuards(CentralAuthGuard)
export class CentralModuleController {
  constructor(private readonly moduleService: CentralModuleService) {}

  @Get()
  async list() {
    const data = this.moduleService.listCatalog();
    return {
      data,
      total: data.length,
      page: 1,
      pageSize: data.length,
      totalPages: 1,
    };
  }
}
