import { Controller, Get, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CentralHealthService } from './central-health.service';

/**
 * `/central/health/summary` — central-admin only, fleet-wide health counters. Same
 * guard bypass pattern as the rest of `CentralAdminModule`.
 */
@ApiTags('central-health')
@Controller('central/health')
@SkipTenancy()
@SkipAuth()
@UseGuards(CentralAuthGuard)
export class CentralHealthController {
  constructor(private readonly healthService: CentralHealthService) {}

  @Get('summary')
  async getSummary() {
    return this.healthService.getSummary();
  }
}
