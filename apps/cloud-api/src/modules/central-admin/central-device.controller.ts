import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CentralDeviceService } from './central-device.service';

/**
 * `/central/devices?tenantId=` — central-admin only, cross-tenant paginated device
 * fleet view, optionally filtered to one tenant. Same guard bypass pattern as the
 * rest of `CentralAdminModule`.
 */
@ApiTags('central-devices')
@Controller('central/devices')
@SkipTenancy()
@SkipAuth()
@UseGuards(CentralAuthGuard)
export class CentralDeviceController {
  constructor(private readonly deviceService: CentralDeviceService) {}

  @Get()
  async list(
    @Query('tenantId') tenantId?: string,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
  ) {
    return this.deviceService.list({
      tenantId,
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
    });
  }
}
