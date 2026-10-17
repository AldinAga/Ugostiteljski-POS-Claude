import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { PlatformService } from './platform.service';
import { TurnstileService } from './turnstile.service';

/**
 * `/platform/*` -- genuinely public, no guard at all: admin-web's login screen calls these
 * BEFORE anyone is authenticated. Both values come from the environment (see PlatformService
 * and TurnstileService); there is no write route.
 */
@ApiTags('platform')
@Controller('platform')
@SkipTenancy()
@SkipAuth()
export class PlatformController {
  constructor(
    private readonly platformService: PlatformService,
    private readonly turnstileService: TurnstileService
  ) {}

  @Get('login-background')
  @ApiOperation({ summary: 'Public: current login-screen background config' })
  @ApiResponse({ status: 200, description: 'Login background config (empty if never set)' })
  async getLoginBackground() {
    return this.platformService.getLoginBackground();
  }

  @Get('turnstile')
  @ApiOperation({ summary: 'Public: whether the Turnstile widget should render, and the site key' })
  @ApiResponse({ status: 200, description: '{ enabled, siteKey } -- siteKey null unless enabled' })
  async getTurnstileConfig() {
    return this.turnstileService.getPublicConfig();
  }
}
