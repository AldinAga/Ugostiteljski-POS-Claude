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
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { Throttle } from '@nestjs/throttler';
import { EmployeeService } from './employee.service';
import { AuthTokenService } from './auth-token.service';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import {
  AssignRoleDto,
  CreateEmployeeDto,
  SetEmployeePinDto,
  UpdateEmployeeDto,
  VerifyPinDto,
} from './auth.dto';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CsrfService, ProxyIdentityService, SessionCookieService } from '../../common/auth';
import { AuditService } from '../audit/audit.service';

/**
 * Sve rute (osim `/verify-pin`, koja je `@SkipAuth`) su tenant-scoped preko
 * normalnog JwtAuthGuard/TenancyGuard/PermissionGuard lanca —
 * `request.tenantId` dolazi iz autentifikovanog tenant zaposlenog, nikad iz
 * URL/body/query parametra.
 */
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
    private readonly audit: AuditService
  ) {}

  @Post()
  @RequirePermission('tenancy.users.manage')
  @ApiOperation({ summary: 'Create an employee' })
  @ApiResponse({ status: 201, description: 'Employee created' })
  async create(@Body() data: CreateEmployeeDto, @Req() request: any) {
    return this.employeeService.create({ ...data, tenantId: request.tenantId });
  }

  @Get()
  @RequirePermission('tenancy.users.manage')
  @ApiOperation({ summary: "List employees for the caller's tenant" })
  async findAll(@Req() request: any, @Query('activeOnly') activeOnly?: string) {
    return this.employeeService.findByTenant(request.tenantId, activeOnly === 'true');
  }

  @Get(':id')
  @RequirePermission('tenancy.users.manage')
  @ApiOperation({ summary: 'Get employee by ID' })
  @ApiResponse({
    status: 404,
    description: "Employee not found (or does not belong to the caller's tenant)",
  })
  async findById(@Param('id') id: string, @Req() request: any) {
    return this.employeeService.findById(id, request.tenantId);
  }

  @Put(':id')
  @RequirePermission('tenancy.users.manage')
  @ApiOperation({ summary: 'Update employee' })
  async update(@Param('id') id: string, @Body() data: UpdateEmployeeDto, @Req() request: any) {
    return this.employeeService.update(id, data, request.tenantId);
  }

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

  @Delete(':id')
  @RequirePermission('tenancy.users.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Deactivate employee' })
  async delete(@Param('id') id: string, @Req() request: any) {
    await this.employeeService.delete(id, request.tenantId);
  }

  @Post(':id/roles')
  @RequirePermission('tenancy.users.manage')
  @ApiOperation({ summary: 'Assign a role to an employee' })
  async assignRole(@Param('id') id: string, @Body() body: AssignRoleDto, @Req() request: any) {
    await this.employeeService.assignRole(id, body.roleId, request.tenantId);
    return { assigned: true };
  }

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
    const employee = await this.employeeService.verifyPin(
      body.tenantId,
      body.employeeCode,
      body.pin
    );
    if (!employee) {
      return { verified: false };
    }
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
