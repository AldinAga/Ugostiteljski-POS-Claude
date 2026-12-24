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
} from '@nestjs/common';
import { AreaService } from './area.service';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CreateAreaDto, UpdateAreaDto } from './tenant.dto';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { AllowApiKey } from '../../common/guards/jwt-auth.decorator';
import { AllowLapsedLicence } from '../../common/guards/lapsed-licence.decorator';
import { AllowBlockedLicence } from '../../common/guards/blocked-licence.decorator';

@ApiTags('areas')
@Controller('areas')
@RequireModule('tenancy')
@AllowApiKey()
export class AreaController {
  constructor(private readonly areaService: AreaService) {}

  @Post()
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Create a new area (room/zone) in a location' })
  @ApiResponse({ status: 201, description: 'Area created successfully' })
  async create(@Body() data: CreateAreaDto, @Req() request: any) {
    // TenancyGuard establishes request.tenantId and throws when it is missing,
    // so this is the authenticated tenant, never a client-supplied one.
    return this.areaService.create(data, request.tenantId);
  }

  @Get()
  @AllowLapsedLicence()
  @AllowBlockedLicence()
  @RequirePermission('venue.view')
  @ApiOperation({ summary: 'List areas, optionally filtered by locationId' })
  @ApiResponse({ status: 200, description: 'List of areas' })
  async findAll(@Req() request: any, @Query('locationId') locationId?: string) {
    if (locationId) {
      return this.areaService.findByLocation(locationId, request.tenantId);
    }
    return this.areaService.findAll(request.tenantId);
  }

  @Get(':id')
  @AllowLapsedLicence()
  @RequirePermission('venue.view')
  @ApiOperation({ summary: 'Get area by ID' })
  @ApiResponse({ status: 200, description: 'Area found' })
  @ApiResponse({ status: 404, description: 'Area not found' })
  async findById(@Param('id') id: string, @Req() request: any) {
    return this.areaService.findById(id, request.tenantId);
  }

  @Put(':id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Update area' })
  @ApiResponse({ status: 200, description: 'Area updated successfully' })
  async update(@Param('id') id: string, @Body() data: UpdateAreaDto, @Req() request: any) {
    return this.areaService.update(id, data, request.tenantId);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Delete (deactivate) area' })
  @ApiResponse({ status: 204, description: 'Area deactivated' })
  async delete(@Param('id') id: string, @Req() request: any) {
    await this.areaService.delete(id, request.tenantId);
  }
}
