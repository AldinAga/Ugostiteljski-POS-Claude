import { Controller, Get, Post, Put, Delete, Param, Body, Query, HttpCode, HttpStatus } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { EmployeeService } from './employee.service';
import { AuthTokenService } from './auth-token.service';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { AssignRoleDto, CreateEmployeeDto, UpdateEmployeeDto, VerifyPinDto } from './auth.dto';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { RequireModule } from '../../common/guards/module.decorator';

@ApiTags('employees')
@Controller('employees')
@RequireModule('identity')
export class EmployeeController {
  constructor(
    private readonly employeeService: EmployeeService,
    private readonly authTokenService: AuthTokenService,
  ) {}

  @Post()
  @ApiOperation({ summary: 'Create an employee' })
  @ApiResponse({ status: 201, description: 'Employee created' })
  async create(@Body() data: CreateEmployeeDto) {
    return this.employeeService.create(data);
  }

  @Get()
  @ApiOperation({ summary: 'List employees for a tenant' })
  async findAll(@Query('tenantId') tenantId?: string, @Query('activeOnly') activeOnly?: string) {
    if (!tenantId) throw new Error('tenantId query parameter is required');
    return this.employeeService.findByTenant(tenantId, activeOnly === 'true');
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get employee by ID' })
  async findById(@Param('id') id: string) {
    return this.employeeService.findById(id);
  }

  @Put(':id')
  @ApiOperation({ summary: 'Update employee' })
  async update(@Param('id') id: string, @Body() data: UpdateEmployeeDto) {
    return this.employeeService.update(id, data);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Deactivate employee' })
  async delete(@Param('id') id: string) {
    await this.employeeService.delete(id);
  }

  @Post(':id/roles')
  @ApiOperation({ summary: 'Assign a role to an employee' })
  async assignRole(@Param('id') id: string, @Body() body: AssignRoleDto) {
    await this.employeeService.assignRole(id, body.roleId);
    return { assigned: true };
  }

  @Delete(':id/roles/:roleId')
  @ApiOperation({ summary: 'Revoke a role from an employee' })
  async revokeRole(@Param('id') id: string, @Param('roleId') roleId: string) {
    await this.employeeService.revokeRole(id, roleId);
    return { revoked: true };
  }

  @Get(':id/roles')
  @ApiOperation({ summary: 'List roles for an employee' })
  async getRoles(@Param('id') id: string) {
    return this.employeeService.getRoles(id);
  }

  @Post('verify-pin')
  @ApiOperation({ summary: 'Verify employee PIN (POS login)' })
  @ApiResponse({ status: 200, description: 'PIN verification result' })
  @SkipAuth()
  // PIN brute-force target, reachable with no prior auth (@SkipAuth) — a
  // 4-6 digit PIN is far weaker than a password, so this needs the same
  // strict limit as the password login endpoints: 5 attempts / 60s.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async verifyPin(@Body() body: VerifyPinDto) {
    const employee = await this.employeeService.verifyPin(body.tenantId, body.employeeCode, body.pin);
    if (!employee) {
      return { verified: false };
    }
    const { token, expiresIn } = this.authTokenService.issueAccessToken(employee.id, employee.tenantId);
    return { verified: true, employeeId: employee.id, accessToken: token, expiresIn };
  }
}
