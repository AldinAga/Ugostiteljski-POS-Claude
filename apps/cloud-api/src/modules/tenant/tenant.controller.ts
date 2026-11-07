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
  ForbiddenException,
  NotFoundException,
  Req,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { TenantService } from './tenant.service';
import { ApiTags, ApiOperation, ApiResponse, ApiConsumes, ApiBody } from '@nestjs/swagger';
import { UpdateTenantDto } from './tenant.dto';
import { SkipTenancy } from '../../common/guards';
import { AllowKdsTerminal, RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';

// Logos only — keep this generous but bounded (5 MB) and image-only. Not a
// generic file-upload endpoint.
const MAX_LOGO_SIZE_BYTES = 5 * 1024 * 1024;
const ALLOWED_LOGO_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml']);

type TenantRequest = { tenantId?: string };
type UploadedLogo = { buffer: Buffer; mimetype: string; originalname: string; size: number };

// This controller is @SkipTenancy(): its :id is not a `tenantId` selector, so
// TenancyGuard never compares it. Every handler therefore pins the id to the
// caller's authenticated tenant here, or any tenant owner could read, rename,
// suspend or re-brand another tenant by guessing its id. Restaurants are
// created and listed across tenants only by Centralni admin.
function ownTenantId(request: TenantRequest): string {
  const tenantId = String(request?.tenantId ?? '').trim();
  if (!tenantId) throw new ForbiddenException('Authenticated tenant required');
  return tenantId;
}

function assertOwnTenant(id: string, request: TenantRequest): string {
  if (id !== ownTenantId(request)) {
    throw new ForbiddenException('Tenant does not match authenticated tenant');
  }
  return id;
}

@ApiTags('tenants')
@Controller('tenants')
@SkipTenancy()
@RequireModule('tenancy')
export class TenantController {
  constructor(private readonly tenantService: TenantService) {}

  // No POST /tenants. A tenant token belongs to one tenant, so minting another
  // tenant from it is a platform act: restaurants come from Centralni admin
  // (parent-link provisioning).

  @Get()
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: "List the caller's own tenant" })
  @ApiResponse({ status: 200, description: 'List of tenants' })
  async findAll(@Req() request: TenantRequest) {
    const tenant = await this.tenantService.findById(ownTenantId(request));
    return tenant ? [tenant] : [];
  }

  // The restaurant's name and logo for the till, the kitchen screen and the owner app, which show
  // them in their headers. Only the three display fields leave here, never the tenant row: a
  // kitchen screen has no employee behind it, and it needs nothing else. The tenant is the
  // caller's own (from the token, or from the screen's gateway for a kitchen screen); there is no
  // id to pin. No @RequirePermission, so @AllowKdsTerminal is what lets a kitchen screen in.
  @Get('me/branding')
  @AllowKdsTerminal()
  @ApiOperation({ summary: "The caller's own restaurant name and logo" })
  @ApiResponse({ status: 200, description: 'Name, logo URL and primary colour (null when unset)' })
  async ownBranding(@Req() request: TenantRequest) {
    const tenant = await this.tenantService.findById(ownTenantId(request));
    if (!tenant) throw new NotFoundException('Tenant not found');
    const branding = (tenant.branding ?? {}) as Record<string, unknown>;
    const text = (value: unknown) => (typeof value === 'string' && value ? value : null);
    return {
      name: tenant.name,
      logoUrl: text(branding.logoUrl),
      primaryColor: text(branding.primaryColor),
    };
  }

  // No @RequirePermission: every admin-web login reads its own tenant's name and
  // branding (DashboardSidebar -> useTenant), whatever its role. The id is pinned
  // to the caller's tenant below, so this is "read my own company header", not a
  // lookup. Writes keep settings.manage. Allowlisted in
  // require-permission-coverage.spec.ts.
  @Get(':id')
  @ApiOperation({ summary: 'Get tenant by ID' })
  @ApiResponse({ status: 200, description: 'Tenant found' })
  @ApiResponse({ status: 404, description: 'Tenant not found' })
  async findById(@Param('id') id: string, @Req() request: TenantRequest) {
    return this.tenantService.findById(assertOwnTenant(id, request));
  }

  @Get('slug/:slug')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Get tenant by slug' })
  @ApiResponse({ status: 200, description: 'Tenant found' })
  @ApiResponse({ status: 404, description: 'Tenant not found' })
  async findBySlug(@Param('slug') slug: string, @Req() request: TenantRequest) {
    const tenant = await this.tenantService.findBySlug(slug);
    // The slug is only known after the lookup, so the check follows it. A
    // foreign slug answers exactly like an unknown one (404), so the route is
    // not an oracle for which slugs other tenants use.
    if (!tenant || tenant.id !== ownTenantId(request)) {
      throw new NotFoundException('Tenant not found');
    }
    return tenant;
  }

  @Put(':id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Update tenant' })
  @ApiResponse({ status: 200, description: 'Tenant updated successfully' })
  async update(
    @Param('id') id: string,
    @Body() data: UpdateTenantDto,
    @Req() request: TenantRequest
  ) {
    return this.tenantService.update(assertOwnTenant(id, request), data);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Delete (suspend) tenant' })
  @ApiResponse({ status: 204, description: 'Tenant suspended' })
  async delete(@Param('id') id: string, @Req() request: TenantRequest) {
    await this.tenantService.delete(assertOwnTenant(id, request));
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
    @UploadedFile() file: UploadedLogo | undefined,
    @Req() request: TenantRequest
  ) {
    assertOwnTenant(id, request);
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
    @UploadedFile() file: UploadedLogo | undefined,
    @Req() request: TenantRequest
  ) {
    assertOwnTenant(id, request);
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
