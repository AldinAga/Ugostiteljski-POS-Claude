import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CentralSubscriptionService } from './central-subscription.service';
import { CreateCentralSubscriptionDto, UpdateCentralSubscriptionPlanDto } from './central-admin.dto';

/**
 * `/central/subscriptions` — central-admin only. Reuses the existing
 * SubscriptionService for all mutations (see CentralSubscriptionService) and issues a
 * fresh signed entitlement snapshot after every create/plan-change. This is the
 * counterpart to the old tenant-facing `/subscriptions` controller, which after this
 * change no longer exposes create/updatePlan/cancel at all — see
 * subscription.controller.ts for the tenant-isolation fix.
 */
@ApiTags('central-subscriptions')
@Controller('central/subscriptions')
@SkipTenancy()
@SkipAuth()
@UseGuards(CentralAuthGuard)
export class CentralSubscriptionController {
  constructor(private readonly subscriptionService: CentralSubscriptionService) {}

  @Get()
  async list(@Query('page') page?: string, @Query('pageSize') pageSize?: string) {
    return this.subscriptionService.list({
      page: page ? Number(page) : undefined,
      pageSize: pageSize ? Number(pageSize) : undefined,
    });
  }

  @Post()
  async create(@Body() data: CreateCentralSubscriptionDto) {
    return this.subscriptionService.create(data);
  }

  @Patch(':id/plan')
  async updatePlan(@Param('id') id: string, @Body() data: UpdateCentralSubscriptionPlanDto) {
    return this.subscriptionService.updatePlan(id, data.planId);
  }

  @Post(':id/cancel')
  async cancel(@Param('id') id: string) {
    return this.subscriptionService.cancel(id);
  }
}
