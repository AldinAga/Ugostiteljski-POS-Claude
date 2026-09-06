import { Controller, Get, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { AnalyticsService } from './analytics.service';
import {
  AnalyticsExportDto,
  AnalyticsKdsStationOptionsDto,
  AnalyticsRangeDto,
  CashAnalyticsRangeDto,
  KdsAnalyticsRangeDto,
} from './analytics.dto';

@ApiTags('analitika')
@Controller('analytics')
@RequireModule('analytics')
export class AnalyticsController {
  constructor(private readonly analyticsService: AnalyticsService) {}

  @Get('sales/daily')
  @RequirePermission('analytics.reports.view')
  @ApiOperation({
    summary: 'Prodaja po poslovnom danu (order count, promet, porez, popust, napojnica)',
  })
  @ApiResponse({ status: 200, description: 'Dnevni izveštaj prodaje' })
  async salesDaily(@Query() query: AnalyticsRangeDto, @Req() request: any) {
    const filters = this.buildFilters(query, request);
    const rows = await this.analyticsService.dailySales(filters);
    return {
      locationId: filters.locationId,
      from: filters.from ?? null,
      to: filters.to ?? null,
      rows,
    };
  }

  @Get('sales/by-item')
  @RequirePermission('analytics.reports.view')
  @ApiOperation({ summary: 'Prodaja po proizvodu (količina, promet)' })
  @ApiResponse({ status: 200, description: 'Izveštaj prodaje po proizvodu' })
  async salesByItem(@Query() query: AnalyticsRangeDto, @Req() request: any) {
    const filters = this.buildFilters(query, request);
    const rows = await this.analyticsService.salesByItem(filters);
    return {
      locationId: filters.locationId,
      from: filters.from ?? null,
      to: filters.to ?? null,
      rows,
      // Nema pouzdanog 1:1 mapiranja prodati-proizvod -> trošak po lokaciji
      // (recept je opcion, trošak je vezan za magacin), pa margina nije
      // uključena da se ne bi prikazivali izmišljeni brojevi.
      marginNote:
        'Gross margin nije uključena: cena koštanja (inventory_levels.averageCostMinor) nije pouzdano i jednoznačno povezana sa prodatim katalog proizvodom po lokaciji.',
    };
  }

  @Get('sales/by-employee')
  @RequirePermission('analytics.reports.view')
  @ApiOperation({ summary: 'Prodaja po zaposlenom (broj transakcija, naplaćen iznos)' })
  @ApiResponse({ status: 200, description: 'Izveštaj prodaje po zaposlenom' })
  async salesByEmployee(@Query() query: AnalyticsRangeDto, @Req() request: any) {
    const filters = this.buildFilters(query, request);
    const rows = await this.analyticsService.salesByEmployee(filters);
    return {
      locationId: filters.locationId,
      from: filters.from ?? null,
      to: filters.to ?? null,
      rows,
    };
  }

  @Get('cash/sessions')
  @RequirePermission('analytics.reports.view')
  @ApiOperation({ summary: 'Gotovinske sesije sa varijansom, filtrirane po periodu/zaposlenom' })
  @ApiResponse({ status: 200, description: 'Lista gotovinskih sesija' })
  async cashSessions(@Query() query: CashAnalyticsRangeDto, @Req() request: any) {
    const filters = {
      locationId: query.locationId,
      tenantId: request?.tenantId,
      from: query.from,
      to: query.to,
      employeeId: query.employeeId,
    };
    const rows = await this.analyticsService.cashSessionVariance(filters);
    return { locationId: filters.locationId, from: filters.from, to: filters.to, rows };
  }

  @Get('cash/trend')
  @RequirePermission('analytics.reports.view')
  @ApiOperation({ summary: 'Dnevni trend varijanse gotovinskih sesija' })
  @ApiResponse({ status: 200, description: 'Trend varijanse po danu' })
  async cashTrend(@Query() query: CashAnalyticsRangeDto, @Req() request: any) {
    const filters = {
      locationId: query.locationId,
      tenantId: request?.tenantId,
      from: query.from,
      to: query.to,
    };
    const rows = await this.analyticsService.cashVarianceTrend(filters);
    return { locationId: filters.locationId, from: filters.from, to: filters.to, rows };
  }

  @Get('kds/performance')
  @RequirePermission('analytics.reports.view')
  @ApiOperation({ summary: 'KDS performanse po stanici (item-level ready-latency metrike)' })
  @ApiResponse({ status: 200, description: 'Performanse po stanici' })
  async kdsPerformance(@Query() query: KdsAnalyticsRangeDto, @Req() request: any) {
    const filters = {
      locationId: query.locationId,
      tenantId: request?.tenantId,
      from: query.from,
      to: query.to,
      stationId: query.stationId,
    };
    const rows = await this.analyticsService.kdsTicketPerformance(filters);
    return { locationId: filters.locationId, from: filters.from, to: filters.to, rows };
  }

  @Get('kds/sla-breach')
  @RequirePermission('analytics.reports.view')
  @ApiOperation({ summary: 'SLA breach rate po stanici, pod trenutnim podešavanjima stanice' })
  @ApiResponse({ status: 200, description: 'SLA breach rate po stanici' })
  async kdsSlaBreach(@Query() query: KdsAnalyticsRangeDto, @Req() request: any) {
    const filters = {
      locationId: query.locationId,
      tenantId: request?.tenantId,
      from: query.from,
      to: query.to,
      stationId: query.stationId,
    };
    const rows = await this.analyticsService.kdsSlaBreachRate(filters);
    return { locationId: filters.locationId, from: filters.from, to: filters.to, rows };
  }

  @Get('filters/employees')
  @RequirePermission('analytics.reports.view')
  @ApiOperation({
    summary: 'Lista zaposlenih tenanta za analytics filter (i neaktivni, sa isActive)',
  })
  @ApiResponse({ status: 200, description: 'Lista zaposlenih' })
  async filterEmployees(@Req() request: any) {
    return this.analyticsService.getFilterEmployees(request?.tenantId);
  }

  @Get('filters/kds-stations')
  @RequirePermission('analytics.reports.view')
  @ApiOperation({ summary: 'Lista KDS stanica lokacije za analytics filter' })
  @ApiResponse({ status: 200, description: 'Lista stanica' })
  async filterKdsStations(@Query() query: AnalyticsKdsStationOptionsDto, @Req() request: any) {
    return this.analyticsService.getFilterKdsStations(query.locationId, request?.tenantId);
  }

  @Get('export/csv')
  @RequirePermission('analytics.reports.export')
  @ApiOperation({
    summary:
      'Izvezi izveštaj (daily | by-item | by-employee | cash-sessions | cash-trend | kds-performance | kds-sla-breach) kao CSV',
  })
  @ApiResponse({ status: 200, description: 'CSV fajl' })
  async exportCsv(@Query() query: AnalyticsExportDto, @Req() request: any, @Res() res: Response) {
    const filters = this.buildExportFilters(query, request);
    const { filename, csv } = await this.analyticsService.toCsv(query.report, filters);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  }

  private buildFilters(query: AnalyticsRangeDto, request: any) {
    return {
      locationId: query.locationId,
      tenantId: request?.tenantId,
      from: query.from,
      to: query.to,
    };
  }

  /**
   * Za CSV export: `employeeId`/`stationId` moraju stići do servisa —
   * prosto kopiranje samo `locationId`/`tenantId`/`from`/`to` (kao u
   * `buildFilters`) bi ih tiho odbacilo, pa bi filtriran cash/KDS izvoz
   * tiho izvezao NEfiltrirane podatke (DTO validacija propušta ova polja
   * kroz whitelist, ali ih servis nikad ne bi video bez ovoga).
   */
  private buildExportFilters(query: AnalyticsExportDto, request: any) {
    return {
      locationId: query.locationId,
      tenantId: request?.tenantId,
      from: query.from,
      to: query.to,
      employeeId: query.employeeId,
      stationId: query.stationId,
    };
  }
}
