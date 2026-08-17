import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { DeviceService } from './device.service';
import { GeneratePairingCodeDto, RedeemPairingCodeDto } from './device.dto';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';

@ApiTags('devices')
@Controller('devices')
export class DeviceController {
  constructor(private readonly deviceService: DeviceService) {}

  @Post('pairing-codes')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Generate a one-time, short-lived device pairing code (admin only)' })
  @ApiResponse({ status: 201, description: 'Pairing code generated; plaintext code returned once' })
  @HttpCode(HttpStatus.CREATED)
  async generatePairingCode(@Body() data: GeneratePairingCodeDto, @Req() request: any) {
    return this.deviceService.generatePairingCode(data, request.employeeId);
  }

  @Post('pairing-codes/redeem')
  @SkipAuth()
  @ApiOperation({ summary: 'Redeem a pairing code and register a new device (device has no identity yet)' })
  @ApiResponse({ status: 201, description: 'Device registered; plaintext credential returned once' })
  @HttpCode(HttpStatus.CREATED)
  async redeemPairingCode(@Body() data: RedeemPairingCodeDto) {
    return this.deviceService.redeemPairingCode(data);
  }

  @Post(':id/revoke')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Revoke a device (admin only)' })
  @ApiResponse({ status: 200, description: 'Device revoked' })
  async revoke(@Param('id') id: string) {
    return this.deviceService.revoke(id);
  }

  @Get()
  @ApiOperation({ summary: 'List devices for a tenant' })
  @ApiResponse({ status: 200, description: 'List of devices' })
  async findAll(@Query('tenantId') tenantId?: string) {
    if (!tenantId) throw new Error('tenantId query parameter is required');
    return this.deviceService.findByTenant(tenantId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get device by ID' })
  @ApiResponse({ status: 200, description: 'Device found' })
  @ApiResponse({ status: 404, description: 'Device not found' })
  async findById(@Param('id') id: string) {
    return this.deviceService.findByIdPublic(id);
  }
}
