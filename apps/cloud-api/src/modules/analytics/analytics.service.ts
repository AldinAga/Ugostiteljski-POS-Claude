import { Injectable, Inject } from '@nestjs/common';
import * as schema from '../../database/schema';
import { and, asc, eq, gte, lte, sql } from 'drizzle-orm';

export interface AnalyticsRangeFilters {
  locationId: string;
  tenantId?: string;
  from?: string;
  to?: string;
}

export interface DailySalesRow {
  businessDate: string;
  orderCount: number;
  grossRevenueMinor: number;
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
 * Margina (cena koštanja) je namerno IZOSTAVLJENA iz `salesByItem`: iako
 * postoji `product_ingredients` (recipe/BOM), trošak sirovine
 * (`inventory_levels.averageCostMinor`) je vezan za (warehouse, inventoryProduct)
 * par, ne za sam prodati katalog proizvod. Jedna lokacija može imati više
 * magacina, mnogi proizvodi nemaju definisan recept, a `inventory_products.productId`
 * je opciona veza. Bez pouzdanog, jednoznačnog mapiranja
 * proizvod → trošak po lokaciji, računanje margine bi predstavljalo izmišljene
 * brojeve, pa je ovde svesno izostavljeno (vidi `SalesByItemRow`, bez `marginMinor`).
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
        taxMinor: sql<number>`coalesce(sum(${schema.orders.taxMinor}), 0)`,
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
      })
      .from(schema.payments)
      .innerJoin(schema.orders, eq(schema.payments.orderId, schema.orders.id))
      .where(and(...paymentPredicates))
      .groupBy(schema.orders.businessDate);

    const revenueByDate = new Map<string, number>();
    for (const row of paymentAgg) {
      revenueByDate.set(row.businessDate, Number(row.grossRevenueMinor ?? 0));
    }

    return orderAgg.map((row: any) => ({
      businessDate: row.businessDate,
      orderCount: Number(row.orderCount ?? 0),
      grossRevenueMinor: revenueByDate.get(row.businessDate) ?? 0,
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
  // CSV export
  // -----------------------------------------------------------------------

  async toCsv(
    report: 'daily' | 'by-item' | 'by-employee',
    filters: AnalyticsRangeFilters
  ): Promise<{ filename: string; csv: string }> {
    if (report === 'daily') {
      const rows = await this.dailySales(filters);
      return {
        filename: `sales-daily-${filters.locationId}.csv`,
        csv: this.buildCsv(
          [
            'businessDate',
            'orderCount',
            'grossRevenueMinor',
            'taxMinor',
            'discountMinor',
            'tipMinor',
          ],
          rows.map((r) => [
            r.businessDate,
            r.orderCount,
            r.grossRevenueMinor,
            r.taxMinor,
            r.discountMinor,
            r.tipMinor,
          ])
        ),
      };
    }

    if (report === 'by-item') {
      const rows = await this.salesByItem(filters);
      return {
        filename: `sales-by-item-${filters.locationId}.csv`,
        csv: this.buildCsv(
          ['productId', 'productName', 'quantitySold', 'revenueMinor'],
          rows.map((r) => [r.productId ?? '', r.productName, r.quantitySold, r.revenueMinor])
        ),
      };
    }

    const rows = await this.salesByEmployee(filters);
    return {
      filename: `sales-by-employee-${filters.locationId}.csv`,
      csv: this.buildCsv(
        ['employeeId', 'employeeName', 'transactionCount', 'totalCapturedMinor'],
        rows.map((r) => [
          r.employeeId ?? '',
          r.employeeName ?? '',
          r.transactionCount,
          r.totalCapturedMinor,
        ])
      ),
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
  private orderPredicates(filters: AnalyticsRangeFilters, excludeVoidedOrders: boolean) {
    const predicates: any[] = [eq(schema.orders.locationId, filters.locationId)];
    if (filters.tenantId) predicates.push(eq(schema.orders.tenantId, filters.tenantId));
    if (filters.from) predicates.push(gte(schema.orders.businessDate, filters.from));
    if (filters.to) predicates.push(lte(schema.orders.businessDate, filters.to));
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
      let str = String(value);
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
