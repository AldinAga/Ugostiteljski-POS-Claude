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
import { TableService } from './table.service';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CreateTableDto, UpdateTableDto, UpdateTableStatusDto } from './tenant.dto';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';

@ApiTags('tables')
@Controller('tables')
@RequireModule('tenancy')
export class TableController {
  constructor(private readonly tableService: TableService) {}

  @Post()
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Create a new table in an area' })
  @ApiResponse({ status: 201, description: 'Table created successfully' })
  async create(@Body() data: CreateTableDto) {
    return this.tableService.create(data);
  }

  @Get()
  @ApiOperation({ summary: 'List tables, optionally filtered by areaId and activeOnly' })
  @ApiResponse({ status: 200, description: 'List of tables' })
  async findAll(@Query('areaId') areaId?: string, @Query('activeOnly') activeOnly?: string) {
    if (!areaId) throw new Error('areaId query parameter is required');
    const onlyActive = activeOnly === 'true';
    return this.tableService.findByArea(areaId, onlyActive);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get table by ID' })
  @ApiResponse({ status: 200, description: 'Table found' })
  @ApiResponse({ status: 404, description: 'Table not found' })
  async findById(@Param('id') id: string) {
    return this.tableService.findById(id);
  }

  @Put(':id/status')
  @ApiOperation({ summary: 'Update table status' })
  @ApiResponse({ status: 200, description: 'Table status updated' })
  async updateStatus(@Param('id') id: string, @Body() body: UpdateTableStatusDto) {
    return this.tableService.updateStatus(id, body.status);
  }

  @Put(':id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Update table' })
  @ApiResponse({ status: 200, description: 'Table updated successfully' })
  async update(@Param('id') id: string, @Body() data: UpdateTableDto) {
    return this.tableService.update(id, data);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Delete (deactivate) table' })
  @ApiResponse({ status: 204, description: 'Table deactivated' })
  async delete(@Param('id') id: string) {
    await this.tableService.delete(id);
  }
}
