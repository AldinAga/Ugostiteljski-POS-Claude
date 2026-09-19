import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Post,
  Put,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBody, ApiConsumes, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { ObjectStorageService } from '../storage/object-storage.service';
import { PlatformService } from './platform.service';
import { TurnstileService } from './turnstile.service';
import { UpdateLoginBackgroundDto, UpdateTurnstileDto } from './platform.dto';

const MAX_IMAGE_SIZE_BYTES = 8 * 1024 * 1024;
const ALLOWED_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/**
 * `/central/platform/login-background` -- central-admin only (CentralAuthGuard), same
 * guard-bypass pattern as the rest of CentralAdminModule. See PlatformController's own doc
 * comment for why the read side is a separate, unprefixed, fully public controller instead
 * of one controller with per-method guards.
 */
@ApiTags('platform')
@Controller('central/platform')
@SkipTenancy()
@SkipAuth()
@UseGuards(CentralAuthGuard)
export class CentralPlatformController {
  constructor(
    private readonly platformService: PlatformService,
    private readonly objectStorage: ObjectStorageService,
    private readonly turnstileService: TurnstileService
  ) {}

  @Put('login-background')
  @ApiOperation({ summary: 'Set the login-screen background mode/content' })
  @ApiResponse({ status: 200, description: 'Saved' })
  async updateLoginBackground(@Body() data: UpdateLoginBackgroundDto) {
    return this.platformService.updateLoginBackground(data);
  }

  @Post('login-background/image')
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
  @ApiOperation({ summary: 'Remove one login-background photo' })
  @ApiResponse({ status: 200, description: 'Removed' })
  async removeImage(@Query('url') url: string) {
    if (!url) throw new BadRequestException('Missing required query param "url"');
    return this.platformService.removeImage(url);
  }

  @Get('turnstile')
  @ApiOperation({ summary: 'Admin view of Turnstile config (secret key never returned)' })
  @ApiResponse({ status: 200, description: '{ siteKey, hasSecretKey, killSwitchActive, killSwitchPath }' })
  async getTurnstileConfig() {
    return this.turnstileService.getAdminConfig();
  }

  @Put('turnstile')
  @ApiOperation({ summary: 'Set Cloudflare Turnstile site/secret key' })
  @ApiResponse({ status: 200, description: 'Saved (secret key never returned)' })
  async updateTurnstile(@Body() data: UpdateTurnstileDto) {
    return this.turnstileService.update(data);
  }
}
