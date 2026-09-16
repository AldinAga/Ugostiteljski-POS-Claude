import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  HttpCode,
  HttpStatus,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { TenantService } from './tenant.service';
import { ApiTags, ApiOperation, ApiResponse, ApiConsumes, ApiBody } from '@nestjs/swagger';
import { CreateTenantDto, UpdateTenantDto } from './tenant.dto';
import { SkipTenancy } from '../../common/guards';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';

// Logos only — keep this generous but bounded (5 MB) and image-only. Not a
// generic file-upload endpoint.
const MAX_LOGO_SIZE_BYTES = 5 * 1024 * 1024;
const ALLOWED_LOGO_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml']);

@ApiTags('tenants')
@Controller('tenants')
@SkipTenancy()
@RequireModule('tenancy')
export class TenantController {
  constructor(private readonly tenantService: TenantService) {}

  @Post()
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Create a new tenant' })
  @ApiResponse({ status: 201, description: 'Tenant created successfully' })
  async create(@Body() data: CreateTenantDto) {
    return this.tenantService.create(data);
  }

  @Get()
  @ApiOperation({ summary: 'List all tenants' })
  @ApiResponse({ status: 200, description: 'List of tenants' })
  async findAll() {
    return this.tenantService.findAll();
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get tenant by ID' })
  @ApiResponse({ status: 200, description: 'Tenant found' })
  @ApiResponse({ status: 404, description: 'Tenant not found' })
  async findById(@Param('id') id: string) {
    return this.tenantService.findById(id);
  }

  @Get('slug/:slug')
  @ApiOperation({ summary: 'Get tenant by slug' })
  @ApiResponse({ status: 200, description: 'Tenant found' })
  @ApiResponse({ status: 404, description: 'Tenant not found' })
  async findBySlug(@Param('slug') slug: string) {
    return this.tenantService.findBySlug(slug);
  }

  @Put(':id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Update tenant' })
  @ApiResponse({ status: 200, description: 'Tenant updated successfully' })
  async update(@Param('id') id: string, @Body() data: UpdateTenantDto) {
    return this.tenantService.update(id, data);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Delete (suspend) tenant' })
  @ApiResponse({ status: 204, description: 'Tenant suspended' })
  async delete(@Param('id') id: string) {
    await this.tenantService.delete(id);
  }

  @Post(':id/branding/logo')
  @RequirePermission('settings.manage')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_LOGO_SIZE_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @ApiOperation({ summary: "Upload a tenant's branding logo to object storage" })
  @ApiResponse({
    status: 200,
    description: 'Logo uploaded; tenant.branding updated with the new key/URL',
  })
  @ApiResponse({ status: 400, description: 'Missing file, wrong content type, or file too large' })
  @ApiResponse({ status: 503, description: 'Object storage is not configured' })
  async uploadLogo(
    @Param('id') id: string,
    @UploadedFile() file?: { buffer: Buffer; mimetype: string; originalname: string; size: number }
  ) {
    if (!file) {
      throw new BadRequestException('No file uploaded (expected multipart field "file")');
    }
    if (!ALLOWED_LOGO_MIME_TYPES.has(file.mimetype)) {
      throw new BadRequestException(
        `Unsupported content type "${file.mimetype}". Allowed: ${[...ALLOWED_LOGO_MIME_TYPES].join(', ')}`
      );
    }

    return this.tenantService.uploadBrandingLogo(id, file);
  }

  @Post(':id/branding/background')
  @RequirePermission('settings.manage')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_LOGO_SIZE_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: { file: { type: 'string', format: 'binary' } },
    },
  })
  @ApiOperation({ summary: "Upload a tenant's guest-web menu background photo" })
  @ApiResponse({
    status: 200,
    description: 'Background uploaded; tenant.branding updated with the new key/URL',
  })
  @ApiResponse({ status: 400, description: 'Missing file, wrong content type, or file too large' })
  async uploadBackground(
    @Param('id') id: string,
    @UploadedFile() file?: { buffer: Buffer; mimetype: string; originalname: string; size: number }
  ) {
    if (!file) {
      throw new BadRequestException('No file uploaded (expected multipart field "file")');
    }
    if (!ALLOWED_LOGO_MIME_TYPES.has(file.mimetype)) {
      throw new BadRequestException(
        `Unsupported content type "${file.mimetype}". Allowed: ${[...ALLOWED_LOGO_MIME_TYPES].join(', ')}`
      );
    }

    return this.tenantService.uploadBrandingBackground(id, file);
  }
}
