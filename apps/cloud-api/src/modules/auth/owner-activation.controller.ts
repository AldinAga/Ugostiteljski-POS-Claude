import { Body, Controller, Header, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { CsrfService, ProxyIdentityService, SessionCookieService } from '../../common/auth';
import { SkipTenancy } from '../../common/guards';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { AuthTokenService } from './auth-token.service';
import { issueLoginSession } from './login-session';
import { OwnerActivationService } from './owner-activation.service';

export class OwnerActivationDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  email!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(64)
  code!: string;

  // No MinLength here on purpose: the service answers a short password with the structured
  // 422 `password_too_weak` (and before calling the parent). The upper bound keeps a public
  // endpoint from being made to run argon2 over megabytes.
  @IsString()
  @MaxLength(256)
  password!: string;
}

@ApiTags('auth')
@Controller('auth')
// Same declaration as AuthController. A no-op for this route (ModuleGuard returns early for
// @SkipAuth), kept so the two controllers on /auth cannot drift apart.
@RequireModule('identity')
export class OwnerActivationController {
  constructor(
    private readonly activation: OwnerActivationService,
    private readonly authTokenService: AuthTokenService,
    private readonly proxyIdentity: ProxyIdentityService,
    private readonly sessionCookies: SessionCookieService,
    private readonly csrfService: CsrfService
  ) {}

  // No tenant id in the body or the URL: the restaurant is found from the invite's e-mail at
  // the parent, so a client cannot aim an activation at a tenant of its choosing.
  @Post('owner-activation')
  @ApiOperation({ summary: 'New restaurant owner: e-mail + invite code + new password' })
  @HttpCode(HttpStatus.OK)
  @SkipAuth()
  @SkipTenancy()
  @Header('Cache-Control', 'no-store')
  // Public and guessable-by-design (a short code), so as strict as login.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async activate(
    @Body() body: OwnerActivationDto,
    @Req() request?: Request,
    @Res({ passthrough: true }) response?: Response
  ) {
    const owner = await this.activation.activate(body);
    return issueLoginSession(
      {
        authTokenService: this.authTokenService,
        proxyIdentity: this.proxyIdentity,
        sessionCookies: this.sessionCookies,
        csrfService: this.csrfService,
      },
      owner,
      request,
      response
    );
  }
}
