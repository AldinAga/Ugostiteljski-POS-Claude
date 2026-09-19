import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { PlatformService } from './platform.service';
import { TurnstileService } from './turnstile.service';

/**
 * `/platform/login-background` -- genuinely public, no guard at all: admin-web's and
 * central-admin-web's own login screens call this BEFORE anyone is authenticated. Mutating
 * this config is a SEPARATE controller (CentralPlatformController, `/central/platform/...`),
 * gated by CentralAuthGuard like the rest of central-admin -- split into two controllers
 * (rather than one with per-method guards) because central-admin-web's own API proxy
 * (next.config.js `/api/backend/:path* -> .../api/v1/central/:path*`) always prepends
 * `/central`, so the authenticated write routes MUST live under that prefix to be reachable
 * from central-admin-web's normal authenticated client, while this read route must NOT, to
 * stay reachable pre-login.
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
