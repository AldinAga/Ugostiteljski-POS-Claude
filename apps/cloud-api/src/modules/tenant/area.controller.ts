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
import { AreaService } from './area.service';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CreateAreaDto, UpdateAreaDto } from './tenant.dto';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';

@ApiTags('areas')
@Controller('areas')
@RequireModule('tenancy')
export class AreaController {
  constructor(private readonly areaService: AreaService) {}

  @Post()
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Create a new area (room/zone) in a location' })
  @ApiResponse({ status: 201, description: 'Area created successfully' })
  async create(@Body() data: CreateAreaDto) {
    return this.areaService.create(data);
  }

  @Get()
  @ApiOperation({ summary: 'List areas, optionally filtered by locationId' })
  @ApiResponse({ status: 200, description: 'List of areas' })
  async findAll(@Query('locationId') locationId?: string) {
    if (locationId) {
      return this.areaService.findByLocation(locationId);
    }
    return this.areaService.findAll();
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get area by ID' })
  @ApiResponse({ status: 200, description: 'Area found' })
  @ApiResponse({ status: 404, description: 'Area not found' })
  async findById(@Param('id') id: string) {
    return this.areaService.findById(id);
  }

  @Put(':id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Update area' })
  @ApiResponse({ status: 200, description: 'Area updated successfully' })
  async update(@Param('id') id: string, @Body() data: UpdateAreaDto) {
    return this.areaService.update(id, data);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Delete (deactivate) area' })
  @ApiResponse({ status: 204, description: 'Area deactivated' })
  async delete(@Param('id') id: string) {
    await this.areaService.delete(id);
  }
}
