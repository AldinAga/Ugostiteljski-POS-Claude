import { Body, Controller, Param, Patch, Req } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { TenantModuleService } from './tenant-module.service';
import { SetTenantModuleLocalDisableDto } from './tenant.dto';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';

/**
 * `/modules/:moduleKey` — the tenant's OWN admin voluntarily disabling (or
 * re-enabling) a module their licence already includes (Phase 1 §7
 * tier 7, LOCAL TENANT DISABLE). Runs through the normal tenant-scoped guard
 * chain (TenancyGuard/JwtAuthGuard/LicenceGuard/ModuleGuard/PermissionGuard).
 *
 * `set_by_actor_type` is hardcoded server-side to `'tenant_admin'` — this
 * endpoint has no field a caller can set to write any other actor type.
 * Switching a module off for the whole restaurant from above is Centralni
 * admin's job, on the licence itself (see `ModuleGuard`).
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
