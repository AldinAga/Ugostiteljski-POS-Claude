import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CentralLocationService } from './central-location.service';
import { ListCentralLocationsDto } from './central-admin.dto';

/**
 * `/central/locations?tenantId=&q=` — central-admin only, cross-tenant paginated
 * location view. Read-only: location CRUD stays in the tenant-scoped
 * `LocationController`. Both filters are applied in the database over the whole
 * table (not over the returned page), so `total`/`totalPages` describe the filtered
 * set the caller is paging through. Same guard bypass pattern as the rest of
 * `CentralAdminModule`.
 */
@ApiTags('central-locations')
@Controller('central/locations')
@SkipTenancy()
@SkipAuth()
@UseGuards(CentralAuthGuard)
export class CentralLocationController {
  constructor(private readonly locationService: CentralLocationService) {}

  @Get()
  async list(@Query() query: ListCentralLocationsDto) {
    return this.locationService.list({
      tenantId: query.tenantId,
      q: query.q,
      page: query.page,
      pageSize: query.pageSize,
    });
  }
}
