import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AuthController } from './auth.controller';
import { RoleService } from './role.service';
import { PermissionService } from './permission.service';
import { EmployeeService } from './employee.service';
import { RbacService } from './rbac.service';
import { RoleController } from './role.controller';
import { EmployeeController } from './employee.controller';
import { PermissionGuard } from '../../common/guards/permission.guard';

@Module({
  imports: [ConfigModule],
  providers: [
    AuthController,
    RoleService,
    PermissionService,
    EmployeeService,
    RbacService,
    PermissionGuard,
  ],
  controllers: [AuthController, RoleController, EmployeeController],
  exports: [
    RoleService,
    PermissionService,
    EmployeeService,
    RbacService,
    PermissionGuard,
  ],
})
export class AuthModule {}