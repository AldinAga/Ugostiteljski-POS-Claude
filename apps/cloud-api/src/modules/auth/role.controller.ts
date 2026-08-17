import { Controller, Get, Post, Put, Delete, Param, Body, HttpCode, HttpStatus } from '@nestjs/common';
import { RoleService } from './role.service';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { AssignPermissionDto, CreateRoleDto, UpdateRoleDto } from './auth.dto';
import { RequireModule } from '../../common/guards/module.decorator';

@ApiTags('roles')
@Controller('roles')
@RequireModule('identity')
export class RoleController {
  constructor(private readonly roleService: RoleService) {}

  @Post()
  @ApiOperation({ summary: 'Create a role' })
  @ApiResponse({ status: 201, description: 'Role created' })
  async create(@Body() data: CreateRoleDto) {
    return this.roleService.create(data);
  }

  @Get()
  @ApiOperation({ summary: 'List roles for a tenant' })
  async findAll(@Body('tenantId') tenantId: string) {
    return this.roleService.findByTenant(tenantId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get role by ID' })
  async findById(@Param('id') id: string) {
    return this.roleService.findById(id);
  }

  @Put(':id')
  @ApiOperation({ summary: 'Update role' })
  async update(@Param('id') id: string, @Body() data: UpdateRoleDto) {
    return this.roleService.update(id, data);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Delete role (system roles cannot be deleted)' })
  async delete(@Param('id') id: string) {
    await this.roleService.delete(id);
  }

  @Post(':id/permissions')
  @ApiOperation({ summary: 'Assign a permission to a role' })
  async assignPermission(@Param('id') id: string, @Body() body: AssignPermissionDto) {
    await this.roleService.assignPermission(id, body.permissionKey);
    return { assigned: true };
  }

  @Delete(':id/permissions/:permissionKey')
  @ApiOperation({ summary: 'Revoke a permission from a role' })
  async revokePermission(@Param('id') id: string, @Param('permissionKey') permissionKey: string) {
    await this.roleService.revokePermission(id, permissionKey);
    return { revoked: true };
  }
}
