import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CentralSubscriptionService } from './central-subscription.service';
import {
  CreateCentralSubscriptionDto,
  ListCentralSubscriptionsDto,
  RenewCentralSubscriptionDto,
  UpdateCentralSubscriptionPlanDto,
} from './central-admin.dto';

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
  async list(@Query() query: ListCentralSubscriptionsDto) {
    return this.subscriptionService.list({
      page: query.page,
      pageSize: query.pageSize,
      q: query.q,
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

  @Post(':id/renew')
  async renew(@Param('id') id: string, @Body() data: RenewCentralSubscriptionDto) {
    return this.subscriptionService.renew(id, new Date(data.periodEnd));
  }

  @Post(':id/suspend')
  async suspend(@Param('id') id: string) {
    return this.subscriptionService.setStatus(id, 'suspended');
  }

  @Post(':id/reactivate')
  async reactivate(@Param('id') id: string) {
    return this.subscriptionService.setStatus(id, 'active');
  }
}
