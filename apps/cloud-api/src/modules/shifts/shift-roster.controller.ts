import {
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Post,
  Body,
  Query,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AllowApiKey } from '../../common/guards/jwt-auth.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { tenantOf } from '../../common/tenant/tenant-of';
import { RosterService } from './shift-roster.service';
import { RbacService } from '../auth/rbac.service';
import { CreateRosterEntryDto, ListRosterEntriesDto } from './shift.dto';

@ApiTags('raspored')
@Controller('roster')
@AllowApiKey()
export class ShiftRosterController {
  constructor(
    private readonly rosterService: RosterService,
    private readonly rbacService: RbacService
  ) {}

  @Post()
  @RequirePermission('roster.manage')
  @ApiOperation({ summary: 'Zakaži unos u rasporedu' })
  @ApiResponse({ status: 201, description: 'Unos u rasporedu je kreiran' })
  async create(@Body() data: CreateRosterEntryDto, @Req() request: any) {
    return this.rosterService.createEntry({
      tenantId: tenantOf(request),
      locationId: data.locationId,
      employeeId: data.employeeId,
      roleId: data.roleId,
      scheduledStart: new Date(data.scheduledStart),
      scheduledEnd: new Date(data.scheduledEnd),
      note: data.note,
      createdByEmployeeId: this.employeeOf(request),
    });
  }

  /**
   * No single @RequirePermission works here: a manager with `roster.view`
   * sees the full filtered list, and an employee who only holds
   * `work_shifts.clock` (no `roster.view`) may see ONLY their own upcoming
   * entries — this codebase's RequirePermission decorator has no "or owns
   * the row" escape hatch (checked payment.controller.ts for precedent —
   * none exists), so the split is resolved here by calling RbacService
   * directly rather than inventing a decorator for a single call site.
   */
  @Get()
  @RequirePermission('roster.view')
  @ApiOperation({ summary: 'Listaj raspored (menadžerski ili sopstveni pregled)' })
  @ApiResponse({ status: 200, description: 'Lista unosa u rasporedu' })
  async list(@Query() query: ListRosterEntriesDto, @Req() request: any) {
    const tenantId = tenantOf(request);
    const employeeId = this.employeeOf(request);
    if (!employeeId) {
      throw new ForbiddenException('Autentifikacija je obavezna za pregled rasporeda');
    }
    const canViewAll = await this.rbacService.canAccess(tenantId, employeeId, 'roster.view');
    if (!canViewAll) {
      const canViewSelf = await this.rbacService.canAccess(
        tenantId,
        employeeId,
        'work_shifts.clock'
      );
      if (!canViewSelf) {
        throw new ForbiddenException('Nemate dozvolu za pregled rasporeda');
      }
    }

    const filters = {
      tenantId,
      // A caller without roster.view is always scoped to themselves,
      // regardless of what employeeId the query string asked for.
      locationId: query.locationId,
      employeeId: canViewAll ? query.employeeId : employeeId,
      status: query.status,
      from: query.from ? new Date(query.from) : undefined,
      to: query.to ? new Date(query.to) : undefined,
      page: query.page,
      pageSize: query.pageSize,
    };
    const [items, total] = await Promise.all([
      this.rosterService.listEntries(filters),
      this.rosterService.countEntries(filters),
    ]);
    const pageSize = this.clampSize(query.pageSize);
    const page = this.clampPage(query.page);
    return { items, total, page, pageSize, pageCount: Math.ceil(total / pageSize) };
  }

  @Delete(':id')
  @RequirePermission('roster.manage')
  @ApiOperation({ summary: 'Otkaži unos u rasporedu' })
  @ApiResponse({ status: 200, description: 'Unos u rasporedu je otkazan' })
  @ApiResponse({
    status: 404,
    description: 'Unos nije pronađen (ili ne pripada pozivaocevom tenant-u)',
  })
  async cancel(@Param('id') id: string, @Req() request: any) {
    return this.rosterService.cancelEntry(id, tenantOf(request));
  }

  private employeeOf(request: any): string {
    return request.employeeId ?? request.employee?.id;
  }

  private clampPage(page?: number): number {
    if (page === undefined || page === null) return 1;
    return Math.max(Math.trunc(page), 1);
  }

  private clampSize(pageSize?: number): number {
    if (pageSize === undefined || pageSize === null) return 50;
    return Math.min(Math.max(Math.trunc(pageSize), 1), 200);
  }
}
