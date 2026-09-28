import {
  Body,
  Controller,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipTenancy } from '../../common/guards';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { TurnstileService } from '../platform/turnstile.service';
import { DiscoverTenantsDto } from './auth.dto';
import { LoginDiscoveryService } from './login-discovery.service';

/**
 * Separate controller (same `auth` prefix) so AuthController's already long
 * constructor is not touched. Reachable with no prior auth, so it gets the same
 * 5/60s throttle and the same Turnstile gate as POST /auth/login, and the same
 * generic 401 text: a wrong password must look identical whether the email is
 * unknown or present in several tenants.
 */
@ApiTags('auth')
@Controller('auth')
@RequireModule('identity')
export class LoginDiscoveryController {
  constructor(
    private readonly discovery: LoginDiscoveryService,
    private readonly turnstileService: TurnstileService
  ) {}

  @Post('login/discover')
  @ApiOperation({ summary: 'Resolve the tenants an email+password can sign in to' })
  @HttpCode(HttpStatus.OK)
  @SkipAuth()
  @SkipTenancy()
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async discover(@Body() body: DiscoverTenantsDto, @Req() request?: Request) {
    if (await this.turnstileService.isEnabled()) {
      const ok = await this.turnstileService.verify(body.turnstileToken, request?.ip);
      if (!ok) throw new UnauthorizedException('Turnstile verifikacija nije uspela.');
    }
    const tenants = await this.discovery.discover(body.email, body.password);
    if (tenants.length === 0) throw new UnauthorizedException('Invalid email or password');
    return { tenants };
  }
}
