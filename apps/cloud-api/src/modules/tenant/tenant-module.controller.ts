import {
  BadRequestException,
  ForbiddenException,
  Body,
  Controller,
  Get,
  NotFoundException,
  Param,
  Patch,
  Query,
  Req,
} from '@nestjs/common';
import { getModule } from '@pos/module-registry';
import type { ModuleKey } from '@pos/module-registry';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { TenantModuleService } from './tenant-module.service';
import { SetTenantModuleLocalDisableDto } from './tenant.dto';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { AuditAction } from '../audit/audit.decorator';
import { AllowApiKey } from '../../common/guards/jwt-auth.decorator';

/**
 * Modules an automation key may never switch off. The first four mirror CORE_MODULES in
 * @pos/module-registry (the restaurant can never run without them); fiscalization and audit are
 * legal and accountability records a key must not be able to silence.
 */
export const KEY_PROTECTED_MODULE_KEYS: ReadonlySet<string> = new Set([
  'identity',
  'tenancy',
  'modules',
  'subscription',
  'fiscalization',
  'audit',
  // Money chain (owner decision: an automation key never touches money), with what it needs.
  'catalog',
  'orders',
  'payments',
  'cash',
  'receipts',
]);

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

  private tenantOf(request: { tenantId?: string }): string {
    if (!request?.tenantId) throw new BadRequestException('Nedostaje tenant u zahtevu.');
    return request.tenantId;
  }

  // Same permission as the PATCH: no read-only module key exists, and the audit rows carry
  // before/after payloads. A dedicated tenancy.modules.view would need a seed + role migration.
  @Get()
  @RequirePermission('tenancy.modules.manage')
  @ApiOperation({ summary: 'Effective state of every module for this tenant (settings screen)' })
  async list(@Req() request: any) {
    return {
      data: await this.tenantModuleService.listModules(this.tenantOf(request), request.licence),
    };
  }

  @Get(':moduleKey/audit')
  @RequirePermission('tenancy.modules.manage')
  @ApiOperation({ summary: 'Audit trail of changes to one module for this tenant' })
  async audit(
    @Param('moduleKey') moduleKey: string,
    @Req() request: any,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string
  ) {
    if (!getModule(moduleKey)) throw new NotFoundException('Nepoznat modul.');
    const lim = Math.min(Math.max(parseInt(limit ?? '', 10) || 50, 1), 200);
    const off = Math.max(parseInt(offset ?? '', 10) || 0, 0);
    return this.tenantModuleService.listAudit(this.tenantOf(request), moduleKey as ModuleKey, {
      limit: lim,
      offset: off,
    });
  }

  @AllowApiKey() // non-core modules only: the core check is in the handler
  @Patch(':moduleKey')
  @AuditAction('modules.local_toggle', 'modules')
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
    if (!getModule(moduleKey)) throw new NotFoundException('Nepoznat modul.');
    // Switching a core module off locks the restaurant out and nobody could switch it back on.
    if (request.authMethod === 'mcp' && KEY_PROTECTED_MODULE_KEYS.has(moduleKey)) {
      throw new ForbiddenException('Automation keys cannot change core, fiscal or audit modules');
    }
    return this.tenantModuleService.setLocalDisable(this.tenantOf(request), moduleKey as any, {
      enabled: patch.enabled,
      setBy: request.employeeId,
      reason: patch.reason,
    });
  }
}
