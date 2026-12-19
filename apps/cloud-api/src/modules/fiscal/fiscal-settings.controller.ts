import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RequireModule } from '../../common/guards/module.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import {
  PrincipalThrottle,
  PrincipalThrottleGuard,
} from '../../common/guards/principal-throttle.guard';
import { UseGuards } from '@nestjs/common';
import { tenantOf } from '../../common/tenant/tenant-of';
import { GatewayDeviceAuthGuard } from '../devices/gateway-device-auth.guard';
import { FiscalSettingsService } from './fiscal-settings.service';
import {
  AcknowledgeStornoThresholdDto,
  SetStornoThresholdDto,
  StornoThresholdQueryDto,
} from './fiscal-settings.dto';

const PATH = 'fiscal/storno-approval-threshold';

/** Cloud admin side: JWT + tenant, the same settings.manage that guards the other settings pages. */
@ApiTags('fiscal')
@Controller(PATH)
@RequireModule('fiscalization')
export class FiscalSettingsController {
  constructor(private readonly settings: FiscalSettingsService) {}

  @Get()
  @RequirePermission('settings.manage')
  @ApiOperation({
    summary: 'Storno approval threshold of one location and whether the gateway applied it',
  })
  @ApiResponse({ status: 404, description: 'Location is not this tenant’s' })
  async get(@Query() query: StornoThresholdQueryDto, @Req() request: any) {
    return this.settings.get(tenantOf(request), query.locationId);
  }

  @Put()
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Set the storno approval threshold (minor units) of one location' })
  @ApiResponse({ status: 404, description: 'Location is not this tenant’s' })
  async set(@Body() data: SetStornoThresholdDto, @Req() request: any) {
    return this.settings.set(
      tenantOf(request),
      data.locationId,
      data.thresholdMinor,
      request.employeeId
    );
  }
}

/**
 * Site gateway side. Authenticated by the gateway's device credential exactly like
 * DeviceController's terminal-requests routes; tenant and location come from the stored gateway
 * row, never from the request. No class-level RequireModule: a paired box keeps syncing.
 */
@ApiTags('fiscal')
@Controller(PATH)
export class FiscalSettingsGatewayController {
  constructor(private readonly settings: FiscalSettingsService) {}

  @Get('pending')
  @SkipAuth()
  @SkipTenancy()
  @UseGuards(GatewayDeviceAuthGuard, PrincipalThrottleGuard)
  @PrincipalThrottle({ principal: 'gateway', limit: 120, ttl: 60_000 })
  @ApiOperation({ summary: 'Threshold version this gateway has not acknowledged yet, if any' })
  async pending(@Req() request: any) {
    return this.settings.pendingForGateway(request.gateway);
  }

  @Get('provider-mode')
  @Header('Cache-Control', 'no-store')
  @SkipAuth()
  @SkipTenancy()
  @UseGuards(GatewayDeviceAuthGuard, PrincipalThrottleGuard)
  @PrincipalThrottle({ principal: 'gateway', limit: 120, ttl: 60_000 })
  @ApiOperation({ summary: 'Fiscal provider this gateway may use: mock for a demo tenant' })
  async providerMode(@Req() request: any) {
    return this.settings.providerModeForGateway(request.gateway);
  }

  @Post('acknowledge')
  @SkipAuth()
  @SkipTenancy()
  @UseGuards(GatewayDeviceAuthGuard, PrincipalThrottleGuard)
  @PrincipalThrottle({ principal: 'gateway', limit: 120, ttl: 60_000 })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'The gateway stored this threshold version' })
  @ApiResponse({ status: 404, description: 'Version was never issued for this gateway’s location' })
  @ApiResponse({ status: 409, description: 'A newer version was already acknowledged' })
  async acknowledge(@Body() data: AcknowledgeStornoThresholdDto, @Req() request: any) {
    return this.settings.acknowledge(request.gateway, data.version);
  }
}
