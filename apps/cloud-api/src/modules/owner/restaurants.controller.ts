import { Controller, Get, Param, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { OwnerService } from './owner.service';
import { RestaurantListQueryDto } from './owner.dto';

/**
 * `/restaurants` — owner-mobile terminologija za cloud-api "location": tenant
 * može imati više lokacija, owner-mobile ih prikazuje kao "restorane". Sve
 * rute su tenant-scoped preko normalnog JwtAuthGuard/TenancyGuard/PermissionGuard
 * lanca (NE CentralAuthGuard) — `request.tenantId` dolazi iz autentifikovanog
 * tenant zaposlenog (owner-level uloga), nikad iz URL/body parametra.
 */
@ApiTags('owner-restaurants')
@Controller('restaurants')
@RequireModule('analytics')
export class RestaurantsController {
  constructor(private readonly ownerService: OwnerService) {}

  @Get()
  @RequirePermission('owner.restaurants.view')
  @ApiOperation({
    summary: 'Lista lokacija (restorana) tenant-a pozivaoca, sa paginacijom/filterima',
  })
  @ApiResponse({ status: 200, description: 'Paginirana lista restorana' })
  async list(@Query() query: RestaurantListQueryDto, @Req() request: any) {
    return this.ownerService.listRestaurants(request.tenantId, query);
  }

  @Get(':id')
  @RequirePermission('owner.restaurants.view')
  @ApiOperation({ summary: 'Detalji lokacije (restorana), tenant-scoped' })
  @ApiResponse({ status: 200, description: 'Detalji restorana' })
  @ApiResponse({
    status: 404,
    description: 'Restoran nije pronađen (ili ne pripada pozivaocevom tenant-u)',
  })
  async getById(@Param('id') id: string, @Req() request: any) {
    return this.ownerService.getRestaurant(request.tenantId, id);
  }

  @Get(':id/dashboard-stats')
  @RequirePermission('owner.dashboard.view')
  @ApiOperation({ summary: 'Dashboard statistika za jednu lokaciju (restoran)' })
  @ApiResponse({ status: 200, description: 'DashboardStats za restoran' })
  async getDashboardStats(@Param('id') id: string, @Req() request: any) {
    return this.ownerService.getDashboardStatsForRestaurant(request.tenantId, id);
  }

  @Get(':id/today-revenue')
  @RequirePermission('owner.dashboard.view')
  @ApiOperation({ summary: 'Današnji promet i broj narudžbina za jednu lokaciju' })
  @ApiResponse({ status: 200, description: 'Današnji promet' })
  async getTodayRevenue(@Param('id') id: string, @Req() request: any) {
    return this.ownerService.getTodayRevenue(request.tenantId, id);
  }
}
