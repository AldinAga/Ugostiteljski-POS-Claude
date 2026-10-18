import { BadRequestException, Controller, Get, Query, Param, Req } from '@nestjs/common';
import { AuditService } from './audit.service';
import { ApiTags, ApiOperation, ApiResponse, ApiQuery } from '@nestjs/swagger';
import { RequireModule } from '../../common/guards/module.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';

@ApiTags('audit')
@RequireModule('audit')
@Controller('audit')
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  /**
   * The authenticated tenant. Every route here takes it from the request rather
   * than from the query string.
   *
   * `findAll` and `export` used to read `?tenantId=`. That was safe only
   * because `TenancyGuard` rejects a client selector that disagrees with the
   * authenticated tenant — safe by a guard elsewhere, not by anything this file
   * does, which is one `@SkipTenancy()` away from being a cross-tenant read of
   * a compliance surface. `correlation/:id` had no tenant at any layer.
   */
  private tenantOf(request: { tenantId?: string }): string {
    const tenantId = request?.tenantId;
    if (!tenantId) throw new BadRequestException('Nedostaje tenant u zahtevu.');
    return tenantId;
  }

  @Get('logs')
  @RequirePermission('audit.view')
  @ApiOperation({ summary: 'List audit logs (tenant-scoped)' })
  @ApiResponse({ status: 200, description: 'Paginated audit logs' })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'offset', required: false, type: Number })
  @ApiQuery({ name: 'fromDate', required: false, type: String })
  @ApiQuery({ name: 'toDate', required: false, type: String })
  @ApiQuery({ name: 'action', required: false, type: String })
  @ApiQuery({ name: 'actorId', required: false, type: String })
  @ApiQuery({ name: 'actorType', required: false, type: String })
  @ApiQuery({ name: 'resourceType', required: false, type: String })
  @ApiQuery({ name: 'resourceId', required: false, type: String })
  async findAll(
    @Req() request: any,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('action') action?: string,
    @Query('actorId') actorId?: string,
    @Query('actorType') actorType?: string,
    @Query('resourceType') resourceType?: string,
    @Query('resourceId') resourceId?: string
  ) {
    return this.auditService.findByTenant(this.tenantOf(request), {
      limit: limit ? parseInt(limit, 10) : undefined,
      offset: offset ? parseInt(offset, 10) : undefined,
      fromDate: fromDate ? new Date(fromDate) : undefined,
      toDate: toDate ? new Date(toDate) : undefined,
      action,
      actorId,
      actorType,
      resourceType,
      resourceId,
    });
  }

  @Get('logs/export')
  @RequirePermission('audit.view')
  @ApiOperation({ summary: 'Export audit logs for compliance (tenant-scoped)' })
  @ApiResponse({ status: 200, description: 'All audit logs in range' })
  @ApiQuery({ name: 'fromDate', required: true, type: String })
  @ApiQuery({ name: 'toDate', required: true, type: String })
  async export(
    @Req() request: any,
    @Query('fromDate') fromDate: string,
    @Query('toDate') toDate: string
  ) {
    // A BadRequestException rather than a bare Error: a bare Error surfaces as
    // a 500, which reports a client mistake as a server fault.
    if (!fromDate || !toDate) {
      throw new BadRequestException('fromDate i toDate su obavezni parametri.');
    }
    return this.auditService.exportRange(
      this.tenantOf(request),
      new Date(fromDate),
      new Date(toDate)
    );
  }

  @Get('correlation/:id')
  @RequirePermission('audit.view')
  @ApiOperation({ summary: 'Trace events by correlation ID (tenant-scoped)' })
  @ApiResponse({ status: 200, description: 'All events with this correlation ID' })
  async findByCorrelation(@Param('id') id: string, @Req() request: any) {
    return this.auditService.findByCorrelationId(id, this.tenantOf(request));
  }
}
