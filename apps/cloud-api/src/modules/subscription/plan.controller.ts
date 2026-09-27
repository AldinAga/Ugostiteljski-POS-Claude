import { Controller, Get, Param, Query } from '@nestjs/common';
import { PlanService } from './plan.service';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { RequireModule } from '../../common/guards/module.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';

@ApiTags('plans')
@Controller('plans')
@RequireModule('subscription')
export class PlanController {
  constructor(private readonly planService: PlanService) {}

  // No POST here. Plans are a platform-wide table, so creating one is a
  // central-admin act: it lives at POST /central/plans behind CentralAuthGuard.
  // The tenant-token POST /plans that used to sit here let any authenticated
  // employee of any tenant add a plan every other tenant would see.

  @Get()
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'List plans' })
  @ApiResponse({ status: 200, description: 'List of plans' })
  async findAll(@Query('activeOnly') activeOnly?: string) {
    return this.planService.listAll(activeOnly === 'true');
  }

  @Get('code/:code')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Get plan by code' })
  async findByCode(@Param('code') code: string) {
    return this.planService.findByCode(code);
  }

  @Get(':id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Get plan by ID' })
  async findById(@Param('id') id: string) {
    return this.planService.findById(id);
  }
}
