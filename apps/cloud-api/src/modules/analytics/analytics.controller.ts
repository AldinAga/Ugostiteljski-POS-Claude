import { BadRequestException, Controller, Get, Query, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { AnalyticsService } from './analytics.service';
import { FiscalAnalyticsService } from './fiscal-analytics.service';
import { CogsMarginService } from './cogs-margin.service';
import {
  AnalyticsExportDto,
  CogsMarginQueryDto,
  AnalyticsKdsStationOptionsDto,
  AnalyticsRangeDto,
  CashAnalyticsRangeDto,
  FiscalDocumentsQueryDto,
  FiscalSummaryQueryDto,
  KdsAnalyticsRangeDto,
} from './analytics.dto';

@ApiTags('analitika')
@Controller('analytics')
@RequireModule('analytics')
export class AnalyticsController {
  constructor(
    private readonly analyticsService: AnalyticsService,
    private readonly fiscalAnalytics: FiscalAnalyticsService,
    private readonly cogsMarginService: CogsMarginService
  ) {}

  @Get('fiscal/documents')
  @RequirePermission('analytics.reports.view')
  @ApiOperation({
    summary: 'Fiskalni dokumenti sa gateway-a (lista, najnoviji prvi, kursor)',
  })
  @ApiResponse({ status: 200, description: 'Strana dokumenata i nextCursor' })
  async fiscalDocuments(@Query() query: FiscalDocumentsQueryDto, @Req() request: any) {
    return this.fiscalAnalytics.listDocuments({
      tenantId: this.tenantOf(request),
      locationId: query.locationId,
      from: query.from,
      to: query.to,
      invoiceType: query.type,
      transactionType: query.transactionType,
      status: query.status,
      cursor: query.cursor,
      limit: query.limit,
    });
  }

  @Get('fiscal/summary')
  @RequirePermission('analytics.reports.view')
  @ApiOperation({
    summary: 'Fiskalizacija po danu: brojevi i iznosi po tipu, porez po oznaci, storno, neuspeli',
  })
  @ApiResponse({ status: 200, description: 'Dnevni zbirovi fiskalnih dokumenata' })
  async fiscalSummary(@Query() query: FiscalSummaryQueryDto, @Req() request: any) {
    const summary = await this.fiscalAnalytics.summary({
      tenantId: this.tenantOf(request),
      locationId: query.locationId,
      from: query.from,
      to: query.to,
    });
    return { locationId: query.locationId, from: query.from, to: query.to, ...summary };
  }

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
      // Margina ostaje van ovog izveštaja namerno: red sa marginom, bez podatka
      // koliki deo prometa uopšte ima poznat trošak, čita se kao margina
      // perioda. Taj kontekst nosi `GET /analytics/margin-by-item`.
      marginNote:
        'Gross margin nije uključena u ovaj izveštaj. Koristi /analytics/margin-by-item, koji uz redove vraća i `coverage` — koliko stavki ima poznat standardni trošak i koliki deo prometa te cifre pokrivaju.',
    };
  }

  @Get('margin-by-item')
  @RequirePermission('analytics.reports.view')
  @ApiOperation({
    summary:
      'Margina po proizvodu iz standardnog troška, sa pokrivenošću (koliki deo prometa cifre opisuju)',
  })
  @ApiResponse({ status: 200, description: 'Redovi margine i blok `coverage`' })
  async marginByItem(@Query() query: AnalyticsRangeDto, @Req() request: any) {
    const filters = this.buildFilters(query, request);

    const report = await this.analyticsService.marginByItem(filters);

    return {
      locationId: filters.locationId,
      from: filters.from ?? null,
      to: filters.to ?? null,
      ...report,
    };
  }

  @Get('cogs-margin')
  @RequirePermission('analytics.reports.view')
  @ApiOperation({
    summary:
      'Margina iz snimljenog troška (prosečna nabavna cena u trenutku prodaje), sa pokrivenošću',
  })
  @ApiResponse({ status: 200, description: 'Redovi po grupi, coverage i coverageWarning' })
  async cogsMargin(@Query() query: CogsMarginQueryDto, @Req() request: any) {
    return this.cogsMarginService.report({
      tenantId: this.tenantOf(request),
      locationId: query.locationId,
      groupBy: query.groupBy,
      from: query.from,
      to: query.to,
    });
  }

  @Get('purchase-price-variance')
  @RequirePermission('analytics.reports.view')
  @ApiOperation({
    summary: 'Standardni trošak vs stvarno plaćena cena na prijemu robe, po artiklu',
  })
  @ApiResponse({ status: 200, description: 'Redovi varijanse nabavne cene' })
  async purchasePriceVariance(@Query() query: AnalyticsRangeDto, @Req() request: any) {
    const filters = this.buildFilters(query, request);
    const report = await this.analyticsService.purchasePriceVariance(filters);
    return {
      locationId: filters.locationId,
      from: filters.from ?? null,
      to: filters.to ?? null,
      ...report,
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

  @Get('payments/by-method')
  @RequirePermission('analytics.reports.view')
  @ApiOperation({ summary: 'Naplata po načinu plaćanja (gotovina, kartica, ...), bez storna' })
  @ApiResponse({ status: 200, description: 'Broj i iznos naplate po načinu plaćanja' })
  async paymentsByMethod(@Query() query: AnalyticsRangeDto, @Req() request: any) {
    const filters = this.buildFilters(query, request);
    const rows = await this.analyticsService.paymentsByMethod(filters);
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
      tenantId: this.tenantOf(request),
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
      tenantId: this.tenantOf(request),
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
      tenantId: this.tenantOf(request),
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
      tenantId: this.tenantOf(request),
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
    // Checked, not optional-chained. `getFilterEmployees` used to fall back to
    // a WHERE-less query over every employee in the installation, and
    // `request?.tenantId` is what made `undefined` expressible here.
    return this.analyticsService.getFilterEmployees(this.tenantOf(request));
  }

  @Get('filters/kds-stations')
  @RequirePermission('analytics.reports.view')
  @ApiOperation({ summary: 'Lista KDS stanica lokacije za analytics filter' })
  @ApiResponse({ status: 200, description: 'Lista stanica' })
  async filterKdsStations(@Query() query: AnalyticsKdsStationOptionsDto, @Req() request: any) {
    return this.analyticsService.getFilterKdsStations(query.locationId, this.tenantOf(request));
  }

  @Get('export/csv')
  @RequirePermission('analytics.reports.export')
  @ApiOperation({
    summary:
      'Izvezi izveštaj (daily | by-item | by-employee | cash-sessions | cash-trend | kds-performance | kds-sla-breach) kao CSV ili XLSX (?format=csv|xlsx, podrazumevano csv)',
  })
  @ApiResponse({ status: 200, description: 'CSV ili XLSX fajl' })
  async exportCsv(@Query() query: AnalyticsExportDto, @Req() request: any, @Res() res: Response) {
    const filters = this.buildExportFilters(query, request);

    if (query.format === 'xlsx') {
      const { filename, buffer } = await this.analyticsService.toXlsx(query.report, filters);
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send(buffer);
      return;
    }

    const { filename, csv } = await this.analyticsService.toCsv(query.report, filters);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(csv);
  }

  /**
   * The authenticated tenant, for the methods that REQUIRE one.
   *
   * TenancyGuard already throws when the tenant is missing, so this is
   * unreachable in the running app. It is here because `buildFilters` types the
   * tenant as optional while `marginByItem` and `getFilterEmployees` require
   * it: without the check a cast would be the only thing bridging them, and a
   * cast is exactly the wrong thing to bridge an authorization value with.
   */
  private tenantOf(request: { tenantId?: string }): string {
    const tenantId = request?.tenantId;
    if (!tenantId) throw new BadRequestException('Nedostaje tenant u zahtevu.');
    return tenantId;
  }

  private buildFilters(query: AnalyticsRangeDto, request: any) {
    return {
      locationId: query.locationId,
      tenantId: this.tenantOf(request),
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
      tenantId: this.tenantOf(request),
      from: query.from,
      to: query.to,
      employeeId: query.employeeId,
      stationId: query.stationId,
    };
  }
}
