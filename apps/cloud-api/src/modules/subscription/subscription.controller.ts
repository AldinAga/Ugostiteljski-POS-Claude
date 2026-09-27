import { Controller, ForbiddenException, Get, NotFoundException, Param, Req } from '@nestjs/common';
import { SubscriptionService } from './subscription.service';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { RequireModule } from '../../common/guards/module.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';

/**
 * Tenant-facing, READ-ONLY view of a tenant's own subscription.
 *
 * SECURITY NOTE (fixed as part of Phase 7 central-admin work): this controller used
 * to also expose `create`/`updatePlan`/`cancel` here, guarded only by
 * `@SkipTenancy()` with no `@SkipAuth()`. Because `@SkipTenancy()` means
 * `request.tenantId` is never populated by TenancyGuard, JwtAuthGuard's
 * tenant-mismatch check (`if (request.tenantId && decoded.tenantId !== request.tenantId)`)
 * never fired — so any authenticated tenant EMPLOYEE could POST an arbitrary
 * `tenantId` in the body and mutate a DIFFERENT tenant's subscription. Those three
 * endpoints have been REMOVED from this controller entirely and re-implemented under
 * `/central/subscriptions` (see modules/central-admin/central-subscription.controller.ts),
 * guarded by CentralAuthGuard so only an authenticated central admin can create,
 * change the plan of, or cancel a subscription.
 *
 * The two GET endpoints that remain here are intentionally usable by a tenant
 * employee's own JWT, so `@SkipTenancy()` has been removed too: the global
 * TenancyGuard now runs normally (requires `x-tenant-id` + populates
 * `request.tenantId`), and JwtAuthGuard's mismatch check is therefore live again for
 * these routes. `tenant/:tenantId` additionally ignores the path param for data
 * access and resolves the subscription via `request.tenantId` instead — the
 * authenticated caller's own tenant, never a value trusted from the URL/body/header
 * alone — and `:id` checks the fetched subscription's `tenantId` against
 * `request.tenantId` before returning it.
 */
@ApiTags('subscriptions')
@Controller('subscriptions')
@RequireModule('subscription')
export class SubscriptionController {
  constructor(private readonly subscriptionService: SubscriptionService) {}

  @Get('tenant/:tenantId')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: "Get the caller's own tenant's current subscription" })
  async getCurrent(@Param('tenantId') tenantId: string, @Req() request: any) {
    if (tenantId !== request.tenantId) {
      throw new ForbiddenException("Cannot read another tenant's subscription");
    }
    return this.subscriptionService.getCurrentForTenant(request.tenantId);
  }

  @Get(':id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: "Get subscription by ID (scoped to the caller's own tenant)" })
  async findById(@Param('id') id: string, @Req() request: any) {
    const subscription = await this.subscriptionService.findById(id);
    if (!subscription || subscription.tenantId !== request.tenantId) {
      // 404 rather than 403 so this endpoint never confirms a subscription id exists
      // for a tenant the caller doesn't belong to.
      throw new NotFoundException(`Subscription ${id} not found`);
    }
    return subscription;
  }
}
