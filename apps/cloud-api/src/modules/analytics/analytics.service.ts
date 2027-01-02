import {
  BadRequestException,
  Injectable,
  Inject,
  InternalServerErrorException,
} from '@nestjs/common';
import * as schema from '../../database/schema';
import { and, asc, eq, gte, inArray, lte, sql } from 'drizzle-orm';
import ExcelJS from 'exceljs';
import { getStationSlaThresholds } from '../kds/kds-sla.util';
import type { AnalyticsExportReport } from './analytics.dto';
import { lineCogsMinor, unitCostFromRecipe, type RecipeLine } from './standard-cost';

/**
 * Već-oblikovani redovi jednog izveštaja, deljeni između CSV i XLSX
 * formatera — jedini izvor "šta znači ovaj izveštaj" ostaje ovde, oba
 * formata samo drugačije serijalizuju iste podatke. `filenameBase` je bez
 * ekstenzije; svaki formater dodaje svoju.
 */
interface ExportTable {
  filenameBase: string;
  header: string[];
  rows: Array<Array<string | number>>;
}

export interface AnalyticsRangeFilters {
  locationId: string;
  tenantId: string;
  from?: string;
  to?: string;
}

export interface CashAnalyticsFilters {
  locationId: string;
  tenantId: string;
  from: string;
  to: string;
  employeeId?: string;
}

export interface KdsAnalyticsFilters {
  locationId: string;
  tenantId: string;
  stationId?: string;
  from: string;
  to: string;
}

export interface CashSessionVarianceRow {
  sessionId: string;
  status: string;
  openedByEmployeeId: string | null;
  openedByEmployeeName: string | null;
  latestCloseCountByEmployeeId: string | null;
  latestCloseCountByEmployeeName: string | null;
  openedAt: string;
  closedAt: string | null;
  openingFloatMinor: number;
  closingCountMinor: number | null;
  expectedCashMinor: number | null;
  varianceMinor: number | null;
  /**
   * Non-null when a cash movement landed AFTER this session was closed, which
   * means the variance figures above no longer add up. Surfaced so a stale
   * reconciliation is visible in the report rather than only in the database.
   */
  reconciliationStaleAt: string | null;
}

export interface CashVarianceTrendRow {
  date: string;
  sessionCount: number;
  totalVarianceMinor: number;
  avgVarianceMinor: number;
}

export interface KdsTicketPerformanceRow {
  stationId: string;
  stationName: string;
  ticketCount: number;
  ticketItemCount: number;
  avgElapsedSeconds: number | null;
  medianElapsedSeconds: number | null;
  /** Phase 6 §14 — the outlier percentiles median alone hides: a station whose
   *  P50 looks fine can still have a P90/P95 tail bad enough to be the thing
   *  guests actually notice. */
  p90ElapsedSeconds: number | null;
  p95ElapsedSeconds: number | null;
}

export interface KdsSlaBreachRow {
  stationId: string;
  stationName: string;
  breachCount: number;
  totalCount: number;
  breachRatePercent: number;
}

export interface FilterOption {
  id: string;
  name: string;
}

export interface EmployeeFilterOption extends FilterOption {
  isActive: boolean;
}

/** Postgres error class 22 ("data exception") covers invalid timezone-name errors from `AT TIME ZONE`. */
const PG_INVALID_TIMEZONE_ERROR_CODES = new Set(['22023', '22009']);

export interface DailySalesRow {
  businessDate: string;
  orderCount: number;
  /** Turnover incl. non_fiscal bills. Training bills are never in it. */
  grossRevenueMinor: number;
  /** The part of grossRevenueMinor taken on non_fiscal bills (not a taxpayer, no fiscal receipt). */
  nonFiscalRevenueMinor: number;
  /** How many of orderCount are non_fiscal bills. */
  nonFiscalOrderCount: number;
  /** VAT of the fiscal bills only: non_fiscal bills carry no fiscal VAT. */
  taxMinor: number;
  discountMinor: number;
  tipMinor: number;
}

export interface SalesByItemRow {
  productId: string | null;
  productName: string;
  quantitySold: number;
  revenueMinor: number;
}

/**
 * `marginByItem` requires the tenant, where the sibling reports take it as
 * `tenantId?`. That difference is deliberate: an optional authorization
 * parameter is what let two endpoints in this codebase ship with no tenant
 * scoping at all — it was introduced optional so existing callers kept
 * compiling, and the callers were then never updated. New code does not add to
 * that surface. The existing `AnalyticsRangeFilters` is converged separately.
 */
export type MarginByItemFilters = AnalyticsRangeFilters & { tenantId: string };
export type PurchasePriceVarianceFilters = AnalyticsRangeFilters & { tenantId: string };

export interface PurchasePriceVarianceRow {
  inventoryProductId: string;
  inventoryProductName: string;
  receiptsCount: number;
  quantityReceived: number;
  standardCostMinor: number;
  /** Quantity-weighted average of what was actually paid across receipts. */
  actualCostMinor: number;
  /** actualCostMinor - standardCostMinor, per unit. Positive = paid more
   *  than standard (unfavorable); negative = paid less (favorable). */
  varianceMinor: number;
  /** varianceMinor * quantityReceived — the total money the variance is
   *  worth over the period, which is what a manager actually needs to see:
   *  a large per-unit variance on a rarely-bought item costs less than a
   *  small one on a high-volume staple. */
  totalVarianceMinor: number;
}

export interface PurchasePriceVarianceResponse {
  rows: PurchasePriceVarianceRow[];
}

export interface MarginByItemRow {
  productId: string | null;
  productName: string;
  quantitySold: number;
  revenueMinor: number;
  /** null when the cost is unknown — never 0 as a stand-in. */
  cogsMinor: number | null;
  marginMinor: number | null;
  /** Present only when cogsMinor is null. */
  costUnknownReason?: 'no-recipe' | 'ingredient-without-cost';
  missingIngredients?: string[];
}

export interface MarginByItemResponse {
  rows: MarginByItemRow[];
  /**
   * How much of the range the margin figures actually describe.
   *
   * Without this, a caller summing `marginMinor` gets a real number over an
   * unstated subset and reads it as the margin for the period. The uncosted
   * revenue does not appear anywhere in the sum, so nothing about the total
   * looks wrong.
   */
  coverage: {
    itemsWithKnownCost: number;
    itemsWithUnknownCost: number;
    revenueWithKnownCostMinor: number;
    totalRevenueMinor: number;
  };
}

export interface PaymentsByMethodRow {
  methodType: string;
  paymentCount: number;
  amountMinor: number;
}

export interface SalesByEmployeeRow {
  employeeId: string | null;
  employeeName: string | null;
  transactionCount: number;
  totalCapturedMinor: number;
}

// Statusi narudžbe koji se isključuju iz izveštaja o stvarnoj prodaji
// (otkazane/poništene narudžbe ne predstavljaju realizovan promet).
const EXCLUDED_ORDER_STATUSES = ['voided', 'cancelled'] as const;

/**
 * Analytics je isključivo READ-ONLY projekcija nad orders/payments/orderItems
 * (vidi docs/architecture/domain-boundaries.md — "Nije source-of-truth za
 * transakcije; čita iz drugih domena kroz projekcije"). Ovaj servis nikad ne
 * piše u te tabele, samo agregira.
 *
 * Margina (cena koštanja) je i dalje IZOSTAVLJENA iz `salesByItem`, ali razlog
 * više nije da je neizračunljiva — nego da bi je taj izveštaj prikazao kao broj
 * bez naznake koliko prometa zapravo pokriva. Original prigovor je glasio:
 * trošak sirovine (`inventory_levels.averageCostMinor`) vezan je za par
 * (warehouse, inventoryProduct), ne za prodati katalog proizvod, pa jednoznačno
 * mapiranje proizvod → trošak ne postoji i brojevi bi bili izmišljeni.
 *
 * Taj prigovor je otklonjen prelaskom na STANDARDNI TROŠAK
 * (`inventory_products.default_cost_minor`, planska cena po proizvodu, ne po
 * magacinu) — vidi `standard-cost.ts`. Mapiranje sada postoji, pa margina živi
 * u zasebnom izveštaju `marginByItem`, koji uz redove obavezno vraća i
 * `coverage`: koliko stavki ima poznat trošak i koliki deo prometa te cifre
 * uopšte opisuju. `SalesByItemRow` ostaje bez `marginMinor` namerno — jedan red
 * bez tog konteksta je upravo ono što bi se pogrešno pročitalo kao margina
 * perioda.
 */
@Injectable()
export class AnalyticsService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  /**
   * Prodaja agregirana po poslovnom danu (businessDate), za dati opseg.
   * Promet (grossRevenueMinor) dolazi iz `payments` (samo status='captured'),
   * dok porez/popust/napojnica dolaze iz `orders` (već agregirani po narudžbi
   * kroz recalculateTotals u orders modulu). Namerno se agregiraju odvojeno
   * i spajaju po businessDate u JS-u (mala, već-agregirana lista po danu),
   * jer bi JOIN narudžbi sa (potencijalno više) plaćanja po narudžbi
   * duplirao redove i pokvario sumu poreza/popusta/napojnice.
   */
  async dailySales(filters: AnalyticsRangeFilters): Promise<DailySalesRow[]> {
    const orderPredicates = this.orderPredicates(filters, true);

    const orderAgg = await this.db
      .select({
        businessDate: schema.orders.businessDate,
        orderCount: sql<number>`count(*)`,
        nonFiscalOrderCount: sql<number>`count(*) filter (where ${schema.orders.receiptKind} = 'non_fiscal')`,
        taxMinor: sql<number>`coalesce(sum(${schema.orders.taxMinor}) filter (where ${schema.orders.receiptKind} = 'fiscal'), 0)`,
        discountMinor: sql<number>`coalesce(sum(${schema.orders.discountMinor}), 0)`,
        tipMinor: sql<number>`coalesce(sum(${schema.orders.tipMinor}), 0)`,
      })
      .from(schema.orders)
      .where(and(...orderPredicates))
      .groupBy(schema.orders.businessDate)
      .orderBy(asc(schema.orders.businessDate));

    const paymentPredicates = [
      eq(schema.payments.status, 'captured' as any),
      ...this.orderPredicates(filters, false),
    ];

    const paymentAgg = await this.db
      .select({
        businessDate: schema.orders.businessDate,
        grossRevenueMinor: sql<number>`coalesce(sum(${schema.payments.amountMinor}), 0)`,
        nonFiscalRevenueMinor: sql<number>`coalesce(sum(${schema.payments.amountMinor}) filter (where ${schema.orders.receiptKind} = 'non_fiscal'), 0)`,
      })
      .from(schema.payments)
      .innerJoin(schema.orders, eq(schema.payments.orderId, schema.orders.id))
      .where(and(...paymentPredicates))
      .groupBy(schema.orders.businessDate);

    const revenueByDate = new Map<string, { gross: number; nonFiscal: number }>();
    for (const row of paymentAgg) {
      revenueByDate.set(row.businessDate, {
        gross: Number(row.grossRevenueMinor ?? 0),
        nonFiscal: Number(row.nonFiscalRevenueMinor ?? 0),
      });
    }

    return orderAgg.map((row: any) => ({
      businessDate: row.businessDate,
      orderCount: Number(row.orderCount ?? 0),
      grossRevenueMinor: revenueByDate.get(row.businessDate)?.gross ?? 0,
      nonFiscalRevenueMinor: revenueByDate.get(row.businessDate)?.nonFiscal ?? 0,
      nonFiscalOrderCount: Number(row.nonFiscalOrderCount ?? 0),
      taxMinor: Number(row.taxMinor ?? 0),
      discountMinor: Number(row.discountMinor ?? 0),
      tipMinor: Number(row.tipMinor ?? 0),
    }));
  }

  /**
   * Prodaja po proizvodu: prodata količina i promet (lineTotalMinor), uz
   * isključivanje poništenih (voided) stavki iz stvarne prodaje. Margina se
   * ne računa — vidi napomenu na klasi.
   */
  async salesByItem(filters: AnalyticsRangeFilters): Promise<SalesByItemRow[]> {
    const predicates = [
      sql`${schema.orderItems.status} <> 'voided'`,
      ...this.orderPredicates(filters, true),
    ];

    const rows = await this.db
      .select({
        productId: schema.orderItems.productId,
        productName: schema.orderItems.productName,
        quantitySold: sql<number>`coalesce(sum(${schema.orderItems.quantity}), 0)`,
        revenueMinor: sql<number>`coalesce(sum(${schema.orderItems.lineTotalMinor}), 0)`,
      })
      .from(schema.orderItems)
      .innerJoin(schema.orders, eq(schema.orderItems.orderId, schema.orders.id))
      .where(and(...predicates))
      .groupBy(schema.orderItems.productId, schema.orderItems.productName);

    return rows
      .map((row: any) => ({
        productId: row.productId ?? null,
        productName: row.productName,
        quantitySold: Number(row.quantitySold ?? 0),
        revenueMinor: Number(row.revenueMinor ?? 0),
      }))
      .sort((a: SalesByItemRow, b: SalesByItemRow) => b.revenueMinor - a.revenueMinor);
  }

  /**
   * Naplata po načinu plaćanja (gotovina / kartica / ...). Isti skup plaćanja
   * kao `dailySales.grossRevenueMinor` — samo `captured`, iste predikate nad
   * narudžbom (bez isključivanja poništenih narudžbi, kao i tamo) — pa zbir
   * redova odgovara prometu tog perioda. Stornirana deonica podeljenog računa
   * ima status 'voided' i zato ne ulazi ni u zbir ni u broj plaćanja.
   */
  async paymentsByMethod(filters: AnalyticsRangeFilters): Promise<PaymentsByMethodRow[]> {
    const predicates = [
      eq(schema.payments.status, 'captured' as any),
      ...this.orderPredicates(filters, false),
    ];

    const rows = await this.db
      .select({
        methodType: schema.payments.methodType,
        paymentCount: sql<number>`count(*)`,
        amountMinor: sql<number>`coalesce(sum(${schema.payments.amountMinor}), 0)`,
      })
      .from(schema.payments)
      .innerJoin(schema.orders, eq(schema.payments.orderId, schema.orders.id))
      .where(and(...predicates))
      .groupBy(schema.payments.methodType);

    return rows
      .map((row: any) => ({
        methodType: String(row.methodType),
        paymentCount: Number(row.paymentCount ?? 0),
        amountMinor: Number(row.amountMinor ?? 0),
      }))
      .sort((a: PaymentsByMethodRow, b: PaymentsByMethodRow) => b.amountMinor - a.amountMinor);
  }

  /**
   * Prodaja po zaposlenom, na osnovu ko je evidentirao plaćanje
   * (`payments.employeeId`). Samo `status='captured'` plaćanja se broje kao
   * stvaran promet.
   */
  async salesByEmployee(filters: AnalyticsRangeFilters): Promise<SalesByEmployeeRow[]> {
    const predicates = [
      eq(schema.payments.status, 'captured' as any),
      ...this.orderPredicates(filters, false),
    ];

    const rows = await this.db
      .select({
        employeeId: schema.payments.employeeId,
        firstName: schema.employees.firstName,
        lastName: schema.employees.lastName,
        transactionCount: sql<number>`count(*)`,
        totalCapturedMinor: sql<number>`coalesce(sum(${schema.payments.amountMinor}), 0)`,
      })
      .from(schema.payments)
      .innerJoin(schema.orders, eq(schema.payments.orderId, schema.orders.id))
      .leftJoin(schema.employees, eq(schema.payments.employeeId, schema.employees.id))
      .where(and(...predicates))
      .groupBy(schema.payments.employeeId, schema.employees.firstName, schema.employees.lastName);

    return rows
      .map((row: any) => ({
        employeeId: row.employeeId ?? null,
        employeeName: this.formatEmployeeName(row.firstName, row.lastName),
        transactionCount: Number(row.transactionCount ?? 0),
        totalCapturedMinor: Number(row.totalCapturedMinor ?? 0),
      }))
      .sort(
        (a: SalesByEmployeeRow, b: SalesByEmployeeRow) =>
          b.totalCapturedMinor - a.totalCapturedMinor
      );
  }

  // -----------------------------------------------------------------------
  // Gotovinska rekonsilijacija (cash reconciliation)
  // -----------------------------------------------------------------------

  /**
   * Lista sesija (`closed`/`reconciled`, isključuje `open`) za dati opseg
   * "datuma zatvaranja" — `(closedAt AT TIME ZONE locations.timezone)::date`,
   * NE `orders.businessDate` (drugačiji koncept — vidi DTO opis). Opener
   * (`cashSessions.employeeId`) i "poslednji close_count pokret" (best-effort
   * ko je zatvorio, preko LATERAL join-a — sesija u principu može imati više
   * `close_count` pokreta, npr. ispravku) vraćaju se odvojeno; filter po
   * `employeeId` pogađa oba, koristeći ISTI `closer` lateral alias kao i
   * izlazne kolone (da se filter i "poslednji" nikad ne razminu).
   */
  async cashSessionVariance(filters: CashAnalyticsFilters): Promise<CashSessionVarianceRow[]> {
    const rows = await this.runWithTimezoneErrorHandling(async () => {
      const result = await this.db.execute(sql`
        SELECT
          cs.id AS session_id,
          cs.status AS status,
          cs.employee_id AS opened_by_employee_id,
          oe.first_name AS opened_by_first_name,
          oe.last_name AS opened_by_last_name,
          closer.employee_id AS latest_close_count_employee_id,
          ce.first_name AS latest_close_count_first_name,
          ce.last_name AS latest_close_count_last_name,
          cs.opened_at AS opened_at,
          cs.closed_at AS closed_at,
          cs.opening_float_minor AS opening_float_minor,
          cs.closing_count_minor AS closing_count_minor,
          cs.expected_cash_minor AS expected_cash_minor,
          cs.variance_minor AS variance_minor,
          cs.reconciliation_stale_at AS reconciliation_stale_at
        FROM cash_sessions cs
        INNER JOIN locations loc ON loc.id = cs.location_id
        LEFT JOIN employees oe ON oe.id = cs.employee_id
        LEFT JOIN LATERAL (
          SELECT employee_id
          FROM cash_movements
          WHERE cash_movements.cash_session_id = cs.id
            AND cash_movements.type = 'close_count'
          ORDER BY cash_movements.created_at DESC, cash_movements.id DESC
          LIMIT 1
        ) closer ON true
        LEFT JOIN employees ce ON ce.id = closer.employee_id
        WHERE cs.location_id = ${filters.locationId}
          AND cs.status IN ('closed', 'reconciled')
          AND cs.closed_at IS NOT NULL
          AND cs.tenant_id = ${filters.tenantId}
          AND (cs.closed_at AT TIME ZONE loc.timezone)::date >= ${filters.from}::date
          AND (cs.closed_at AT TIME ZONE loc.timezone)::date <= ${filters.to}::date
          ${
            filters.employeeId
              ? sql`AND (cs.employee_id = ${filters.employeeId} OR closer.employee_id = ${filters.employeeId})`
              : sql``
          }
        ORDER BY cs.closed_at DESC
      `);
      return result.rows as any[];
    });

    return rows.map((row) => ({
      sessionId: row.session_id,
      status: row.status,
      openedByEmployeeId: row.opened_by_employee_id ?? null,
      openedByEmployeeName: this.formatEmployeeName(
        row.opened_by_first_name,
        row.opened_by_last_name
      ),
      latestCloseCountByEmployeeId: row.latest_close_count_employee_id ?? null,
      latestCloseCountByEmployeeName: this.formatEmployeeName(
        row.latest_close_count_first_name,
        row.latest_close_count_last_name
      ),
      openedAt: row.opened_at,
      closedAt: row.closed_at ?? null,
      openingFloatMinor: Number(row.opening_float_minor ?? 0),
      closingCountMinor: row.closing_count_minor === null ? null : Number(row.closing_count_minor),
      expectedCashMinor: row.expected_cash_minor === null ? null : Number(row.expected_cash_minor),
      varianceMinor: row.variance_minor === null ? null : Number(row.variance_minor),
      reconciliationStaleAt: row.reconciliation_stale_at ?? null,
    }));
  }

  /**
   * Dnevni trend varijanse, grupisan po istom "datumu zatvaranja" kao
   * `cashSessionVariance`. Nema `employeeId` filter (agregat na nivou dana,
   * ne pojedinačne sesije).
   */
  async cashVarianceTrend(filters: CashAnalyticsFilters): Promise<CashVarianceTrendRow[]> {
    const rows = await this.runWithTimezoneErrorHandling(async () => {
      const result = await this.db.execute(sql`
        SELECT
          (cs.closed_at AT TIME ZONE loc.timezone)::date AS date,
          count(*) AS session_count,
          coalesce(sum(cs.variance_minor), 0) AS total_variance_minor,
          coalesce(avg(cs.variance_minor), 0) AS avg_variance_minor
        FROM cash_sessions cs
        INNER JOIN locations loc ON loc.id = cs.location_id
        WHERE cs.location_id = ${filters.locationId}
          AND cs.status IN ('closed', 'reconciled')
          AND cs.closed_at IS NOT NULL
          AND cs.tenant_id = ${filters.tenantId}
          AND (cs.closed_at AT TIME ZONE loc.timezone)::date >= ${filters.from}::date
          AND (cs.closed_at AT TIME ZONE loc.timezone)::date <= ${filters.to}::date
        GROUP BY (cs.closed_at AT TIME ZONE loc.timezone)::date
        ORDER BY date ASC
      `);
      return result.rows as any[];
    });

    return rows.map((row) => ({
      date: row.date,
      sessionCount: Number(row.session_count ?? 0),
      totalVarianceMinor: Number(row.total_variance_minor ?? 0),
      avgVarianceMinor: Number(row.avg_variance_minor ?? 0),
    }));
  }

  // -----------------------------------------------------------------------
  // KDS performanse / SLA breach rate
  // -----------------------------------------------------------------------

  /**
   * Item-level ready-latency metrike po stanici: `ticketCount` (distinct
   * production_tickets) i `ticketItemCount` (production_ticket_items) su
   * NAMERNO odvojeni brojevi — jedan tiket može imati više stavki.
   * `avg`/`medianElapsedSeconds` opisuju vreme do spremnosti POJEDINAČNE
   * stavke, ne trajanje celog tiketa. Samo stavke sa `readyAt IS NOT NULL`
   * ulaze u računicu; `orders.businessDate IS NOT NULL` je odbrambeni filter
   * (kolona je nullable na nivou šeme, ali svaki normalan put upisa je
   * popunjava).
   */
  async kdsTicketPerformance(filters: KdsAnalyticsFilters): Promise<KdsTicketPerformanceRow[]> {
    const result = await this.db.execute(sql`
      SELECT
        pt.station_id AS station_id,
        ks.name AS station_name,
        count(DISTINCT pt.id) AS ticket_count,
        count(pti.id) AS ticket_item_count,
        avg(extract(epoch from (pti.ready_at - coalesce(pti.queued_at, pt.sent_at)))) AS avg_elapsed_seconds,
        percentile_cont(0.5) WITHIN GROUP (
          ORDER BY extract(epoch from (pti.ready_at - coalesce(pti.queued_at, pt.sent_at)))
        ) AS median_elapsed_seconds,
        percentile_cont(0.9) WITHIN GROUP (
          ORDER BY extract(epoch from (pti.ready_at - coalesce(pti.queued_at, pt.sent_at)))
        ) AS p90_elapsed_seconds,
        percentile_cont(0.95) WITHIN GROUP (
          ORDER BY extract(epoch from (pti.ready_at - coalesce(pti.queued_at, pt.sent_at)))
        ) AS p95_elapsed_seconds
      FROM production_ticket_items pti
      INNER JOIN production_tickets pt ON pt.id = pti.production_ticket_id
      INNER JOIN orders o ON o.id = pt.source_order_id
      INNER JOIN kitchen_stations ks ON ks.id = pt.station_id
      WHERE pt.location_id = ${filters.locationId}
        AND o.business_date IS NOT NULL
        AND o.business_date >= ${filters.from}
        AND o.business_date <= ${filters.to}
        AND pti.ready_at IS NOT NULL
        AND pt.tenant_id = ${filters.tenantId}
        ${filters.stationId ? sql`AND pt.station_id = ${filters.stationId}` : sql``}
      GROUP BY pt.station_id, ks.name
      ORDER BY ks.name ASC
    `);

    return (result.rows as any[]).map((row) => ({
      stationId: row.station_id,
      stationName: row.station_name,
      ticketCount: Number(row.ticket_count ?? 0),
      ticketItemCount: Number(row.ticket_item_count ?? 0),
      avgElapsedSeconds: row.avg_elapsed_seconds === null ? null : Number(row.avg_elapsed_seconds),
      medianElapsedSeconds:
        row.median_elapsed_seconds === null ? null : Number(row.median_elapsed_seconds),
      p90ElapsedSeconds: row.p90_elapsed_seconds === null ? null : Number(row.p90_elapsed_seconds),
      p95ElapsedSeconds: row.p95_elapsed_seconds === null ? null : Number(row.p95_elapsed_seconds),
    }));
  }

  /**
   * SLA breach rate "pod trenutnim podešavanjima stanice" — pragovi su
   * TRENUTNI `kitchenStations.settings`, ne istorijski snapshot (ponovno
   * pokretanje posle promene praga će drugačije klasifikovati iste, već
   * završene stavke; namerno prihvaćeno ograničenje, vidi PLAN.md).
   *
   * Koeficijent praga se računa u JS-u (deljena `getStationSlaThresholds()`
   * logika sa `kds.service.ts`, ista finite-i-pozitivno-inače-fallback
   * pravila), PA se veže kao parametrizovana VALUES lista u čisto-SQL upit
   * koji broji prekršaje i računa procenat preko `FILTER`/`percentile_cont`-
   * kompatibilnog grupisanja — bez učitavanja stavki u Node.
   */
  async kdsSlaBreachRate(filters: KdsAnalyticsFilters): Promise<KdsSlaBreachRow[]> {
    const stationPredicates = [
      eq(schema.kitchenStations.locationId, filters.locationId),
      eq(schema.kitchenStations.tenantId, filters.tenantId),
    ];
    if (filters.stationId) stationPredicates.push(eq(schema.kitchenStations.id, filters.stationId));

    const stations = await this.db
      .select({ id: schema.kitchenStations.id, settings: schema.kitchenStations.settings })
      .from(schema.kitchenStations)
      .where(and(...stationPredicates));

    const thresholds: Array<readonly [string, number]> = stations.map((station: any) => {
      const { criticalSeconds } = getStationSlaThresholds(station);
      return [station.id as string, criticalSeconds] as const;
    });

    // Prazna VALUES(...) lista je nevalidan SQL — kratko-spoji kada nema
    // stanica u opsegu (npr. stationId filter suzio na stanicu bez podataka).
    if (thresholds.length === 0) return [];

    const valuesClause = sql.join(
      thresholds.map(
        ([stationId, criticalSeconds]: readonly [string, number]) =>
          sql`(${stationId}::uuid, ${criticalSeconds}::double precision)`
      ),
      sql`, `
    );

    const result = await this.db.execute(sql`
      WITH station_thresholds(station_id, critical_seconds) AS (
        VALUES ${valuesClause}
      ),
      item_elapsed AS (
        SELECT
          pt.station_id AS station_id,
          extract(epoch from (pti.ready_at - coalesce(pti.queued_at, pt.sent_at))) AS elapsed_seconds
        FROM production_ticket_items pti
        INNER JOIN production_tickets pt ON pt.id = pti.production_ticket_id
        INNER JOIN orders o ON o.id = pt.source_order_id
        WHERE pt.location_id = ${filters.locationId}
          AND o.business_date IS NOT NULL
          AND o.business_date >= ${filters.from}
          AND o.business_date <= ${filters.to}
          AND pti.ready_at IS NOT NULL
          AND pt.tenant_id = ${filters.tenantId}
          ${filters.stationId ? sql`AND pt.station_id = ${filters.stationId}` : sql``}
      )
      SELECT
        ie.station_id AS station_id,
        ks.name AS station_name,
        count(*) FILTER (WHERE ie.elapsed_seconds >= st.critical_seconds) AS breach_count,
        count(*) AS total_count,
        100.0 * count(*) FILTER (WHERE ie.elapsed_seconds >= st.critical_seconds)
          / nullif(count(*), 0) AS breach_rate_percent
      FROM item_elapsed ie
      JOIN station_thresholds st ON st.station_id = ie.station_id
      INNER JOIN kitchen_stations ks ON ks.id = ie.station_id
      GROUP BY ie.station_id, ks.name
      ORDER BY ks.name ASC
    `);

    return (result.rows as any[]).map((row) => ({
      stationId: row.station_id,
      stationName: row.station_name,
      breachCount: Number(row.breach_count ?? 0),
      totalCount: Number(row.total_count ?? 0),
      breachRatePercent: row.breach_rate_percent === null ? 0 : Number(row.breach_rate_percent),
    }));
  }

  // -----------------------------------------------------------------------
  // Filter-option endpoints (dropdown vrednosti za analytics-only korisnike)
  // -----------------------------------------------------------------------

  /**
   * Svi zaposleni tenanta (aktivni I neaktivni, sa `isActive` poljem) —
   * NAMERNO ne samo aktivni: sesija unutar 92-dnevnog opsega može referencirati
   * zaposlenog koji je od tada deaktiviran, i taj zaposleni se i dalje
   * legitimno pojavljuje u `cashSessionVariance` redovima.
   */
  /**
   * `tenantId` is REQUIRED here, unlike its neighbours, because this one did
   * not merely fall back to a weaker scope — it fell back to NO SCOPE.
   *
   * The predicate list started empty and `.where(predicates.length ? ... :
   * undefined)` emitted `SELECT ... FROM employees` with no WHERE clause at
   * all, returning every employee of every tenant on the installation, by name.
   * Every other conditional predicate in this file at least retains a
   * `locationId` narrowing; this one had nothing to fall back to.
   */
  async getFilterEmployees(tenantId: string): Promise<EmployeeFilterOption[]> {
    const rows = await this.db
      .select({
        id: schema.employees.id,
        firstName: schema.employees.firstName,
        lastName: schema.employees.lastName,
        isActive: schema.employees.isActive,
      })
      .from(schema.employees)
      .where(eq(schema.employees.tenantId, tenantId))
      .orderBy(asc(schema.employees.lastName), asc(schema.employees.firstName));

    return rows.map((row: any) => ({
      id: row.id,
      name: this.formatEmployeeName(row.firstName, row.lastName) ?? row.id,
      isActive: row.isActive,
    }));
  }

  async getFilterKdsStations(locationId: string, tenantId: string): Promise<FilterOption[]> {
    const predicates: any[] = [
      eq(schema.kitchenStations.locationId, locationId),
      eq(schema.kitchenStations.tenantId, tenantId),
    ];

    const rows = await this.db
      .select({ id: schema.kitchenStations.id, name: schema.kitchenStations.name })
      .from(schema.kitchenStations)
      .where(and(...predicates))
      .orderBy(asc(schema.kitchenStations.name));

    return rows.map((row: any) => ({ id: row.id, name: row.name }));
  }

  /**
   * Prevodi Postgres grešku nevažeće vremenske zone (`AT TIME ZONE` sa
   * neregularnim `locations.timezone` stringom — kolona nije IANA-validirana
   * na write putu, namerno van obima ovog plana, vidi PLAN.md A.1) u jasnu
   * 500 grešku umesto da sirova driver greška procuri klijentu.
   */
  private async runWithTimezoneErrorHandling<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error: any) {
      if (error?.code && PG_INVALID_TIMEZONE_ERROR_CODES.has(error.code)) {
        throw new InternalServerErrorException(
          'Lokacija ima nevažeću vremensku zonu (locations.timezone) — obratite se administratoru da je ispravi.'
        );
      }
      throw error;
    }
  }

  // -----------------------------------------------------------------------
  // CSV export
  // -----------------------------------------------------------------------

  async toCsv(
    report: AnalyticsExportReport,
    filters: AnalyticsRangeFilters & { employeeId?: string; stationId?: string }
  ): Promise<{ filename: string; csv: string }> {
    const table = await this.buildExportTable(report, filters);
    return {
      filename: `${table.filenameBase}.csv`,
      csv: this.buildCsv(table.header, table.rows),
    };
  }

  /**
   * XLSX rendering of the same already-computed rows `toCsv` uses — see
   * `buildExportTable`, the single place report shape is decided. Money
   * columns (`*Minor` suffix) stay in raw integer minor units, matching
   * `toCsv` exactly: this is an export of the same numbers, not a
   * display-formatted view, so no /100 conversion happens here either.
   * Every cell is written as its native type (number stays a number) so a
   * user can sum a column directly in Excel without a text-to-columns step.
   */
  async toXlsx(
    report: AnalyticsExportReport,
    filters: AnalyticsRangeFilters & { employeeId?: string; stationId?: string }
  ): Promise<{ filename: string; buffer: Buffer }> {
    const table = await this.buildExportTable(report, filters);

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Report');
    sheet.addRow(table.header);
    sheet.getRow(1).font = { bold: true };
    for (const row of table.rows) {
      // Cells are added in their native JS type — number | string — so
      // ExcelJS types them as numeric vs text cells accordingly, unlike the
      // CSV path where everything is necessarily a string on the wire.
      sheet.addRow(row);
    }

    const arrayBuffer = await workbook.xlsx.writeBuffer();
    return {
      filename: `${table.filenameBase}.xlsx`,
      buffer: Buffer.from(arrayBuffer),
    };
  }

  /**
   * Single source of "what this report contains" for the export formats.
   * `toCsv`/`toXlsx` both call this and only differ in how they serialize
   * `header`/`rows` — moving or renaming a column happens here once.
   */
  private async buildExportTable(
    report: AnalyticsExportReport,
    filters: AnalyticsRangeFilters & { employeeId?: string; stationId?: string }
  ): Promise<ExportTable> {
    if (report === 'daily') {
      const rows = await this.dailySales(filters);
      return {
        filenameBase: `sales-daily-${filters.locationId}`,
        header: [
          'businessDate',
          'orderCount',
          'grossRevenueMinor',
          'taxMinor',
          'discountMinor',
          'tipMinor',
        ],
        rows: rows.map((r) => [
          r.businessDate,
          r.orderCount,
          r.grossRevenueMinor,
          r.taxMinor,
          r.discountMinor,
          r.tipMinor,
        ]),
      };
    }

    if (report === 'by-item') {
      const rows = await this.salesByItem(filters);
      return {
        filenameBase: `sales-by-item-${filters.locationId}`,
        header: ['productId', 'productName', 'quantitySold', 'revenueMinor'],
        rows: rows.map((r) => [r.productId ?? '', r.productName, r.quantitySold, r.revenueMinor]),
      };
    }

    if (report === 'by-employee') {
      const rows = await this.salesByEmployee(filters);
      return {
        filenameBase: `sales-by-employee-${filters.locationId}`,
        header: ['employeeId', 'employeeName', 'transactionCount', 'totalCapturedMinor'],
        rows: rows.map((r) => [
          r.employeeId ?? '',
          r.employeeName ?? '',
          r.transactionCount,
          r.totalCapturedMinor,
        ]),
      };
    }

    const cashKdsFilters = this.requireCashKdsRange(filters);

    if (report === 'cash-sessions') {
      const rows = await this.cashSessionVariance({
        ...cashKdsFilters,
        employeeId: filters.employeeId,
      });
      return {
        filenameBase: `cash-sessions-${filters.locationId}`,
        header: [
          'sessionId',
          'status',
          'openedByEmployeeId',
          'openedByEmployeeName',
          'latestCloseCountByEmployeeId',
          'latestCloseCountByEmployeeName',
          'openedAt',
          'closedAt',
          'openingFloatMinor',
          'closingCountMinor',
          'expectedCashMinor',
          'varianceMinor',
          'reconciliationStaleAt',
        ],
        rows: rows.map((r) => [
          r.sessionId,
          r.status,
          r.openedByEmployeeId ?? '',
          r.openedByEmployeeName ?? '',
          r.latestCloseCountByEmployeeId ?? '',
          r.latestCloseCountByEmployeeName ?? '',
          r.openedAt,
          r.closedAt ?? '',
          r.openingFloatMinor,
          r.closingCountMinor ?? '',
          r.expectedCashMinor ?? '',
          r.varianceMinor ?? '',
          r.reconciliationStaleAt ?? '',
        ]),
      };
    }

    if (report === 'cash-trend') {
      const rows = await this.cashVarianceTrend(cashKdsFilters);
      return {
        filenameBase: `cash-trend-${filters.locationId}`,
        header: ['date', 'sessionCount', 'totalVarianceMinor', 'avgVarianceMinor'],
        rows: rows.map((r) => [r.date, r.sessionCount, r.totalVarianceMinor, r.avgVarianceMinor]),
      };
    }

    if (report === 'kds-performance') {
      const rows = await this.kdsTicketPerformance({
        ...cashKdsFilters,
        stationId: filters.stationId,
      });
      return {
        filenameBase: `kds-performance-${filters.locationId}`,
        header: [
          'stationId',
          'stationName',
          'ticketCount',
          'ticketItemCount',
          'avgElapsedSeconds',
          'medianElapsedSeconds',
          'p90ElapsedSeconds',
          'p95ElapsedSeconds',
        ],
        rows: rows.map((r) => [
          r.stationId,
          r.stationName,
          r.ticketCount,
          r.ticketItemCount,
          r.avgElapsedSeconds ?? '',
          r.medianElapsedSeconds ?? '',
          r.p90ElapsedSeconds ?? '',
          r.p95ElapsedSeconds ?? '',
        ]),
      };
    }

    // report === 'kds-sla-breach' (poslednji preostali slučaj iz AnalyticsExportReport unije)
    const rows = await this.kdsSlaBreachRate({ ...cashKdsFilters, stationId: filters.stationId });
    return {
      filenameBase: `kds-sla-breach-${filters.locationId}`,
      header: ['stationId', 'stationName', 'breachCount', 'totalCount', 'breachRatePercent'],
      rows: rows.map((r) => [
        r.stationId,
        r.stationName,
        r.breachCount,
        r.totalCount,
        r.breachRatePercent,
      ]),
    };
  }

  /**
   * `AnalyticsRangeFilters.from`/`.to` su opcioni (sales izveštaji), ali
   * cash/KDS metode zahtevaju `string` — DTO validacija (A.4) već garantuje
   * da su prisutni za ove report ključeve pre nego što stignu ovde; ovo je
   * samo TypeScript-level suženje tipa, ne dodatna runtime provera.
   */
  private requireCashKdsRange(filters: AnalyticsRangeFilters): {
    locationId: string;
    tenantId: string;
    from: string;
    to: string;
  } {
    if (!filters.from || !filters.to) {
      throw new BadRequestException('from i to su obavezni za ovaj izveštaj');
    }
    return {
      locationId: filters.locationId,
      tenantId: filters.tenantId,
      from: filters.from,
      to: filters.to,
    };
  }

  // -----------------------------------------------------------------------
  // Pomoćne metode
  // -----------------------------------------------------------------------

  /**
   * Zajednički predikati po `orders` tabeli: lokacija, opcioni tenant,
   * opseg poslovnog datuma, i (opciono) isključivanje otkazanih/poništenih
   * narudžbi iz stvarne prodaje.
   */
  /**
   * Margin per catalog product over the range, from standard cost.
   *
   * Built on `salesByItem` rather than on its own aggregate, so "what was sold"
   * has exactly one definition — including the voided-item and voided-order
   * exclusions, which are easy to reproduce almost-correctly.
   *
   * Every row is either fully costed or explicitly unknown. There is no third
   * state and no zero-as-unknown: see standard-cost.ts for why a missing cost
   * must not become a 100% margin.
   */
  async marginByItem(filters: MarginByItemFilters): Promise<MarginByItemResponse> {
    const sold = await this.salesByItem(filters);

    if (sold.length === 0) {
      return {
        rows: [],
        coverage: {
          itemsWithKnownCost: 0,
          itemsWithUnknownCost: 0,
          revenueWithKnownCostMinor: 0,
          totalRevenueMinor: 0,
        },
      };
    }

    // orderItems.productId is nullable — a free-text line has no catalog
    // product, so it can have no recipe. Those ids are dropped here rather than
    // sent into an IN () list.
    const productIds = sold.map((row) => row.productId).filter((id): id is string => id !== null);

    const recipeRows = productIds.length
      ? await this.db
          .select({
            productId: schema.productIngredients.productId,
            inventoryProductId: schema.productIngredients.inventoryProductId,
            inventoryProductName: schema.inventoryProducts.name,
            quantityPerUnit: schema.productIngredients.quantityPerUnit,
            standardCostMinor: schema.inventoryProducts.defaultCostMinor,
          })
          .from(schema.productIngredients)
          .innerJoin(
            schema.inventoryProducts,
            eq(schema.productIngredients.inventoryProductId, schema.inventoryProducts.id)
          )
          .where(
            and(
              // Both sides are scoped. The join reaches a second tenant-owned
              // table, and scoping only the one being selected FROM would let a
              // foreign inventory product supply the cost.
              eq(schema.productIngredients.tenantId, filters.tenantId),
              eq(schema.inventoryProducts.tenantId, filters.tenantId),
              // A narrowing, not a guard: the lookup below is by productId, so
              // recipes for this tenant's other products would be fetched and
              // then ignored. Deleting it changes no result, only the row count
              // — do not write a correctness test against it.
              inArray(schema.productIngredients.productId, productIds)
            )
          )
      : [];

    const recipesByProduct = new Map<string, RecipeLine[]>();
    for (const row of recipeRows as any[]) {
      const lines = recipesByProduct.get(row.productId) ?? [];
      lines.push({
        inventoryProductId: row.inventoryProductId,
        inventoryProductName: row.inventoryProductName,
        // numeric(20,6) round-trips as a string through the driver.
        quantityPerUnit: Number(row.quantityPerUnit),
        standardCostMinor: Number(row.standardCostMinor),
      });
      recipesByProduct.set(row.productId, lines);
    }

    let itemsWithKnownCost = 0;
    let itemsWithUnknownCost = 0;
    let revenueWithKnownCostMinor = 0;
    let totalRevenueMinor = 0;

    const rows: MarginByItemRow[] = sold.map((item) => {
      totalRevenueMinor += item.revenueMinor;

      const cost = unitCostFromRecipe(
        item.productId ? (recipesByProduct.get(item.productId) ?? []) : []
      );

      if (cost.status === 'unknown') {
        itemsWithUnknownCost += 1;
        return {
          ...item,
          cogsMinor: null,
          marginMinor: null,
          costUnknownReason: cost.reason,
          missingIngredients: cost.missingIngredients,
        };
      }

      const cogsMinor = lineCogsMinor(cost.unitCostMinorExact, item.quantitySold);
      itemsWithKnownCost += 1;
      revenueWithKnownCostMinor += item.revenueMinor;

      return {
        ...item,
        cogsMinor,
        marginMinor: item.revenueMinor - cogsMinor,
      };
    });

    return {
      rows,
      coverage: {
        itemsWithKnownCost,
        itemsWithUnknownCost,
        revenueWithKnownCostMinor,
        totalRevenueMinor,
      },
    };
  }

  /**
   * Purchase price variance: standard cost (`inventoryProducts.defaultCostMinor`)
   * vs what was actually paid on `purchase_in` receipts, quantity-weighted
   * per inventory product over the range.
   *
   * Only `purchase_in` movements count — `return_in`/`adjustment_in`/etc.
   * are not purchases and would pull the "actual cost paid" figure toward a
   * price nobody was ever charged. Date bucketing follows the
   * `cashSessionVariance` pattern: a receipt's calendar day is computed in
   * the location's own timezone, not the server's.
   */
  async purchasePriceVariance(
    filters: PurchasePriceVarianceFilters
  ): Promise<PurchasePriceVarianceResponse> {
    const rows = await this.runWithTimezoneErrorHandling(async () => {
      const result = await this.db.execute(sql`
        SELECT
          ip.id AS inventory_product_id,
          ip.name AS inventory_product_name,
          ip.default_cost_minor AS standard_cost_minor,
          COUNT(*) AS receipts_count,
          SUM(im.quantity) AS quantity_received,
          SUM(im.quantity * im.unit_cost_minor) / NULLIF(SUM(im.quantity), 0) AS actual_cost_minor
        FROM inventory_movements im
        INNER JOIN inventory_products ip ON ip.id = im.inventory_product_id
        INNER JOIN warehouses w ON w.id = im.warehouse_id
        INNER JOIN locations loc ON loc.id = w.location_id
        WHERE im.tenant_id = ${filters.tenantId}
          AND im.type = 'purchase_in'
          AND w.location_id = ${filters.locationId}
          AND (im.occurred_at AT TIME ZONE loc.timezone)::date >= ${filters.from}::date
          AND (im.occurred_at AT TIME ZONE loc.timezone)::date <= ${filters.to}::date
        GROUP BY ip.id, ip.name, ip.default_cost_minor
        ORDER BY ip.name
      `);
      return result.rows as any[];
    });

    const mapped: PurchasePriceVarianceRow[] = rows.map((row) => {
      const standardCostMinor = Number(row.standard_cost_minor);
      const actualCostMinor = Math.round(Number(row.actual_cost_minor));
      const quantityReceived = Number(row.quantity_received);
      const varianceMinor = actualCostMinor - standardCostMinor;
      return {
        inventoryProductId: row.inventory_product_id,
        inventoryProductName: row.inventory_product_name,
        receiptsCount: Number(row.receipts_count),
        quantityReceived,
        standardCostMinor,
        actualCostMinor,
        varianceMinor,
        totalVarianceMinor: Math.round(varianceMinor * quantityReceived),
      };
    });

    return { rows: mapped };
  }

  private orderPredicates(filters: AnalyticsRangeFilters, excludeVoidedOrders: boolean) {
    const predicates: any[] = [
      eq(schema.orders.locationId, filters.locationId),
      eq(schema.orders.tenantId, filters.tenantId),
    ];
    if (filters.from) predicates.push(gte(schema.orders.businessDate, filters.from));
    if (filters.to) predicates.push(lte(schema.orders.businessDate, filters.to));
    // Training bills are outside turnover and VAT in every report built on these predicates.
    predicates.push(sql`${schema.orders.receiptKind} <> 'training'`);
    if (excludeVoidedOrders) {
      for (const status of EXCLUDED_ORDER_STATUSES) {
        predicates.push(sql`${schema.orders.status} <> ${status}`);
      }
    }
    return predicates;
  }

  private formatEmployeeName(firstName?: string | null, lastName?: string | null): string | null {
    const name = [firstName, lastName].filter(Boolean).join(' ').trim();
    return name.length ? name : null;
  }

  private buildCsv(header: string[], rows: Array<Array<string | number>>): string {
    const escape = (value: string | number): string => {
      // Formula-injection neutralization applies ONLY to values that were
      // actual strings in the source data (names, notes) — a legitimate
      // signed number like varianceMinor=-100 must stay numeric, not get
      // tab-prefixed just because its string form starts with "-".
      if (typeof value === 'number') {
        return String(value);
      }
      let str = value;
      // CSV/formula-injection guard: a cell starting with =, +, -, or @ can be
      // interpreted as a formula by Excel/Sheets when opened. Product/employee
      // names originate from tenant-entered catalog/staff data, so neutralize
      // a leading formula trigger with a tab prefix (invisible, breaks the
      // formula parse without changing the visible value on open).
      if (/^[=+\-@]/.test(str)) {
        str = '\t' + str;
      }
      if (/[",\n\r]/.test(str)) {
        return `"${str.replace(/"/g, '""')}"`;
      }
      return str;
    };
    const lines = [header.join(',')];
    for (const row of rows) {
      lines.push(row.map(escape).join(','));
    }
    return lines.join('\r\n') + '\r\n';
  }
}
