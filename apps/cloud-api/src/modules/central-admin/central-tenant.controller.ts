import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { TenantService } from '../tenant/tenant.service';
import { CreateTenantDto } from '../tenant/tenant.dto';
import { AuditService } from '../audit/audit.service';
import { centralAuditActor } from './central-audit-actor';
import { ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CentralTenantService } from './central-tenant.service';
import { CentralSubscriptionService } from './central-subscription.service';
import { CentralModuleService } from './central-module.service';
import {
  UpdateTenantStatusDto,
  SetTenantModuleOverrideDto,
  ListCentralTenantsDto,
} from './central-admin.dto';
import { FRONTEND_SUBSCRIPTION_STATUS_TO_DB } from './central-admin.mappers';

/**
 * `/central/tenants` — central-admin only. Bypasses the whole tenant-scoped guard
 * chain (TenancyGuard/JwtAuthGuard/SubscriptionSnapshotGuard/ModuleGuard all assume
 * a tenant employee) via @SkipTenancy()+@SkipAuth(), then re-authenticates with
 * @UseGuards(CentralAuthGuard) — same pattern as CentralAuthController.
 */
@ApiTags('central-tenants')
@Controller('central/tenants')
@SkipTenancy()
@SkipAuth()
@UseGuards(CentralAuthGuard)
export class CentralTenantController {
  constructor(
    private readonly tenantService: CentralTenantService,
    private readonly subscriptionService: CentralSubscriptionService,
    private readonly moduleService: CentralModuleService,
    private readonly tenants: TenantService,
    private readonly audit: AuditService
  ) {}

  /**
   * Create a tenant. Moved here from the tenant-token `POST /tenants`, where any
   * tenant owner holding settings.manage could mint new tenants: creating one is
   * the platform operator's act, so it takes the central-admin principal, and it
   * is recorded in the new tenant's audit log with that admin as actor.
   */
  @Post()
  async create(@Body() data: CreateTenantDto, @Req() request: any) {
    const tenant = await this.tenants.create(data);
    await this.audit.log({
      ...centralAuditActor(request),
      tenantId: tenant.id,
      action: 'tenant.created',
      resourceType: 'tenant',
      resourceId: tenant.id,
      after: { name: tenant.name, slug: tenant.slug },
    });
    return tenant;
  }

  @Get()
  async list(@Query() query: ListCentralTenantsDto) {
    return this.tenantService.list({ q: query.q, page: query.page, pageSize: query.pageSize });
  }

  @Get(':id')
  async getById(@Param('id') id: string) {
    return this.tenantService.getById(id);
  }

  /**
   * `GET /central/tenants/:tenantId/modules` — resolves the tenant's current signed
   * entitlement snapshot (via EntitlementService, reused from SubscriptionModule) and
   * projects it against the full `@pos/module-registry` catalog. See
   * CentralModuleService for exactly which fields are real vs. documented defaults.
   */
  @Get(':tenantId/modules')
  async getModules(@Param('tenantId') tenantId: string) {
    return this.moduleService.getTenantModuleOverrides(tenantId);
  }

  /**
   * `PATCH /central/tenants/:tenantId/modules/:moduleKey` — sets the
   * CENTRAL TENANT OVERRIDE row (Phase 1 §7 tier 5) for this module. Always
   * writes `setByActorType: 'central_admin'` — `request.centralAdminId` (set by
   * `CentralAuthGuard`) is the `setBy` actor, never client-supplied. See
   * `ModuleGuard`'s doc comment for how this interacts with plan entitlement,
   * local-tenant-disable, and location-disable.
   */
  @Patch(':tenantId/modules/:moduleKey')
  async setModuleOverride(
    @Param('tenantId') tenantId: string,
    @Param('moduleKey') moduleKey: string,
    @Body() patch: SetTenantModuleOverrideDto,
    @Req() request: any
  ) {
    // `moduleKey` is validated against @pos/module-registry inside setCentralOverride
    // (mirrors CentralPlanService.validateFeatures) — no unchecked `as any` cast here.
    await this.moduleService.setCentralOverride(tenantId, moduleKey, {
      enabled: patch.enabled,
      setBy: request.centralAdminId,
      reason: patch.reason,
    });
    return this.moduleService.getTenantModuleOverrides(tenantId);
  }

  /**
   * `technicalStatus` writes directly to `tenants.status`. `subscriptionStatus` has
   * no column of its own — it's derived from the tenant's current subscription — so
   * it's applied by changing that subscription's status via CentralSubscriptionService
   * (which also re-issues a signed entitlement snapshot as a side effect). A tenant
   * with no subscription yet silently ignores a `subscriptionStatus` patch since
   * there is nothing to change it on.
   */
  @Patch(':id/status')
  async updateStatus(@Param('id') id: string, @Body() patch: UpdateTenantStatusDto) {
    if (patch.technicalStatus) {
      await this.tenantService.updateTechnicalStatus(id, patch.technicalStatus);
    }

    if (patch.subscriptionStatus) {
      const dbStatus = FRONTEND_SUBSCRIPTION_STATUS_TO_DB[patch.subscriptionStatus];
      const subscription = await this.subscriptionService.findCurrentForTenant(id);
      if (subscription) {
        await this.subscriptionService.setStatus(subscription.id, dbStatus);
      }
    }

    return this.tenantService.getById(id);
  }
}
