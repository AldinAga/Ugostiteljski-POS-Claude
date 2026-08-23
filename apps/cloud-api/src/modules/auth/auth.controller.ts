import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { SkipTenancy } from '../../common/guards';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { EmployeeService } from './employee.service';
import { AuthTokenService } from './auth-token.service';
import { RbacService } from './rbac.service';
import { LoginDto, RegisterDto } from './auth.dto';

@ApiTags('auth')
@Controller('auth')
@SkipTenancy()
@RequireModule('identity')
export class AuthController {
  constructor(
    private readonly employeeService: EmployeeService,
    private readonly authTokenService: AuthTokenService,
    private readonly rbacService: RbacService
  ) {}

  @Post('register')
  @ApiOperation({ summary: 'Placeholder - tenant/employee onboarding not yet implemented' })
  @HttpCode(HttpStatus.CREATED)
  @SkipAuth()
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
  // Brute-force target, reachable with no prior auth (@SkipAuth) — stricter
  // than the global default: 5 attempts / 60s per tracker.
  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  async login(@Body() body: LoginDto) {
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
    return {
      accessToken: token,
      expiresIn,
      employee: {
        id: employee.id,
        firstName: employee.firstName,
        lastName: employee.lastName,
        email: employee.email,
      },
    };
  }

  @Get('me')
  @ApiOperation({ summary: 'Current authenticated employee + effective permissions' })
  async me(@Req() request: any) {
    const employee = await this.employeeService.findById(request.employeeId, request.tenantId);
    const permissions = await this.rbacService.getEffectivePermissions(
      request.tenantId,
      request.employeeId
    );
    return {
      id: employee.id,
      firstName: employee.firstName,
      lastName: employee.lastName,
      email: employee.email,
      tenantId: employee.tenantId,
      permissions,
    };
  }
}
