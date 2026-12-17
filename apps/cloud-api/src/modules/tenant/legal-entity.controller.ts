import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Req,
  HttpCode,
  HttpStatus,
  NotFoundException,
} from '@nestjs/common';
import { LegalEntityService } from './legal-entity.service';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CreateLegalEntityDto, UpdateLegalEntityDto } from './tenant.dto';
import { RequireModule } from '../../common/guards/module.decorator';
import { tenantOf } from '../../common/tenant/tenant-of';
import { RequirePermission } from '../../common/guards/permissions.decorator';

// Class-level: a legal entity (tax id, registration number, fiscal identity) is
// company administration in every one of its routes, reads included -- the same
// settings.manage that guards location writes, which need an entity picked.
@ApiTags('legal-entities')
@Controller('legal-entities')
@RequireModule('tenancy')
@RequirePermission('settings.manage')
export class LegalEntityController {
  constructor(private readonly legalEntityService: LegalEntityService) {}

  @Post()
  @ApiOperation({ summary: 'Create a new legal entity for the authenticated tenant' })
  @ApiResponse({ status: 201, description: 'Legal entity created successfully' })
  async create(@Req() request: any, @Body() data: CreateLegalEntityDto) {
    return this.legalEntityService.create(data, tenantOf(request));
  }

  @Get()
  @ApiOperation({ summary: 'List legal entities for the authenticated tenant' })
  @ApiResponse({ status: 200, description: 'List of legal entities' })
  async findAll(@Req() request: any) {
    return this.legalEntityService.findByTenant(tenantOf(request));
  }

  // No :tenantId path segment: the client naming its own tenant here duplicated
  // a check TenancyGuard already performs, and produced a 403 (via the guard)
  // instead of anything this route controlled. The tenant is always the
  // authenticated one.
  @Get('default')
  @ApiOperation({ summary: 'Get default legal entity for the authenticated tenant' })
  @ApiResponse({ status: 200, description: 'Default legal entity' })
  @ApiResponse({ status: 404, description: 'No default legal entity found' })
  async findDefault(@Req() request: any) {
    return this.legalEntityService.findDefaultForTenant(tenantOf(request));
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get legal entity by ID' })
  @ApiResponse({ status: 200, description: 'Legal entity found' })
  @ApiResponse({ status: 404, description: 'Legal entity not found' })
  async findById(@Req() request: any, @Param('id') id: string) {
    const entity = await this.legalEntityService.findById(id, tenantOf(request));
    if (!entity) throw new NotFoundException('Legal entity not found');
    return entity;
  }

  @Put(':id')
  @ApiOperation({ summary: 'Update legal entity' })
  @ApiResponse({ status: 200, description: 'Legal entity updated successfully' })
  async update(@Req() request: any, @Param('id') id: string, @Body() data: UpdateLegalEntityDto) {
    return this.legalEntityService.update(id, data, tenantOf(request));
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete legal entity (blocked if locations linked)' })
  @ApiResponse({ status: 204, description: 'Legal entity deleted' })
  async delete(@Req() request: any, @Param('id') id: string) {
    await this.legalEntityService.delete(id, tenantOf(request));
  }
}
