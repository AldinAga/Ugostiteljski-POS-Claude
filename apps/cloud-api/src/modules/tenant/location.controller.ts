import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Query,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { LocationService } from './location.service';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CreateLocationDto, UpdateLocationDto } from './tenant.dto';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';

@ApiTags('locations')
@Controller('locations')
@RequireModule('tenancy')
export class LocationController {
  constructor(private readonly locationService: LocationService) {}

  @Post()
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Create a new location for a tenant' })
  @ApiResponse({ status: 201, description: 'Location created successfully' })
  async create(@Body() data: CreateLocationDto) {
    return this.locationService.create(data);
  }

  @Get()
  @ApiOperation({ summary: 'List locations, optionally filtered by tenantId and activeOnly' })
  @ApiResponse({ status: 200, description: 'List of locations' })
  async findAll(@Query('tenantId') tenantId?: string, @Query('activeOnly') activeOnly?: string) {
    if (!tenantId) throw new Error('tenantId query parameter is required');
    const onlyActive = activeOnly === 'true';
    return this.locationService.findByTenant(tenantId, onlyActive);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get location by ID' })
  @ApiResponse({ status: 200, description: 'Location found' })
  @ApiResponse({ status: 404, description: 'Location not found' })
  async findById(@Param('id') id: string) {
    return this.locationService.findById(id);
  }

  @Put(':id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Update location' })
  @ApiResponse({ status: 200, description: 'Location updated successfully' })
  async update(@Param('id') id: string, @Body() data: UpdateLocationDto) {
    return this.locationService.update(id, data);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Delete (deactivate) location' })
  @ApiResponse({ status: 204, description: 'Location deactivated' })
  async delete(@Param('id') id: string) {
    await this.locationService.delete(id);
  }
}
