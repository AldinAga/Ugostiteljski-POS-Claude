import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequireModule } from '../../common/guards/module.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { CreateLocationDto, CreateStationsDto } from './onboarding.dto';
import { FirstRunStepsService } from './first-run-steps.service';
import { OnboardingService } from './onboarding.service';

/**
 * First-run wizard progress for the CALLER'S OWN tenant. `request.tenantId` comes from the
 * authenticated principal (TenancyGuard + JwtAuthGuard); no route takes a tenant from the client.
 */
@ApiTags('onboarding')
@Controller('onboarding')
// tenancy is a core module, always on: first-run setup must work before any optional module is
// licensed, so it gates on the always-present module rather than being exempt from the gate.
@RequireModule('tenancy')
export class OnboardingController {
  constructor(
    private readonly onboarding: OnboardingService,
    private readonly steps: FirstRunStepsService
  ) {}

  @Get('progress')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Napredak prvog pokretanja' })
  getProgress(@Req() request: any) {
    return this.onboarding.getProgress(request.tenantId);
  }

  @Get('prefill')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Podaci pravnog lica za popunjavanje koraka Lokal' })
  prefill(@Req() request: any) {
    return this.steps.prefill(request.tenantId);
  }

  @Post('steps/location')
  @RequirePermission('settings.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Korak Lokal: napravi lokal ili preuzmi postojeći' })
  createLocation(@Body() body: CreateLocationDto, @Req() request: any) {
    return this.steps.createLocation(request.tenantId, body as any);
  }

  @Post('steps/stations')
  @RequirePermission('settings.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Korak Stanice: napravi podrazumevane stanice' })
  createStations(@Body() body: CreateStationsDto, @Req() request: any) {
    return this.steps.createStations(request.tenantId, body as any);
  }

  @Post('steps/:key/skip')
  @RequirePermission('settings.manage')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Preskoči korak prvog pokretanja (osim lokala)' })
  skip(@Param('key') key: string, @Req() request: any) {
    return this.onboarding.skip(request.tenantId, key);
  }
}
