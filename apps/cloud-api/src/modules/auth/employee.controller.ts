import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Query,
  Req,
  HttpCode,
  HttpStatus,
  Header,
  Res,
  BadRequestException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { EmployeeService } from './employee.service';
import { AuthTokenService } from './auth-token.service';
import { RbacService } from './rbac.service';
import { PinAttemptLimiter } from './pin-attempt-limiter';
import { matchTerminalPin } from './terminal-pin';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import {
  AssignRoleDto,
  CreateEmployeeDto,
  SetEmployeePinDto,
  UpdateEmployeeDto,
  VerifyManagerPinDto,
  VerifyPinDto,
} from './auth.dto';
import { AllowApiKey, RejectApiKey, SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { AllowKdsTerminal, RequirePermission } from '../../common/guards/permissions.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CsrfService, ProxyIdentityService, SessionCookieService } from '../../common/auth';
import type { GatewayTerminalPrincipal } from '../../common/auth/gateway-terminal.guard';
import { AuditService } from '../audit/audit.service';
import type * as schema from '../../database/schema';

/**
 * The answer to every PIN that did not log anyone in on a paired till. It is the same for a
 * wrong PIN, an employee of another location and a legacy PIN that has no lookup digest, so it
 * is no oracle; it also tells the one person who can be affected by the upgrade what to do. A
 * legacy PIN cannot be named here: without an employee code the server cannot know who typed it.
 */
export const PIN_REFUSED_MESSAGE =
  'PIN nije prihvaćen. Ako ste imali PIN pre nadogradnje, menadžer mora ponovo da ga postavi u Upravljanju lokalom (Zaposleni → Postavi PIN).';

/** The permission that makes a PIN a manager's PIN for the kitchen screen's "PIN menadžera" dialog. */
const MANAGER_PERMISSION = 'settings.manage';

/** An id no employee has, used so a PIN miss still runs the same permission query as a hit. */
const NO_EMPLOYEE_ID = '00000000-0000-0000-0000-000000000000';

/**
 * Sve rute (osim `/verify-pin`, koja je `@SkipAuth`) su tenant-scoped preko
 * normalnog JwtAuthGuard/TenancyGuard/PermissionGuard lanca —
 * `request.tenantId` dolazi iz autentifikovanog tenant zaposlenog, nikad iz
 * URL/body/query parametra.
 */
/** Credential hashes never leave the API, for any caller (they also end up in audit_logs.after). */
export function publicEmployee<T extends Record<string, any>>(row: T) {
  const { pinHash, pinLookup, passwordHash, ...rest } = row;
  void pinHash;
  void pinLookup;
  void passwordHash;
  return rest;
}

@ApiTags('employees')
@Controller('employees')
@RequireModule('identity')
export class EmployeeController {
  constructor(
    private readonly employeeService: EmployeeService,
    private readonly authTokenService: AuthTokenService,
    private readonly proxyIdentity: ProxyIdentityService,
    private readonly sessionCookies: SessionCookieService,
    private readonly csrfService: CsrfService,
    private readonly audit: AuditService,
    private readonly rbac: RbacService,
    private readonly pinLimiter: PinAttemptLimiter,
    private readonly configService: ConfigService
  ) {}

  @RejectApiKey() // a new employee with a PIN and a role is access that outlives the key
  @Post()
  @RequirePermission('tenancy.users.manage')
  @ApiOperation({ summary: 'Create an employee' })
  @ApiResponse({ status: 201, description: 'Employee created' })
  async create(@Body() data: CreateEmployeeDto, @Req() request: any) {
    return publicEmployee(
      await this.employeeService.create({ ...data, tenantId: request.tenantId })
    );
  }

  @Get()
  @RequirePermission('tenancy.users.manage')
  @ApiOperation({ summary: "List employees for the caller's tenant" })
  async findAll(@Req() request: any, @Query('activeOnly') activeOnly?: string) {
    const rows = await this.employeeService.findByTenant(request.tenantId, activeOnly === 'true');
    return rows.map(publicEmployee);
  }

  @Get(':id')
  @RequirePermission('tenancy.users.manage')
  @ApiOperation({ summary: 'Get employee by ID' })
  @ApiResponse({
    status: 404,
    description: "Employee not found (or does not belong to the caller's tenant)",
  })
  async findById(@Param('id') id: string, @Req() request: any) {
    return publicEmployee(await this.employeeService.findById(id, request.tenantId));
  }

  @AllowApiKey() // non-owner edits and deactivation only; the handler refuses owners
  @Put(':id')
  @RequirePermission('tenancy.users.manage')
  @ApiOperation({ summary: 'Update employee' })
  async update(@Param('id') id: string, @Body() data: UpdateEmployeeDto, @Req() request: any) {
    // Re-activating an employee brings back a login; an automation key may deactivate, not revive.
    if (request.authMethod === 'mcp') {
      if (data.isActive === true) {
        throw new ForbiddenException('Automation keys cannot reactivate employees');
      }
      // E-mail is the login name, and sign-in finds the account by lower(email) LIMIT 1: a key that
      // wrote the owner's address (in other capitals) onto a waiter could shadow the owner. So a
      // key never sets an e-mail on anyone.
      if (data.email !== undefined) {
        throw new ForbiddenException('Automation keys cannot change an employee e-mail');
      }
      // Switching the owner off would lock the restaurant out.
      if (data.isActive === false && (await this.rbac.isOwner(request.tenantId, id))) {
        throw new ForbiddenException('Automation keys cannot deactivate an owner');
      }
    }
    return publicEmployee(await this.employeeService.update(id, data, request.tenantId));
  }

  @RejectApiKey() // setting a PIN would hand out a login that survives revoking the key
  @Put(':id/pin')
  @RequirePermission('tenancy.users.manage')
  @Header('Cache-Control', 'no-store')
  // Same limit as verify-pin. Without it a manager's session could try PINs one after another and
  // read "taken" / "set" as an answer to which PINs the restaurant's staff use.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @ApiOperation({ summary: "Set an employee's PIN (manager)" })
  @ApiResponse({ status: 200, description: 'PIN set' })
  @ApiResponse({ status: 400, description: 'PIN_FORMAT: not 4 to 6 digits' })
  @ApiResponse({ status: 409, description: 'PIN_TAKEN: another employee already uses this PIN' })
  @ApiResponse({
    status: 404,
    description: "Employee not found (or does not belong to the caller's tenant)",
  })
  async setPin(@Param('id') id: string, @Body() body: SetEmployeePinDto, @Req() request: any) {
    await this.employeeService.setPin(request.tenantId, id, body.pin);
    // Attributed to the manager (request.employeeId from JwtAuthGuard). The global audit
    // interceptor also writes a generic row for every PUT, but it reads the actor from fields this
    // guard never sets, so that row has no author. Neither the PIN nor its hash is recorded.
    await this.audit.log({
      tenantId: request.tenantId,
      actorType: 'employee',
      actorId: request.employeeId,
      action: 'employee.pin.set',
      resourceType: 'employee',
      resourceId: id,
      requestId: request.requestId,
      correlationId: request.correlationId,
      ipAddress: request.ip,
      userAgent: request.headers?.['user-agent'],
    });
    return { updated: true };
  }

  @AllowApiKey()
  @Delete(':id')
  @RequirePermission('tenancy.users.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Deactivate employee' })
  async delete(@Param('id') id: string, @Req() request: any) {
    // Deactivating is the same as PUT isActive:false: a key must not switch an owner off.
    if (request.authMethod === 'mcp' && (await this.rbac.isOwner(request.tenantId, id))) {
      throw new ForbiddenException('Automation keys cannot change or deactivate an owner');
    }
    await this.employeeService.delete(id, request.tenantId);
  }

  @RejectApiKey() // roles decide what a login can do; only a person changes them
  @Post(':id/roles')
  @RequirePermission('tenancy.users.manage')
  @ApiOperation({ summary: 'Assign a role to an employee' })
  async assignRole(@Param('id') id: string, @Body() body: AssignRoleDto, @Req() request: any) {
    await this.employeeService.assignRole(id, body.roleId, request.tenantId);
    return { assigned: true };
  }

  @RejectApiKey()
  @Delete(':id/roles/:roleId')
  @RequirePermission('tenancy.users.manage')
  @ApiOperation({ summary: 'Revoke a role from an employee' })
  async revokeRole(@Param('id') id: string, @Param('roleId') roleId: string, @Req() request: any) {
    await this.employeeService.revokeRole(id, roleId, request.tenantId);
    return { revoked: true };
  }

  @Get(':id/roles')
  @RequirePermission('tenancy.users.manage')
  @ApiOperation({ summary: 'List roles for an employee' })
  async getRoles(@Param('id') id: string, @Req() request: any) {
    return this.employeeService.getRoles(id, request.tenantId);
  }

  @Post('verify-pin')
  @ApiOperation({ summary: 'Verify employee PIN (POS login)' })
  @ApiResponse({ status: 200, description: 'PIN verification result' })
  @SkipAuth()
  @SkipTenancy()
  @Header('Cache-Control', 'no-store')
  // PIN brute-force target, reachable with no prior auth (@SkipAuth) — a
  // 4-6 digit PIN is far weaker than a password, so this needs the same
  // strict limit as the password login endpoints: 5 attempts / 60s.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async verifyPin(
    @Body() body: VerifyPinDto,
    @Req() request?: Request,
    @Res({ passthrough: true }) response?: Response
  ) {
    const terminal = this.terminalOf(request);
    let employee: schema.Employee | null;
    if (terminal) {
      // A kitchen screen has no staff session; its only PIN use is verify-manager-pin.
      if (terminal.terminalType !== 'pos') {
        throw new ForbiddenException('Kitchen screen has no staff session');
      }
      const matched = await this.matchTerminalPin(terminal, body.pin, response);
      if (!matched) return { verified: false, message: PIN_REFUSED_MESSAGE };
      // Hands back only this attempt and the lock length; earlier failures stay counted.
      matched.succeeded();
      employee = matched.employee;
    } else {
      // No paired terminal: only the old code+PIN login, and only while it is switched on.
      if (!this.configService.get<boolean>('auth.legacyPinLoginEnabled', false)) {
        throw new UnauthorizedException('PIN login requires a paired terminal');
      }
      if (!body.tenantId || !body.employeeCode) {
        throw new BadRequestException('tenantId and employeeCode are required');
      }
      employee = await this.employeeService.verifyPin(body.tenantId, body.employeeCode, body.pin);
      if (!employee) {
        return { verified: false };
      }
    }
    return this.openSession(employee, request, response);
  }

  @Post('verify-manager-pin')
  @ApiOperation({ summary: "Check a manager's PIN for a kitchen screen (no session is issued)" })
  @ApiResponse({ status: 200, description: '{ allowed } — true only for an active manager' })
  @ApiResponse({ status: 429, description: 'PIN_LOCKED: too many wrong PINs on this terminal' })
  @SkipAuth()
  @SkipTenancy()
  // A kitchen screen has no employee, so PermissionGuard refuses it on any route that does not
  // opt in. This one does, and then limits itself to the kds terminal in the handler.
  @AllowKdsTerminal()
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async verifyManagerPin(
    @Body() body: VerifyManagerPinDto,
    @Req() request?: Request,
    @Res({ passthrough: true }) response?: Response
  ) {
    const terminal = this.terminalOf(request);
    if (!terminal) throw new UnauthorizedException('PIN check requires a paired terminal');
    if (terminal.terminalType !== 'kds') {
      throw new ForbiddenException('Only a kitchen screen may ask for a manager PIN');
    }
    const matched = await this.matchTerminalPin(terminal, body.pin, response);
    // The permission query runs on a hit AND on a miss (a dummy id that holds no role), so a PIN
    // that exists costs the same as one that does not and response time is no oracle.
    const holdsPermission = await this.rbac.canAccess(
      terminal.tenantId,
      matched?.employee.id ?? NO_EMPLOYEE_ID,
      MANAGER_PERMISSION
    );
    // A PIN that belongs to a non-manager is a guess answered "no" and stays counted, or the
    // dialog would be a way to list which PINs are in use.
    const allowed = !!matched && holdsPermission;
    if (allowed) matched.succeeded();
    return { allowed };
  }

  private terminalOf(request?: Request): GatewayTerminalPrincipal | undefined {
    return (request as any)?.gatewayTerminal;
  }

  private matchTerminalPin(
    terminal: GatewayTerminalPrincipal,
    pin: string,
    response: Response | undefined
  ) {
    return matchTerminalPin(
      { pinLimiter: this.pinLimiter, employeeService: this.employeeService },
      terminal,
      pin,
      response
    );
  }

  private async openSession(employee: schema.Employee, request?: Request, response?: Response) {
    const { token, expiresIn } = this.authTokenService.issueAccessToken(
      employee.id,
      employee.tenantId
    );
    const result = { verified: true, employeeId: employee.id, accessToken: token, expiresIn };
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
}
