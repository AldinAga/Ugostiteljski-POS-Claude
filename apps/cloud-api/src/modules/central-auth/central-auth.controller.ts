import { Body, Controller, Post, UnauthorizedException } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthService } from './central-auth.service';

@Controller('central/auth')
@SkipTenancy()
export class CentralAuthController {
  constructor(private readonly centralAuthService: CentralAuthService) {}

  @Post('login')
  @SkipAuth()
  // Cross-tenant, central-admin brute-force target — the highest-value login
  // endpoint in the system and reachable with no prior auth. Same strict
  // limit as the tenant-scoped login endpoints: 5 attempts / 60s.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async login(@Body() body: { email?: string; password?: string }) {
    if (!body?.email || !body?.password) {
      throw new UnauthorizedException('email and password are required');
    }
    const { token, expiresIn } = await this.centralAuthService.login(body.email, body.password);
    return { token, expiresIn };
  }
}
