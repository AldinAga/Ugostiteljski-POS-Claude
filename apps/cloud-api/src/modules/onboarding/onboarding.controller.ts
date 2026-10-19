import { Controller, Get, HttpCode, HttpStatus, Param, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { OnboardingService } from './onboarding.service';

/**
 * First-run wizard progress for the CALLER'S OWN tenant. `request.tenantId` comes from the
 * authenticated principal (TenancyGuard + JwtAuthGuard); no route takes a tenant from the client.
 */
@ApiTags('onboarding')
@Controller('onboarding')
export class OnboardingController {
  constructor(private readonly onboarding: OnboardingService) {}

  @Get('progress')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Napredak prvog pokretanja' })
  getProgress(@Req() request: any) {
    return this.onboarding.getProgress(request.tenantId);
  }

  @Post('steps/:key/skip')
  @RequirePermission('settings.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Preskoči korak prvog pokretanja (osim lokala)' })
  skip(@Param('key') key: string, @Req() request: any) {
    return this.onboarding.skip(request.tenantId, key);
  }
}
