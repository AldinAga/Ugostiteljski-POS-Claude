import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  Req,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { RoleService } from './role.service';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { AssignPermissionDto, CreateRoleDto, UpdateRoleDto } from './auth.dto';
import { RequireModule } from '../../common/guards/module.decorator';
import { RejectApiKey } from '../../common/guards/jwt-auth.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';

/**
 * Sve rute su tenant-scoped preko normalnog JwtAuthGuard/TenancyGuard/
 * PermissionGuard lanca — `request.tenantId` dolazi iz autentifikovanog
 * tenant zaposlenog, nikad iz URL/body parametra.
 */
@ApiTags('roles')
@Controller('roles')
@RequireModule('identity')
export class RoleController {
  constructor(private readonly roleService: RoleService) {}

  @RejectApiKey()
  @Post()
  @RequirePermission('tenancy.roles.manage')
  @ApiOperation({ summary: 'Create a role' })
  @ApiResponse({ status: 201, description: 'Role created' })
  async create(@Body() data: CreateRoleDto, @Req() request: any) {
    return this.roleService.create({ ...data, tenantId: request.tenantId });
  }

  @Get()
  @RequirePermission('tenancy.roles.manage')
  @ApiOperation({ summary: "List roles for the caller's tenant" })
  async findAll(@Req() request: any) {
    return this.roleService.findByTenant(request.tenantId);
  }

  @Get(':id')
  @RequirePermission('tenancy.roles.manage')
  @ApiOperation({ summary: 'Get role by ID' })
  @ApiResponse({
    status: 404,
    description: "Role not found (or does not belong to the caller's tenant)",
  })
  async findById(@Param('id') id: string, @Req() request: any) {
    return this.roleService.findById(id, request.tenantId);
  }

  @RejectApiKey() // roles decide what a login can do; only a person changes them
  @Put(':id')
  @RequirePermission('tenancy.roles.manage')
  @ApiOperation({ summary: 'Update role' })
  async update(@Param('id') id: string, @Body() data: UpdateRoleDto, @Req() request: any) {
    return this.roleService.update(id, data, request.tenantId);
  }

  @Delete(':id')
  @RequirePermission('tenancy.roles.manage')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete role (system roles cannot be deleted)' })
  async delete(@Param('id') id: string, @Req() request: any) {
    await this.roleService.delete(id, request.tenantId);
  }

  @RejectApiKey()
  @Post(':id/permissions')
  @RequirePermission('tenancy.roles.manage')
  @ApiOperation({ summary: 'Assign a permission to a role' })
  async assignPermission(
    @Param('id') id: string,
    @Body() body: AssignPermissionDto,
    @Req() request: any
  ) {
    await this.roleService.assignPermission(id, body.permissionKey, request.tenantId);
    return { assigned: true };
  }

  @RejectApiKey()
  @Delete(':id/permissions/:permissionKey')
  @RequirePermission('tenancy.roles.manage')
  @ApiOperation({ summary: 'Revoke a permission from a role' })
  async revokePermission(
    @Param('id') id: string,
    @Param('permissionKey') permissionKey: string,
    @Req() request: any
  ) {
    await this.roleService.revokePermission(id, permissionKey, request.tenantId);
    return { revoked: true };
  }
}
