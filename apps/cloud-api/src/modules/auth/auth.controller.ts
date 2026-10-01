import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { SkipTenancy } from '../../common/guards';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { EmployeeService } from './employee.service';
import { AuthTokenService } from './auth-token.service';
import { RbacService } from './rbac.service';
import { EmployeeAssertionService } from './employee-assertion.service';
import { LoginDto, RegisterDto } from './auth.dto';
import { CsrfService, ProxyIdentityService, SessionCookieService } from '../../common/auth';
import { TurnstileService } from '../platform/turnstile.service';
import { RequirePermission } from '../../common/guards/permissions.decorator';

@ApiTags('auth')
@Controller('auth')
@RequireModule('identity')
/**
 * `@SkipTenancy()` used to sit HERE, on the class.
 *
 * It is correct for the three handlers that genuinely precede tenancy —
 * register, login and logout, which run before a session exists. It was wrong
 * as a class-wide default: every route added to this controller inherited it
 * silently, losing `TenancyGuard`'s check that a client-supplied tenant
 * selector agrees with the authenticated one. `me` and `issueWsTicket` never
 * needed it (JwtAuthGuard sets `request.tenantId` for both), and a fourth route
 * added tomorrow would have gained the exemption without anyone choosing it.
 *
 * Narrowed to the three that ask for it. Costs nothing, and removes a default
 * that can only ever weaken.
 */
export class AuthController {
  constructor(
    private readonly employeeService: EmployeeService,
    private readonly authTokenService: AuthTokenService,
    private readonly rbacService: RbacService,
    private readonly proxyIdentity: ProxyIdentityService,
    private readonly sessionCookies: SessionCookieService,
    private readonly csrfService: CsrfService,
    private readonly turnstileService: TurnstileService,
    private readonly employeeAssertions: EmployeeAssertionService
  ) {}

  @Post('register')
  @ApiOperation({ summary: 'Placeholder - tenant/employee onboarding not yet implemented' })
  @HttpCode(HttpStatus.CREATED)
  @SkipAuth()
  @SkipTenancy()
  register(@Body() _data: RegisterDto) {
    return {
      message: 'Registration endpoint placeholder',
      implemented: false,
    };
  }

  @Post('login')
  @ApiOperation({ summary: 'Email + password login for web/admin users' })
  @HttpCode(HttpStatus.OK)
  @SkipAuth()
  @SkipTenancy()
  @Header('Cache-Control', 'no-store')
  // Brute-force target, reachable with no prior auth (@SkipAuth) — stricter
  // than the global default: 5 attempts / 60s per tracker.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async login(
    @Body() body: LoginDto,
    @Req() request?: Request,
    @Res({ passthrough: true }) response?: Response
  ) {
    // Only active when an operator has actually configured BOTH keys (and the FTP kill
    // switch isn't dropped) -- see TurnstileService's own doc comment. Checked before
    // touching credentials at all, so a bot can't burn through password guesses just
    // because it skips sending a token.
    if (await this.turnstileService.isEnabled()) {
      const ok = await this.turnstileService.verify(body.turnstileToken, request?.ip);
      if (!ok) throw new UnauthorizedException('Turnstile verifikacija nije uspela.');
    }

    const employee = await this.employeeService.verifyPassword(
      body.tenantId,
      body.email,
      body.password
    );
    if (!employee) {
      throw new UnauthorizedException('Invalid email or password');
    }
    const { token, expiresIn } = this.authTokenService.issueAccessToken(
      employee.id,
      employee.tenantId
    );
    const result = {
      accessToken: token,
      expiresIn,
      employee: {
        id: employee.id,
        firstName: employee.firstName,
        lastName: employee.lastName,
        email: employee.email,
      },
    };
    if (!request || !response || !this.proxyIdentity.isCookieCapable(request)) return result;

    this.csrfService.assertTrustedOrigin(request);
    this.sessionCookies.setTenant(request, response, token, expiresIn);
    const sessionResult = {
      ...result,
      csrfToken: this.csrfService.issue(this.authTokenService.verifyAccessToken(token)!.jti),
    };
    if (!this.proxyIdentity.omitTokenFromLoginBodyEnabled) return sessionResult;

    const { accessToken: _omitted, ...browserResult } = result;
    return {
      ...browserResult,
      csrfToken: sessionResult.csrfToken,
    };
  }

  @Get('me')
  @ApiOperation({ summary: 'Current authenticated employee + effective permissions' })
  @Header('Cache-Control', 'no-store')
  async me(@Req() request: any) {
    const employee = await this.employeeService.findById(request.employeeId, request.tenantId);
    const [permissions, isDemo] = await Promise.all([
      this.rbacService.getEffectivePermissions(request.tenantId, request.employeeId),
      this.employeeService.isDemoTenant(request.tenantId),
    ]);
    return {
      id: employee.id,
      firstName: employee.firstName,
      lastName: employee.lastName,
      email: employee.email,
      tenantId: employee.tenantId,
      permissions,
      // pos-web, kds-web and admin-web render the DEMO chip from this.
      tenant: { isDemo },
      csrfToken: this.csrfService.issue(request.jti),
    };
  }

  // No @RequirePermission: two different staff apps need a ticket -- kds-web
  // (board, kds.orders.view) and pos-web (order-ready / guest-request pushes,
  // orders.read) -- and a route can name only one key. The ticket merely
  // authenticates the socket; KdsGateway checks the matching permission on every
  // subscription frame. Allowlisted in require-permission-coverage.spec.ts.
  @Post('ws-ticket')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async issueWsTicket(@Req() request: any) {
    // A ticket carries only employee + tenant, so exchanging a QR-guest token for
    // one would launder away the guestTableId claim and let the guest pass as staff
    // on /ws/kds. Guests have no WebSocket use at all (they poll).
    if (request.guestTableId) {
      throw new ForbiddenException('Gost ne može otvoriti vezu osoblja.');
    }
    return this.authTokenService.issueWsTicket(request.employeeId, request.tenantId);
  }

  // No @RequirePermission: any logged-in employee may hold one; it states WHICH void permissions
  // they have (possibly none), and the Site Gateway enforces them offline. Allowlisted in
  // require-permission-coverage.spec.ts. Identity and tenant come from the session, never input.
  @Post('gateway-assertion')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async issueGatewayAssertion(@Req() request: any) {
    // Same reason as ws-ticket: a QR-guest token must not be laundered into a staff statement.
    if (request.guestTableId) {
      throw new ForbiddenException('Gost ne može dobiti potvrdu zaposlenog.');
    }
    return this.employeeAssertions.issue(request.tenantId, request.employeeId);
  }

  @Post('logout')
  @SkipAuth()
  @SkipTenancy()
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response
  ): Promise<void> {
    const token = this.sessionCookies.readTenant(request);
    const decoded = token ? this.authTokenService.verifyAccessToken(token) : null;
    if (decoded) this.csrfService.assertRequest(request, decoded.jti);
    this.sessionCookies.clearTenant(request, response);
  }
}
