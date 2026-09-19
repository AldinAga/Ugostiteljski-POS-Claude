import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Post,
  Put,
  Query,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { ObjectStorageService } from '../storage/object-storage.service';
import { PlatformService } from './platform.service';
import { UpdateLoginBackgroundDto } from './platform.dto';

const MAX_IMAGE_SIZE_BYTES = 8 * 1024 * 1024;
const ALLOWED_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/**
 * `/platform/login-background` write routes reachable from admin-web's OWN authenticated
 * session (normal JwtAuthGuard + TenancyGuard + PermissionGuard chain -- no @SkipAuth here,
 * unlike PlatformController/CentralPlatformController), gated on `settings.manage`, the same
 * permission admin-web's own Postavke page already requires for tenant profile/branding
 * edits. Coexists with PlatformController's public GET on the identical base path -- Nest
 * routes by method+path, and that controller declares no PUT/POST/DELETE here, so there is no
 * collision.
 *
 * IMPORTANT PRODUCT NOTE, not just an implementation detail: platform_login_background is a
 * SINGLE platform-wide row (see schema/index.ts), shared by every tenant's admin-web login
 * screen AND central-admin-web's own. Granting `settings.manage` tenants write access here
 * means ANY tenant's owner can change what EVERY OTHER tenant (and the central operator) sees
 * on their own login screen -- acceptable for a single-operator/private deployment (what this
 * was built for), but a real cross-tenant blast-radius concern the moment this codebase is
 * ever offered as a genuine multi-tenant SaaS to unrelated restaurant owners. Revisit then.
 */
@ApiTags('platform')
@Controller('platform')
export class TenantPlatformController {
  constructor(
    private readonly platformService: PlatformService,
    private readonly objectStorage: ObjectStorageService
  ) {}

  @Put('login-background')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Set the login-screen background mode/content' })
  @ApiResponse({ status: 200, description: 'Saved' })
  async updateLoginBackground(@Body() data: UpdateLoginBackgroundDto) {
    return this.platformService.updateLoginBackground(data);
  }

  @Post('login-background/image')
  @RequirePermission('settings.manage')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_IMAGE_SIZE_BYTES } }))
  @ApiConsumes('multipart/form-data')
  @ApiBody({ schema: { type: 'object', properties: { file: { type: 'string', format: 'binary' } } } })
  @ApiOperation({ summary: 'Upload one login-background photo' })
  @ApiResponse({ status: 200, description: 'Uploaded and appended' })
  async uploadImage(
    @UploadedFile() file?: { buffer: Buffer; mimetype: string; originalname: string }
  ) {
    if (!file) {
      throw new BadRequestException('No file uploaded (expected multipart field "file")');
    }
    if (!ALLOWED_IMAGE_MIME_TYPES.has(file.mimetype)) {
      throw new BadRequestException(
        `Unsupported content type "${file.mimetype}". Allowed: ${[...ALLOWED_IMAGE_MIME_TYPES].join(', ')}`
      );
    }
    const extension = file.originalname.includes('.')
      ? file.originalname.slice(file.originalname.lastIndexOf('.'))
      : '';
    const key = `platform/login-background/${Date.now()}-${Math.random().toString(36).slice(2)}${extension}`;
    const uploaded = await this.objectStorage.uploadObject(key, file.buffer, file.mimetype);
    return this.platformService.addImage(uploaded.url);
  }

  @Delete('login-background/image')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Remove one login-background photo' })
  @ApiResponse({ status: 200, description: 'Removed' })
  async removeImage(@Query('url') url: string) {
    if (!url) throw new BadRequestException('Missing required query param "url"');
    return this.platformService.removeImage(url);
  }
}
