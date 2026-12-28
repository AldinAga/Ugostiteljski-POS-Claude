import {
  Body,
  ConflictException,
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
import { RejectApiKey, SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { AllowLapsedLicence } from '../../common/guards/lapsed-licence.decorator';
import { SkipLicence } from '../licence/skip-licence.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { EmployeeService } from './employee.service';
import { AuthTokenService } from './auth-token.service';
import { RbacService } from './rbac.service';
import { EmployeeAssertionService } from './employee-assertion.service';
import { LoginDiscoveryService } from './login-discovery.service';
import { LoginDto, RegisterDto } from './auth.dto';
import { CsrfService, ProxyIdentityService, SessionCookieService } from '../../common/auth';
import { TurnstileService } from '../platform/turnstile.service';
import { issueLoginSession } from './login-session';
import { AllowStornoLicence } from '../../common/guards/storno-licence.decorator';
import { AllowKdsTerminal } from '../../common/guards/permissions.decorator';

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
    private readonly employeeAssertions: EmployeeAssertionService,
    private readonly loginDiscovery: LoginDiscoveryService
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

    const tenantId = body.tenantId ?? (await this.resolveTenantFromCredentials(body));
    const employee = await this.employeeService.verifyPassword(tenantId, body.email, body.password);
    if (!employee) {
      throw new UnauthorizedException('Invalid email or password');
    }
    return issueLoginSession(
      {
        authTokenService: this.authTokenService,
        proxyIdentity: this.proxyIdentity,
        sessionCookies: this.sessionCookies,
        csrfService: this.csrfService,
      },
      employee,
      request,
      response
    );
  }

  /**
   * Login without a tenant id: find which restaurant these credentials open.
   *
   * LoginDiscoveryService is the one cross-tenant read; it checks the password against every
   * active account with this e-mail (capped, padded with dummy verifies so timing does not say
   * whether the e-mail exists) and returns ONLY tenants whose password verified. So:
   *  - none  -> the same 401 as a wrong password, never "unknown e-mail";
   *  - one   -> that tenant, and the caller then goes through the ordinary tenant-scoped
   *             verifyPassword, i.e. the same path as an explicit tenantId;
   *  - many  -> 409 listing them, which is safe because each was just proven with the password;
   *             the client re-posts with the chosen tenantId.
   */
  private async resolveTenantFromCredentials(body: LoginDto): Promise<string> {
    const tenants = await this.loginDiscovery.discover(body.email, body.password);
    if (tenants.length === 0) throw new UnauthorizedException('Invalid email or password');
    if (tenants.length > 1) {
      throw new ConflictException({
        code: 'tenant_choice_required',
        message: 'Nalog postoji u više restorana. Izaberite restoran u koji se prijavljujete.',
        tenants: tenants.map((t) => ({ id: t.tenantId, name: t.tenantName })),
      });
    }
    return tenants[0].tenantId;
  }

  @Get('me')
  // Every licence state, NONE included: a locked owner who reloads must still get a session so the
  // app can send them to the subscription page to renew (a 402 here is a dead end).
  @SkipLicence()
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
  //
  // A kitchen screen behind a gateway has no employee, and is allowed here (and nowhere else
  // that names no permission) by @AllowKdsTerminal: its ticket carries the screen and its
  // location, taken from the authenticated terminal, never from the request.
  @RejectApiKey() // a socket ticket is a login a key must not mint
  @Post('ws-ticket')
  @AllowLapsedLicence()
  @AllowKdsTerminal()
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async issueWsTicket(@Req() request: any) {
    // A ticket carries only employee + tenant, so exchanging a QR-guest token for
    // one would launder away the guestTableId claim and let the guest pass as staff
    // on /ws/kds. Guests have no WebSocket use at all (they poll).
    if (request.guestTableId) {
      throw new ForbiddenException('Gost ne može otvoriti vezu osoblja.');
    }
    const terminal = request.gatewayTerminal;
    if (!request.employeeId && terminal?.terminalType === 'kds') {
      return this.authTokenService.issueKdsTerminalWsTicket(terminal.tenantId, {
        terminalId: terminal.terminalId,
        locationId: terminal.locationId,
      });
    }
    return this.authTokenService.issueWsTicket(request.employeeId, request.tenantId);
  }

  // No @RequirePermission: any logged-in employee may hold one; it states WHICH void permissions
  // they have (possibly none), and the Site Gateway enforces them offline. Allowlisted in
  // require-permission-coverage.spec.ts. Identity and tenant come from the session, never input.
  @RejectApiKey() // an offline-void statement for the gateway must come from a person
  @AllowStornoLicence() // the gateway demands it for a storno, which expired/suspended may still do
  @Post('gateway-assertion')
  @HttpCode(HttpStatus.OK)
  @Header('Cache-Control', 'no-store')
  async issueGatewayAssertion(@Req() request: any) {
    // Same reason as ws-ticket: a QR-guest token must not be laundered into a staff statement.
    if (request.guestTableId) {
      throw new ForbiddenException('Gost ne može dobiti potvrdu zaposlenog.');
    }
    // Expired or suspended (LicenceGuard let this route through only for the storno): the statement
    // is cut down to the refund permission and a short life. A valid licence gets the full one.
    return this.employeeAssertions.issue(request.tenantId, request.employeeId, {
      lapsed: request.licence?.state === 'EXPIRED',
    });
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
