import { Body, Controller, Param, Patch, Req } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { TenantModuleService } from './tenant-module.service';
import { SetTenantModuleLocalDisableDto } from './tenant.dto';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';

/**
 * `/modules/:moduleKey` — the tenant's OWN admin voluntarily disabling (or
 * re-enabling) a module their plan already entitles them to (Phase 1 §7
 * tier 7, LOCAL TENANT DISABLE). Runs through the normal tenant-scoped guard
 * chain (TenancyGuard/JwtAuthGuard/SubscriptionSnapshotGuard/ModuleGuard/
 * PermissionGuard) — unlike `/central/tenants/:tenantId/modules/:moduleKey`,
 * which is central-admin-only and bypasses all of that.
 *
 * `set_by_actor_type` is hardcoded server-side to `'tenant_admin'` — this
 * endpoint has no field a caller can set to write a `'central_admin'` row,
 * by design (see `ModuleGuard`'s precedence doc comment for why that
 * distinction matters: central beats tenant, always).
 */
@ApiTags('tenant-modules')
@Controller('modules')
@RequireModule('tenancy')
export class TenantModuleController {
  constructor(private readonly tenantModuleService: TenantModuleService) {}

  @Patch(':moduleKey')
  @RequirePermission('tenancy.modules.manage')
  @ApiOperation({
    summary:
      'Voluntarily disable (or re-enable) a module for this tenant, within what the plan and any central override allow',
  })
  @ApiResponse({ status: 200, description: 'Updated local-tenant-disable row' })
  async setLocalDisable(
    @Param('moduleKey') moduleKey: string,
    @Body() patch: SetTenantModuleLocalDisableDto,
    @Req() request: any
  ) {
    return this.tenantModuleService.setLocalDisable(request.tenantId, moduleKey as any, {
      enabled: patch.enabled,
      setBy: request.employeeId,
      reason: patch.reason,
    });
  }
}
