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
import { LegalEntityService } from './legal-entity.service';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CreateLegalEntityDto, UpdateLegalEntityDto } from './tenant.dto';
import { RequireModule } from '../../common/guards/module.decorator';

@ApiTags('legal-entities')
@Controller('legal-entities')
@RequireModule('tenancy')
export class LegalEntityController {
  constructor(private readonly legalEntityService: LegalEntityService) {}

  @Post()
  @ApiOperation({ summary: 'Create a new legal entity for a tenant' })
  @ApiResponse({ status: 201, description: 'Legal entity created successfully' })
  async create(@Body() data: CreateLegalEntityDto) {
    return this.legalEntityService.create(data);
  }

  @Get()
  @ApiOperation({ summary: 'List legal entities, optionally filtered by tenantId' })
  @ApiResponse({ status: 200, description: 'List of legal entities' })
  async findAll(@Query('tenantId') tenantId?: string) {
    if (tenantId) {
      return this.legalEntityService.findByTenant(tenantId);
    }
    throw new Error('tenantId query parameter is required');
  }

  @Get('default/:tenantId')
  @ApiOperation({ summary: 'Get default legal entity for a tenant' })
  @ApiResponse({ status: 200, description: 'Default legal entity' })
  @ApiResponse({ status: 404, description: 'No default legal entity found' })
  async findDefault(@Param('tenantId') tenantId: string) {
    return this.legalEntityService.findDefaultForTenant(tenantId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get legal entity by ID' })
  @ApiResponse({ status: 200, description: 'Legal entity found' })
  @ApiResponse({ status: 404, description: 'Legal entity not found' })
  async findById(@Param('id') id: string) {
    return this.legalEntityService.findById(id);
  }

  @Put(':id')
  @ApiOperation({ summary: 'Update legal entity' })
  @ApiResponse({ status: 200, description: 'Legal entity updated successfully' })
  async update(@Param('id') id: string, @Body() data: UpdateLegalEntityDto) {
    return this.legalEntityService.update(id, data);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete legal entity (blocked if locations linked)' })
  @ApiResponse({ status: 204, description: 'Legal entity deleted' })
  async delete(@Param('id') id: string) {
    await this.legalEntityService.delete(id);
  }
}
