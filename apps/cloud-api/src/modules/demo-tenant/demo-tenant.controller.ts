import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { AuditService } from '../audit/audit.service';
import { centralAuditActor } from '../central-admin/central-audit-actor';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CreateDemoTenantDto } from './demo-tenant.dto';
import { DemoTenantService } from './demo-tenant.service';

/**
 * `/central/demo-tenants` — central-admin only (same guard pattern as
 * CentralTenantController; @SkipAuth routes are out of the PermissionGuard
 * coverage spec because CentralAuthGuard is their principal). The `:id` here is a
 * tenant chosen by a platform operator, not a tenant-scoped request; what protects
 * real tenants is the is_demo guard under a row lock in the purger, not this route.
 * Every write is audited with the central admin as actor, as for central tenant
 * creation; a refused or failed call throws before the audit write.
 */
@ApiTags('central-demo-tenants')
@Controller('central/demo-tenants')
@SkipTenancy()
@SkipAuth()
@UseGuards(CentralAuthGuard)
export class DemoTenantController {
  constructor(
    private readonly service: DemoTenantService,
    private readonly audit: AuditService
  ) {}

  @Get()
  list() {
    return this.service.list();
  }

  @Post()
  async create(@Body() body: CreateDemoTenantDto, @Req() request: any) {
    const created = await this.service.create({ name: body.name });
    await this.audit.log({
      ...centralAuditActor(request),
      tenantId: created.tenantId,
      action: 'demo_tenant.created',
      resourceType: 'tenant',
      resourceId: created.tenantId,
      after: { name: created.name },
    });
    return created;
  }

  @Post(':id/reset')
  @HttpCode(HttpStatus.OK)
  async reset(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: any) {
    const credentials = await this.service.reset(id);
    await this.audit.log({
      ...centralAuditActor(request),
      tenantId: id,
      action: 'demo_tenant.reset',
      resourceType: 'tenant',
      resourceId: id,
      after: { demoSeededAt: credentials.demoSeededAt },
    });
    return credentials;
  }

  /**
   * The tenant row no longer exists when the entry is written, so the entry carries
   * no tenantId (the audit_logs FK would reject it and AuditService would swallow
   * the failure); the deleted tenant is named by resourceId instead.
   */
  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  async remove(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: any) {
    await this.service.remove(id);
    await this.audit.log({
      ...centralAuditActor(request),
      action: 'demo_tenant.deleted',
      resourceType: 'tenant',
      resourceId: id,
    });
  }
}
