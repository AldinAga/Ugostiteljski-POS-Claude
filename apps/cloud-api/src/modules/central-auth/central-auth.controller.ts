import { Body, Controller, Post, UnauthorizedException, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthService } from './central-auth.service';
import { CentralAuthGuard } from './central-auth.guard';
import { CentralAdminId } from './central-auth.decorator';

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
    return this.centralAuthService.login(body.email, body.password);
  }

  @Post('mfa/verify')
  @SkipAuth()
  // Now the real brute-force target once an attacker already has valid
  // email+password (which alone no longer suffices): a 6-digit TOTP code
  // has only 10^6 possibilities, so this needs its own strict limit,
  // independent of and at least as strict as the login endpoint's.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async verifyMfa(@Body() body: { pendingToken?: string; code?: string }) {
    if (!body?.pendingToken || !body?.code) {
      throw new UnauthorizedException('pendingToken and code are required');
    }
    return this.centralAuthService.verifyMfaLogin(body.pendingToken, body.code);
  }

  @Post('mfa/setup')
  // @SkipAuth() bypasses the tenant-scoped global guard chain (as documented on
  // CentralAuthGuard itself) — @UseGuards(CentralAuthGuard) below is the REAL
  // authentication for this route: a valid, non-expired, `scope: 'central_admin'`
  // bearer token is still required, this is not an unauthenticated endpoint.
  @SkipAuth()
  @UseGuards(CentralAuthGuard)
  async setupMfa(@CentralAdminId() centralAdminId: string, @Body() body: { code?: string }) {
    return this.centralAuthService.setupMfa(centralAdminId, body?.code);
  }

  @Post('mfa/confirm')
  @SkipAuth()
  @UseGuards(CentralAuthGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async confirmMfa(@CentralAdminId() centralAdminId: string, @Body() body: { code?: string }) {
    if (!body?.code) {
      throw new UnauthorizedException('code is required');
    }
    return this.centralAuthService.confirmMfa(centralAdminId, body.code);
  }

  @Post('mfa/disable')
  @SkipAuth()
  @UseGuards(CentralAuthGuard)
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async disableMfa(@CentralAdminId() centralAdminId: string, @Body() body: { code?: string }) {
    if (!body?.code) {
      throw new UnauthorizedException('code is required');
    }
    return this.centralAuthService.disableMfa(centralAdminId, body.code);
  }
}
