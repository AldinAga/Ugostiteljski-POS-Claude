import { Controller, Get, Query, Param } from '@nestjs/common';
import { AuditService } from './audit.service';
import { ApiTags, ApiOperation, ApiResponse, ApiQuery } from '@nestjs/swagger';

@ApiTags('audit')
@Controller('audit')
export class AuditController {
  constructor(private readonly auditService: AuditService) {}

  @Get('logs')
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
    @Query('tenantId') tenantId: string,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('fromDate') fromDate?: string,
    @Query('toDate') toDate?: string,
    @Query('action') action?: string,
    @Query('actorId') actorId?: string,
    @Query('actorType') actorType?: string,
    @Query('resourceType') resourceType?: string,
    @Query('resourceId') resourceId?: string,
  ) {
    if (!tenantId) {
      throw new Error('tenantId query parameter is required');
    }
    return this.auditService.findByTenant(tenantId, {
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
  @ApiOperation({ summary: 'Export audit logs for compliance (tenant-scoped)' })
  @ApiResponse({ status: 200, description: 'All audit logs in range' })
  @ApiQuery({ name: 'tenantId', required: true, type: String })
  @ApiQuery({ name: 'fromDate', required: true, type: String })
  @ApiQuery({ name: 'toDate', required: true, type: String })
  async export(
    @Query('tenantId') tenantId: string,
    @Query('fromDate') fromDate: string,
    @Query('toDate') toDate: string,
  ) {
    if (!tenantId || !fromDate || !toDate) {
      throw new Error('tenantId, fromDate, and toDate query parameters are required');
    }
    return this.auditService.exportRange(tenantId, new Date(fromDate), new Date(toDate));
  }

  @Get('correlation/:id')
  @ApiOperation({ summary: 'Trace events by correlation ID' })
  @ApiResponse({ status: 200, description: 'All events with this correlation ID' })
  async findByCorrelation(@Param('id') id: string) {
    return this.auditService.findByCorrelationId(id);
  }
}