import { Controller, Get, Post, Put, Param, Body } from '@nestjs/common';
import { SubscriptionService } from './subscription.service';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CreateSubscriptionDto, UpdateSubscriptionPlanDto } from './subscription.dto';
import { SkipTenancy } from '../../common/guards';
import { RequireModule } from '../../common/guards/module.decorator';

@ApiTags('subscriptions')
@Controller('subscriptions')
@SkipTenancy()
@RequireModule('subscription')
export class SubscriptionController {
  constructor(private readonly subscriptionService: SubscriptionService) {}

  @Post()
  @ApiOperation({ summary: 'Create a subscription for a tenant' })
  @ApiResponse({ status: 201, description: 'Subscription created' })
  async create(@Body() data: CreateSubscriptionDto) {
    return this.subscriptionService.create({
      tenantId: data.tenantId,
      planId: data.planId,
      status: data.status,
      currentPeriodStart: data.currentPeriodStart ? new Date(data.currentPeriodStart) : undefined,
      currentPeriodEnd: data.currentPeriodEnd ? new Date(data.currentPeriodEnd) : undefined,
      trialEnd: data.trialEnd ? new Date(data.trialEnd) : undefined,
    });
  }

  @Get('tenant/:tenantId')
  @ApiOperation({ summary: 'Get current subscription for a tenant' })
  async getCurrent(@Param('tenantId') tenantId: string) {
    return this.subscriptionService.getCurrentForTenant(tenantId);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get subscription by ID' })
  async findById(@Param('id') id: string) {
    return this.subscriptionService.findById(id);
  }

  @Put(':id/plan')
  @ApiOperation({ summary: 'Change subscription plan' })
  async updatePlan(@Param('id') id: string, @Body() body: UpdateSubscriptionPlanDto) {
    return this.subscriptionService.updatePlan(id, body.planId);
  }

  @Put(':id/cancel')
  @ApiOperation({ summary: 'Cancel subscription at period end' })
  async cancel(@Param('id') id: string) {
    return this.subscriptionService.cancelAtPeriodEnd(id);
  }
}
