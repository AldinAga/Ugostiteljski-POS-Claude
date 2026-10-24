import { Body, Controller, Get, Param, Post, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RequireModule } from '../../common/guards/module.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { tenantOf } from '../../common/tenant/tenant-of';
import { ShiftService } from './shift.service';
import { ShiftReportingService } from './shift-reporting.service';
import {
  ClockInDto,
  ClockOutDto,
  ForceCloseShiftDto,
  LaborSummaryDto,
  ListShiftsDto,
} from './shift.dto';

@ApiTags('smene')
@Controller('shifts')
export class ShiftController {
  constructor(
    private readonly shiftService: ShiftService,
    private readonly reportingService: ShiftReportingService
  ) {}

  @Post('clock-in')
  @RequirePermission('work_shifts.clock')
  @ApiOperation({ summary: 'Prijavi početak smene (clock-in)' })
  @ApiResponse({ status: 201, description: 'Smena je otvorena' })
  async clockIn(@Body() data: ClockInDto, @Req() request: any) {
    // No tenantId/employeeId field on ClockInDto — both come from the
    // authenticated request, never the client. Self clock-in only.
    return this.shiftService.clockIn({
      ...data,
      tenantId: tenantOf(request),
      employeeId: this.employeeOf(request),
      openedByEmployeeId: this.employeeOf(request),
    });
  }

  @Post(':id/clock-out')
  @RequirePermission('work_shifts.clock')
  @ApiOperation({ summary: 'Prijavi kraj sopstvene smene (clock-out)' })
  @ApiResponse({ status: 200, description: 'Smena je zatvorena' })
  @ApiResponse({ status: 403, description: 'Ne možete zatvoriti tuđu smenu' })
  @ApiResponse({
    status: 404,
    description: 'Smena nije pronađena (ili ne pripada pozivaocevom tenant-u)',
  })
  async clockOut(@Param('id') id: string, @Body() data: ClockOutDto, @Req() request: any) {
    const employeeId = this.employeeOf(request);
    return this.shiftService.clockOut(
      id,
      { note: data.note, closedByEmployeeId: employeeId, requestingEmployeeId: employeeId },
      tenantOf(request)
    );
  }

  @Post(':id/force-close')
  @RequirePermission('work_shifts.manage')
  @ApiOperation({ summary: 'Zatvori tuđu (zaboravljenu) smenu — menadžer' })
  @ApiResponse({ status: 200, description: 'Smena je zatvorena' })
  @ApiResponse({
    status: 404,
    description: 'Smena nije pronađena (ili ne pripada pozivaocevom tenant-u)',
  })
  async forceClose(@Param('id') id: string, @Body() data: ForceCloseShiftDto, @Req() request: any) {
    return this.shiftService.clockOut(
      id,
      { note: data.note, closedByEmployeeId: data.closedByEmployeeId ?? this.employeeOf(request) },
      tenantOf(request)
    );
  }

  @Get('current')
  @RequirePermission('work_shifts.clock')
  @ApiOperation({ summary: 'Sopstvena otvorena smena' })
  @ApiResponse({ status: 200, description: 'Otvorena smena' })
  @ApiResponse({ status: 404, description: 'Nema otvorene smene' })
  async current(@Req() request: any) {
    return this.shiftService.getCurrentShift(this.employeeOf(request), tenantOf(request));
  }

  @Get()
  @RequirePermission('work_shifts.manage')
  @ApiOperation({ summary: 'Listaj smene (pagirano) — menadžerski pregled' })
  @ApiResponse({ status: 200, description: 'Lista smena' })
  async list(@Query() query: ListShiftsDto, @Req() request: any) {
    const tenantId = tenantOf(request);
    const filters = {
      tenantId,
      locationId: query.locationId,
      employeeId: query.employeeId,
      status: query.status,
      from: query.from ? new Date(query.from) : undefined,
      to: query.to ? new Date(query.to) : undefined,
      page: query.page,
      pageSize: query.pageSize,
    };
    return this.paginate(
      this.shiftService.listShifts(filters),
      this.shiftService.countShifts(filters),
      query.page,
      query.pageSize
    );
  }

  @Get('reports/labor-summary')
  @RequirePermission('work_shifts.manage')
  @ApiOperation({ summary: 'Sati, kašnjenje, prekovremeni rad i trošak rada po zaposlenom' })
  @ApiResponse({ status: 200, description: 'Izveštaj o radu' })
  async laborSummary(@Query() query: LaborSummaryDto, @Req() request: any) {
    return this.reportingService.laborSummary({
      tenantId: tenantOf(request),
      from: new Date(query.from),
      to: new Date(query.to),
      locationId: query.locationId,
      employeeId: query.employeeId,
    });
  }

  @RequireModule('cash')
  @Get(':id/cash-sessions')
  @RequirePermission('work_shifts.manage')
  @ApiOperation({ summary: 'Kase koje su se preklapale sa ovom smenom' })
  @ApiResponse({ status: 200, description: 'Lista kasa' })
  @ApiResponse({
    status: 404,
    description: 'Smena nije pronađena (ili ne pripada pozivaocevom tenant-u)',
  })
  async cashSessions(@Param('id') id: string, @Req() request: any) {
    return this.reportingService.findOverlappingCashSessions(id, tenantOf(request));
  }

  private employeeOf(request: any): string {
    return request.employeeId ?? request.employee?.id;
  }

  private async paginate(
    itemsPromise: Promise<unknown[]>,
    countPromise: Promise<number>,
    page?: number,
    pageSize?: number
  ) {
    const [items, total] = await Promise.all([itemsPromise, countPromise]);
    const size = this.clampSize(pageSize);
    const current = this.clampPage(page);
    return { items, total, page: current, pageSize: size, pageCount: Math.ceil(total / size) };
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
