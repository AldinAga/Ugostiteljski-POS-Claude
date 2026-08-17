import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { JwtModule } from '@nestjs/jwt';
import { AuthController } from './auth.controller';
import { RoleService } from './role.service';
import { PermissionService } from './permission.service';
import { EmployeeService } from './employee.service';
import { RbacService } from './rbac.service';
import { RoleController } from './role.controller';
import { EmployeeController } from './employee.controller';
import { PermissionGuard } from '../../common/guards/permission.guard';
import { PasswordHasherService } from '../../common/security/password-hasher.service';
import { AuthTokenService } from './auth-token.service';

@Module({
  imports: [
    ConfigModule,
    // NOTE: JWT_SECRET is required in any real deployment. The fallback below is
    // acceptable for local dev only, matching this codebase's existing
    // env-var-with-dev-fallback convention (see src/config/).
    JwtModule.register({
      secret: process.env.JWT_SECRET ?? 'dev-only-insecure-default-secret-change-in-production',
      signOptions: { expiresIn: (process.env.JWT_ACCESS_TTL_SECONDS ?? '900s') as any },
    }),
  ],
  providers: [
    AuthController,
    RoleService,
    PermissionService,
    EmployeeService,
    RbacService,
    PermissionGuard,
    PasswordHasherService,
    AuthTokenService,
  ],
  controllers: [AuthController, RoleController, EmployeeController],
  exports: [
    RoleService,
    PermissionService,
    EmployeeService,
    RbacService,
    PermissionGuard,
    PasswordHasherService,
    AuthTokenService,
  ],
})
export class AuthModule {}
