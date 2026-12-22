import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Query,
  Req,
  HttpCode,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import { LocationService } from './location.service';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CreateLocationDto, UpdateLocationDto } from './tenant.dto';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { tenantOf } from '../../common/tenant/tenant-of';
import { AllowLapsedLicence } from '../../common/guards/lapsed-licence.decorator';
import { AllowBlockedLicence } from '../../common/guards/blocked-licence.decorator';

@ApiTags('locations')
@Controller('locations')
@RequireModule('tenancy')
export class LocationController {
  constructor(private readonly locationService: LocationService) {}

  @Post()
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Create a new location for the authenticated tenant' })
  @ApiResponse({ status: 201, description: 'Location created successfully' })
  async create(@Req() request: any, @Body() data: CreateLocationDto) {
    return this.locationService.create(data, tenantOf(request));
  }

  @Get()
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('venue.view')
  @ApiOperation({
    summary: 'List locations for the authenticated tenant, optionally filtered by activeOnly',
  })
  @ApiResponse({ status: 200, description: 'List of locations' })
  async findAll(@Req() request: any, @Query('activeOnly') activeOnly?: string) {
    const onlyActive = activeOnly === 'true';
    return this.locationService.findByTenant(tenantOf(request), onlyActive);
  }

  @Get(':id')
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('venue.view')
  @ApiOperation({ summary: 'Get location by ID' })
  @ApiResponse({ status: 200, description: 'Location found' })
  @ApiResponse({ status: 404, description: 'Location not found' })
  async findById(@Req() request: any, @Param('id') id: string) {
    // The service answers undefined for a foreign id (other callers rely on that); the route must 404.
    const location = await this.locationService.findById(id, tenantOf(request));
    if (!location) throw new NotFoundException('Location not found');
    return location;
  }

  @Put(':id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Update location' })
  @ApiResponse({ status: 200, description: 'Location updated successfully' })
  async update(@Req() request: any, @Param('id') id: string, @Body() data: UpdateLocationDto) {
    return this.locationService.update(id, data, tenantOf(request));
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Delete (deactivate) location' })
  @ApiResponse({ status: 204, description: 'Location deactivated' })
  async delete(@Req() request: any, @Param('id') id: string) {
    await this.locationService.delete(id, tenantOf(request));
  }
}
