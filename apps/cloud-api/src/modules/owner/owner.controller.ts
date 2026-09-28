import { Controller, Get, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { OwnerService } from './owner.service';
import { OwnerLiveQueryDto, OwnerRevenueQueryDto } from './owner.dto';
import { OwnerLiveService } from './owner-live.service';

/**
 * `/owner/*` — cross-location owner dashboard for the CALLER'S OWN tenant
 * (an authenticated tenant employee with an owner-level role). This is
 * per-tenant aggregation across that tenant's own locations — NOT
 * cross-tenant like `/central/*` (CentralAuthGuard), and NOT single-location
 * like `/analytics/*`. Auth goes through the normal tenant guard chain
 * (TenancyGuard/JwtAuthGuard/PermissionGuard); `request.tenantId` always
 * comes from the authenticated caller, never from a query/body param.
 */
@ApiTags('owner-dashboard')
@Controller('owner')
@RequireModule('analytics')
export class OwnerController {
  constructor(
    private readonly ownerService: OwnerService,
    private readonly ownerLive: OwnerLiveService
  ) {}

  @Get('live')
  @RequirePermission('owner.dashboard.view')
  @ApiOperation({ summary: 'Zauzeti stolovi i otvoreni zahtevi gostiju, sada' })
  async getLive(@Query() query: OwnerLiveQueryDto, @Req() request: any) {
    return this.ownerLive.getLive(request.tenantId, query.locationId);
  }

  @Get('dashboard')
  @RequirePermission('owner.dashboard.view')
  @ApiOperation({
    summary: 'Owner dashboard: agregirane statistike, restorani i skorašnja aktivnost za tenant',
  })
  @ApiResponse({ status: 200, description: 'OwnerDashboardResponse' })
  async getDashboard(@Req() request: any) {
    return this.ownerService.getOwnerDashboard(request.tenantId);
  }

  @Get('analytics/revenue')
  @RequirePermission('owner.dashboard.view')
  @ApiOperation({
    summary:
      'Dnevna serija prometa/broja narudžbina, preko svih lokacija tenant-a ili jedne (restaurantId)',
  })
  @ApiResponse({ status: 200, description: 'Niz { date, revenue, orders } po poslovnom danu' })
  async getRevenue(@Query() query: OwnerRevenueQueryDto, @Req() request: any) {
    return this.ownerService.getRevenueSeries(request.tenantId, query);
  }
}
