import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthService, CentralLoginResult } from './central-auth.service';
import { CentralAuthGuard } from './central-auth.guard';
import { CentralAdminId } from './central-auth.decorator';
import { CsrfService, ProxyIdentityService, SessionCookieService } from '../../common/auth';
import { TurnstileService } from '../platform/turnstile.service';

@Controller('central/auth')
@SkipTenancy()
export class CentralAuthController {
  constructor(
    private readonly centralAuthService: CentralAuthService,
    private readonly proxyIdentity: ProxyIdentityService,
    private readonly sessionCookies: SessionCookieService,
    private readonly csrfService: CsrfService,
    private readonly turnstileService: TurnstileService
  ) {}

  @Post('login')
  @SkipAuth()
  @Header('Cache-Control', 'no-store')
  // Cross-tenant, central-admin brute-force target — the highest-value login
  // endpoint in the system and reachable with no prior auth. Same strict
  // limit as the tenant-scoped login endpoints: 5 attempts / 60s.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async login(
    @Body() body: { email?: string; password?: string; turnstileToken?: string },
    @Req() request?: Request,
    @Res({ passthrough: true }) response?: Response
  ) {
    if (!body?.email || !body?.password) {
      throw new UnauthorizedException('email and password are required');
    }
    // Same "only active when both keys are configured, and never fake a pass" reasoning as
    // AuthController.login — see TurnstileService's own doc comment.
    if (await this.turnstileService.isEnabled()) {
      const ok = await this.turnstileService.verify(body.turnstileToken, request?.ip);
      if (!ok) throw new UnauthorizedException('Turnstile verifikacija nije uspela.');
    }
    const result = await this.centralAuthService.login(body.email, body.password);
    return this.maybeStartBrowserSession(result, request, response);
  }

  @Post('mfa/verify')
  @SkipAuth()
  @Header('Cache-Control', 'no-store')
  // Now the real brute-force target once an attacker already has valid
  // email+password (which alone no longer suffices): a 6-digit TOTP code
  // has only 10^6 possibilities, so this needs its own strict limit,
  // independent of and at least as strict as the login endpoint's.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async verifyMfa(
    @Body() body: { pendingToken?: string; code?: string },
    @Req() request?: Request,
    @Res({ passthrough: true }) response?: Response
  ) {
    if (!body?.pendingToken || !body?.code) {
      throw new UnauthorizedException('pendingToken and code are required');
    }
    const result = await this.centralAuthService.verifyMfaLogin(body.pendingToken, body.code);
    return this.maybeStartBrowserSession(result, request, response);
  }

  @Get('me')
  @SkipAuth()
  @UseGuards(CentralAuthGuard)
  @Header('Cache-Control', 'no-store')
  async me(@Req() request: any) {
    return {
      ...(await this.centralAuthService.getCurrentUser(request.centralAdminId)),
      csrfToken: this.csrfService.issue(request.jti),
    };
  }

  @Post('logout')
  @SkipAuth()
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response
  ): Promise<void> {
    const token = this.sessionCookies.readCentral(request);
    const decoded = token ? this.centralAuthService.verifyToken(token) : null;
    if (decoded) this.csrfService.assertRequest(request, decoded.jti);
    this.sessionCookies.clearCentral(response);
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

  private maybeStartBrowserSession(
    result: CentralLoginResult,
    request?: Request,
    response?: Response
  ): CentralLoginResult | { expiresIn: number; csrfToken: string } {
    if (
      !('token' in result) ||
      typeof result.token !== 'string' ||
      !request ||
      !response ||
      !this.proxyIdentity.isCookieCapable(request)
    ) {
      return result;
    }

    this.csrfService.assertTrustedOrigin(request);
    this.sessionCookies.setCentral(response, result.token, result.expiresIn);
    const decoded = this.centralAuthService.verifyToken(result.token)!;
    const sessionResult = { ...result, csrfToken: this.csrfService.issue(decoded.jti) };
    if (!this.proxyIdentity.omitTokenFromLoginBodyEnabled) return sessionResult;

    const { token: _omitted, ...browserResult } = result;
    return { ...browserResult, csrfToken: sessionResult.csrfToken };
  }
}
