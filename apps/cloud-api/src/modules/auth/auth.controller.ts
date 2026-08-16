import { Controller, Post, Get, HttpCode, HttpStatus } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { SkipTenancy } from '../../common/guards';

@ApiTags('auth')
@Controller('auth')
@SkipTenancy()
export class AuthController {
  @Post('register')
  @ApiOperation({ summary: 'Placeholder - register a new user' })
  @HttpCode(HttpStatus.CREATED)
  register() {
    // Skeleton: user registration not implemented yet
    return {
      message: 'Registration endpoint placeholder',
      implemented: false,
    };
  }

  @Post('login')
  @ApiOperation({ summary: 'Placeholder - user login' })
  @HttpCode(HttpStatus.OK)
  login() {
    // Skeleton: authentication not implemented yet
    return {
      message: 'Login endpoint placeholder',
      implemented: false,
    };
  }

  @Get('me')
  @ApiOperation({ summary: 'Placeholder - current user' })
  me() {
    // Skeleton: auth not implemented yet
    return {
      message: 'Current user endpoint placeholder',
      implemented: false,
    };
  }
}
