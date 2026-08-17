import { Body, Controller, Post, UnauthorizedException } from '@nestjs/common';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthService } from './central-auth.service';

@Controller('central/auth')
@SkipTenancy()
export class CentralAuthController {
  constructor(private readonly centralAuthService: CentralAuthService) {}

  @Post('login')
  @SkipAuth()
  async login(@Body() body: { email?: string; password?: string }) {
    if (!body?.email || !body?.password) {
      throw new UnauthorizedException('email and password are required');
    }
    const { token, expiresIn } = await this.centralAuthService.login(body.email, body.password);
    return { token, expiresIn };
  }
}
