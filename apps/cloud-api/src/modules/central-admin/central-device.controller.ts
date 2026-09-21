import { Body, Controller, Get, Param, Patch, Query, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CentralDeviceService } from './central-device.service';
import { ListCentralDevicesDto, SetDeviceUpdateChannelDto } from './central-admin.dto';

/**
 * `/central/devices?tenantId=&q=&type=` — central-admin only, cross-tenant paginated
 * device fleet view. All three filters are applied in the database over the whole
 * table (not over the returned page), so the `total`/`totalPages` in the envelope
 * describe the filtered result set the caller is actually paging through. Same guard
 * bypass pattern as the rest of `CentralAdminModule`.
 */
@ApiTags('central-devices')
@Controller('central/devices')
@SkipTenancy()
@SkipAuth()
@UseGuards(CentralAuthGuard)
export class CentralDeviceController {
  constructor(private readonly deviceService: CentralDeviceService) {}

  @Get()
  async list(@Query() query: ListCentralDevicesDto) {
    return this.deviceService.list({
      tenantId: query.tenantId,
      q: query.q,
      type: query.type,
      page: query.page,
      pageSize: query.pageSize,
    });
  }

  /** ADR-0021 — what channel this device is on, and the latest known version for it. */
  @Get(':id/update-channel')
  async getUpdateChannel(@Param('id') id: string) {
    return this.deviceService.getUpdateChannel(id);
  }

  /** ADR-0021 — move a device between rollout cohorts (internal/pilot/stable). */
  @Patch(':id/channel')
  async setUpdateChannel(@Param('id') id: string, @Body() body: SetDeviceUpdateChannelDto) {
    return this.deviceService.setUpdateChannel(id, body.channel);
  }
}
