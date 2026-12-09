import { Inject, Injectable, NotFoundException } from '@nestjs/common';
import * as schema from '../../database/schema';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { LocationService } from '../tenant/location.service';
import { AnalyticsService } from '../analytics/analytics.service';
import { RestaurantListQuery, RevenueSeriesQuery } from './owner.types';
import { formatMinorExact } from '../../common/money';

export interface RestaurantListItemView {
  id: string;
  name: string;
  address: string;
  status: 'active' | 'inactive' | 'suspended';
  tablesCount: number;
  todayRevenue: number;
}

export interface RestaurantDetailView extends RestaurantListItemView {
  phone: string;
  createdAt: string;
}

export interface PaginatedRestaurants {
  items: RestaurantListItemView[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface DashboardStatsView {
  totalRevenue: number;
  // Današnja naplata gotovinom / karticom, u istim (major) jedinicama kao
  // `totalRevenue`. Ostali načini (vaučer, prenos...) su u `totalRevenue`, ali
  // ni u jednom od ova dva polja — zbir ova dva ne mora biti ceo promet.
  cashRevenue: number;
  cardRevenue: number;
  ordersToday: number;
  activeTables: { active: number; total: number };
  averageRating: number;
  revenueChange: string;
  ordersChange: string;
  ratingChange: string;
}

export interface ActivityItemView {
  id: string;
  type: 'order' | 'payment' | 'alert' | 'review';
  title: string;
  description: string;
  timestamp: string;
  restaurantId?: string;
}

export interface LocationMetricsView {
  locationId: string;
  locationName: string;
  revenue: number;
  orderCount: number;
  averageTicket: number;
  // Promet danas naspram juče, isti poslovni-dan poredak kao `revenueChange`
  // na tenant nivou (vidi `percentChange`). Format je isti string sa
  // predznakom ('+12%'/'-3%'/'0%') radi doslednosti sa ostatkom response-a.
  revenueChangePct: string;
}

export interface OwnerDashboardView {
  stats: DashboardStatsView;
  restaurants: RestaurantListItemView[];
  recentActivity: ActivityItemView[];
  // Per-lokacija razbijanje istih danas/juče agregata koji već ulaze u
  // `stats` (samo tenant-wide zbir). Dodato radi admin-web "uporedi
  // lokacije" ekrana — ne uvodi novu izvorišnu logiku, samo eksponira
  // `computeDashboardStats`-ov međurezultat po lokaciji umesto da ga
  // odbaci nakon sabiranja.
  byLocation: LocationMetricsView[];
}

interface LocationDateAgg {
  revenueMinor: number;
  orderCount: number;
}

interface TableAgg {
  total: number;
  active: number;
}

/**
 * `OwnerModule` je tanak adapter za owner-mobile aplikaciju (vlasnik gleda
 * agregirane podatke preko SVIH lokacija svog tenant-a). Ne uvodi nikakvu
 * novu poslovnu logiku niti nova izvorišta podataka:
 *
 *  - "restaurant" (owner-mobile) == `locations` red (cloud-api) — koristi
 *    `LocationService`, ne duplira upite nad `locations`.
 *  - Promet/broj narudžbina dolaze isključivo iz `AnalyticsService.dailySales`
 *    (ista agregacija, isto isključivanje voided/cancelled narudžbi i
 *    'captured' filter na plaćanjima kao i `/analytics/sales/daily`), samo
 *    pozvana po lokaciji i sabrana preko lokacija tenant-a kad je potrebno.
 *  - `averageRating`/`ratingChange` su UVEK 0 / '0%' — u šemi ne postoji
 *    nijedna tabela za recenzije/ocene (potvrđeno pretragom
 *    `database/schema/index.ts`), pa bi bilo koja druga vrednost bila
 *    izmišljena. Isto važi za `ActivityItem` tipa `'review'` — nikad se ne
 *    generiše, iz istog razloga. `'alert'` tip takođe nikad ne generiše
 *    stavke — sistem nema modul za alerting/monitoring nad narudžbinama.
 */
@Injectable()
export class OwnerService {
  constructor(
    @Inject('DRIZZLE_DB') private readonly db: any,
    private readonly locationService: LocationService,
    private readonly analyticsService: AnalyticsService
  ) {}

  async listRestaurants(
    tenantId: string,
    query: RestaurantListQuery
  ): Promise<PaginatedRestaurants> {
    const allLocations = await this.locationService.findByTenant(tenantId);

    let filtered = allLocations;
    if (query.status) {
      filtered = filtered.filter((l: any) => this.mapStatus(l.isActive) === query.status);
    }
    if (query.search) {
      const q = query.search.toLowerCase();
      filtered = filtered.filter(
        (l: any) =>
          String(l.name ?? '')
            .toLowerCase()
            .includes(q) || this.formatAddress(l.address).toLowerCase().includes(q)
      );
    }

    const page = Math.max(query.page ?? 1, 1);
    const pageSize = Math.min(Math.max(query.pageSize ?? 20, 1), 100);
    const total = filtered.length;
    const start = (page - 1) * pageSize;
    const pageLocations = filtered.slice(start, start + pageSize);

    const items = await this.toRestaurantListItems(tenantId, pageLocations);

    return {
      items,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    };
  }

  async getRestaurant(tenantId: string, id: string): Promise<RestaurantDetailView> {
    // LocationService.findById is now scoped in SQL, so a cross-tenant id
    // simply matches no row — same 404, same non-existence-leak guarantee as
    // the JS compare this replaced, without a redundant second check.
    const location = await this.locationService.findById(id, tenantId);
    if (!location) {
      throw new NotFoundException(`Restaurant ${id} not found`);
    }

    const [items, phone] = await Promise.all([
      this.toRestaurantListItems(tenantId, [location]),
      this.resolvePhone(tenantId, location.legalEntityId),
    ]);

    return {
      ...items[0],
      phone,
      createdAt: this.toIso(location.createdAt),
    };
  }

  async getDashboardStatsForRestaurant(
    tenantId: string,
    locationId: string
  ): Promise<DashboardStatsView> {
    const location = await this.locationService.findById(locationId, tenantId);
    if (!location) {
      throw new NotFoundException(`Restaurant ${locationId} not found`);
    }
    const { stats } = await this.computeDashboardStats(tenantId, [
      { id: locationId, name: location.name },
    ]);
    return stats;
  }

  async getTodayRevenue(
    tenantId: string,
    locationId: string
  ): Promise<{ revenue: number; ordersCount: number }> {
    const location = await this.locationService.findById(locationId, tenantId);
    if (!location) {
      throw new NotFoundException(`Restaurant ${locationId} not found`);
    }
    const today = this.todayBusinessDate();
    const rows = await this.analyticsService.dailySales({
      locationId,
      tenantId,
      from: today,
      to: today,
    });
    const revenueMinor = rows.reduce((s, r) => s + r.grossRevenueMinor, 0);
    const ordersCount = rows.reduce((s, r) => s + r.orderCount, 0);
    return { revenue: this.minorToMajor(revenueMinor), ordersCount };
  }

  async getOwnerDashboard(tenantId: string): Promise<OwnerDashboardView> {
    const locations = await this.locationService.findByTenant(tenantId);
    const locationIds = locations.map((l: any) => l.id);

    const [{ stats, byLocation }, restaurants, recentActivity] = await Promise.all([
      this.computeDashboardStats(
        tenantId,
        locations.map((l: any) => ({ id: l.id, name: l.name }))
      ),
      this.toRestaurantListItems(tenantId, locations),
      this.buildRecentActivity(locations),
    ]);

    return { stats, restaurants, recentActivity, byLocation };
  }

  async getRevenueSeries(
    tenantId: string,
    query: RevenueSeriesQuery
  ): Promise<Array<{ date: string; revenue: number; orders: number }>> {
    let locationIds: string[];
    if (query.restaurantId) {
      const location = await this.locationService.findById(query.restaurantId, tenantId);
      if (!location) {
        throw new NotFoundException(`Restaurant ${query.restaurantId} not found`);
      }
      locationIds = [query.restaurantId];
    } else {
      const locations = await this.locationService.findByTenant(tenantId);
      locationIds = locations.map((l: any) => l.id);
    }
    if (locationIds.length === 0) return [];

    const perLocationRows = await Promise.all(
      locationIds.map((locationId) =>
        this.analyticsService.dailySales({ locationId, tenantId, from: query.from, to: query.to })
      )
    );

    const byDate = new Map<string, LocationDateAgg>();
    for (const rows of perLocationRows) {
      for (const row of rows) {
        const entry = byDate.get(row.businessDate) ?? { revenueMinor: 0, orderCount: 0 };
        entry.revenueMinor += row.grossRevenueMinor;
        entry.orderCount += row.orderCount;
        byDate.set(row.businessDate, entry);
      }
    }

    return Array.from(byDate.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, v]) => ({
        date,
        revenue: this.minorToMajor(v.revenueMinor),
        orders: v.orderCount,
      }));
  }

  // ---------------------------------------------------------------------
  // Interno: agregacije koje deli /owner/dashboard i
  // /restaurants/:id/dashboard-stats
  // ---------------------------------------------------------------------

  private async computeDashboardStats(
    tenantId: string,
    locations: Array<{ id: string; name: string }>
  ): Promise<{ stats: DashboardStatsView; byLocation: LocationMetricsView[] }> {
    const locationIds = locations.map((l) => l.id);
    const today = this.todayBusinessDate();
    const yesterday = this.addDays(today, -1);

    const [todayAgg, yesterdayAgg, tableAgg, methodAgg] = await Promise.all([
      this.revenueByLocationForDate(tenantId, locationIds, today),
      this.revenueByLocationForDate(tenantId, locationIds, yesterday),
      this.tableStatsByLocation(locationIds),
      this.cashCardMinorForDate(tenantId, locationIds, today),
    ]);

    let revenueMinorToday = 0;
    let ordersToday = 0;
    let revenueMinorYesterday = 0;
    let ordersYesterday = 0;
    for (const id of locationIds) {
      revenueMinorToday += todayAgg.get(id)?.revenueMinor ?? 0;
      ordersToday += todayAgg.get(id)?.orderCount ?? 0;
      revenueMinorYesterday += yesterdayAgg.get(id)?.revenueMinor ?? 0;
      ordersYesterday += yesterdayAgg.get(id)?.orderCount ?? 0;
    }

    let activeTables = 0;
    let totalTables = 0;
    for (const id of locationIds) {
      const t = tableAgg.get(id);
      activeTables += t?.active ?? 0;
      totalTables += t?.total ?? 0;
    }

    const byLocation: LocationMetricsView[] = locations.map(({ id, name }) => {
      const t = todayAgg.get(id) ?? { revenueMinor: 0, orderCount: 0 };
      const y = yesterdayAgg.get(id) ?? { revenueMinor: 0, orderCount: 0 };
      const avgTicketMinor = t.orderCount > 0 ? t.revenueMinor / t.orderCount : 0;
      return {
        locationId: id,
        locationName: name,
        revenue: this.minorToMajor(t.revenueMinor),
        orderCount: t.orderCount,
        averageTicket: this.minorToMajor(avgTicketMinor),
        revenueChangePct: this.percentChange(y.revenueMinor, t.revenueMinor),
      };
    });

    return {
      stats: {
        totalRevenue: this.minorToMajor(revenueMinorToday),
        cashRevenue: this.minorToMajor(methodAgg.cashMinor),
        cardRevenue: this.minorToMajor(methodAgg.cardMinor),
        ordersToday,
        activeTables: { active: activeTables, total: totalTables },
        // Nema reviews/ratings tabele u šemi — vidi napomenu na klasi. Vraćamo 0
        // umesto izmišljene "verovatne" ocene.
        averageRating: 0,
        // Poređenje: danas naspram juče (po `orders.businessDate`). Odabrano
        // umesto npr. "ova nedelja vs prošla" jer je najjednostavnije objašnjivo
        // i dosledno sa "today's revenue" konceptom koji owner-mobile UI već
        // prikazuje odvojeno.
        revenueChange: this.percentChange(revenueMinorYesterday, revenueMinorToday),
        ordersChange: this.percentChange(ordersYesterday, ordersToday),
        // Isti razlog kao averageRating — nema podataka za promenu ocene.
        ratingChange: '0%',
      },
      byLocation,
    };
  }

  private async revenueByLocationForDate(
    tenantId: string,
    locationIds: string[],
    date: string
  ): Promise<Map<string, LocationDateAgg>> {
    const result = new Map<string, LocationDateAgg>();
    if (locationIds.length === 0) return result;
    await Promise.all(
      locationIds.map(async (locationId) => {
        const rows = await this.analyticsService.dailySales({
          locationId,
          tenantId,
          from: date,
          to: date,
        });
        const revenueMinor = rows.reduce((s, r) => s + r.grossRevenueMinor, 0);
        const orderCount = rows.reduce((s, r) => s + r.orderCount, 0);
        result.set(locationId, { revenueMinor, orderCount });
      })
    );
    return result;
  }

  /**
   * Gotovina i kartica za dati poslovni dan, sabrano preko lokacija. Ide kroz
   * `AnalyticsService.paymentsByMethod` — isti 'captured' filter kao promet, pa
   * stornirana deonica podeljenog računa ne ulazi ni ovde.
   */
  private async cashCardMinorForDate(
    tenantId: string,
    locationIds: string[],
    date: string
  ): Promise<{ cashMinor: number; cardMinor: number }> {
    const perLocation = await Promise.all(
      locationIds.map((locationId) =>
        this.analyticsService.paymentsByMethod({ locationId, tenantId, from: date, to: date })
      )
    );
    let cashMinor = 0;
    let cardMinor = 0;
    for (const rows of perLocation) {
      for (const row of rows) {
        if (row.methodType === 'cash') cashMinor += row.amountMinor;
        else if (row.methodType === 'card') cardMinor += row.amountMinor;
      }
    }
    return { cashMinor, cardMinor };
  }

  private async tableStatsByLocation(locationIds: string[]): Promise<Map<string, TableAgg>> {
    const result = new Map<string, TableAgg>();
    for (const id of locationIds) result.set(id, { total: 0, active: 0 });
    if (locationIds.length === 0) return result;

    const rows = await this.db
      .select({
        locationId: schema.areas.locationId,
        status: schema.tables.status,
        cnt: sql<number>`count(*)`,
      })
      .from(schema.tables)
      .innerJoin(schema.areas, eq(schema.tables.areaId, schema.areas.id))
      .where(and(inArray(schema.areas.locationId, locationIds), eq(schema.tables.isActive, true)))
      .groupBy(schema.areas.locationId, schema.tables.status);

    for (const row of rows) {
      const entry = result.get(row.locationId) ?? { total: 0, active: 0 };
      const cnt = Number(row.cnt ?? 0);
      entry.total += cnt;
      // "active" = sto trenutno zauzet gostima (status 'occupied'). Ne
      // uključujemo 'reserved' jer to nije "aktivan" sto u smislu koji
      // owner-mobile Dashboard prikazuje (trenutno zauzetost, ne buduće
      // rezervacije).
      if (row.status === 'occupied') entry.active += cnt;
      result.set(row.locationId, entry);
    }
    return result;
  }

  private async toRestaurantListItems(
    tenantId: string,
    locations: any[]
  ): Promise<RestaurantListItemView[]> {
    if (locations.length === 0) return [];
    const locationIds = locations.map((l: any) => l.id);
    const today = this.todayBusinessDate();

    const [tableAgg, revenueAgg] = await Promise.all([
      this.tableStatsByLocation(locationIds),
      this.revenueByLocationForDate(tenantId, locationIds, today),
    ]);

    return locations.map((l: any) => ({
      id: l.id,
      name: l.name,
      address: this.formatAddress(l.address),
      status: this.mapStatus(l.isActive),
      tablesCount: tableAgg.get(l.id)?.total ?? 0,
      todayRevenue: this.minorToMajor(revenueAgg.get(l.id)?.revenueMinor ?? 0),
    }));
  }

  private async buildRecentActivity(locations: any[], limit = 10): Promise<ActivityItemView[]> {
    const locationIds = locations.map((l: any) => l.id);
    if (locationIds.length === 0) return [];
    const nameById = new Map<string, string>(locations.map((l: any) => [l.id, l.name]));

    const [paymentRows, orderRows] = await Promise.all([
      this.db
        .select({
          id: schema.payments.id,
          amountMinor: schema.payments.amountMinor,
          capturedAt: schema.payments.capturedAt,
          locationId: schema.payments.locationId,
        })
        .from(schema.payments)
        .where(
          and(
            inArray(schema.payments.locationId, locationIds),
            eq(schema.payments.status, 'captured' as any)
          )
        )
        .orderBy(desc(schema.payments.capturedAt))
        .limit(limit),
      this.db
        .select({
          id: schema.orders.id,
          orderNumber: schema.orders.orderNumber,
          totalMinor: schema.orders.totalMinor,
          openedAt: schema.orders.openedAt,
          locationId: schema.orders.locationId,
        })
        .from(schema.orders)
        .where(inArray(schema.orders.locationId, locationIds))
        .orderBy(desc(schema.orders.openedAt))
        .limit(limit),
    ]);

    const items: ActivityItemView[] = [];
    for (const row of paymentRows) {
      if (!row.capturedAt) continue;
      const locationName = nameById.get(row.locationId) ?? 'Nepoznata lokacija';
      items.push({
        id: `payment-${row.id}`,
        type: 'payment',
        title: 'Uplata primljena',
        description: `${locationName} - ${formatMinorExact(row.amountMinor)}`,
        timestamp: this.toIso(row.capturedAt),
        restaurantId: row.locationId,
      });
    }
    for (const row of orderRows) {
      const locationName = nameById.get(row.locationId) ?? 'Nepoznata lokacija';
      items.push({
        id: `order-${row.id}`,
        type: 'order',
        title: `Nova porudžbina #${row.orderNumber}`,
        description: `${locationName} - ${formatMinorExact(row.totalMinor)}`,
        timestamp: this.toIso(row.openedAt),
        restaurantId: row.locationId,
      });
    }

    // 'alert' i 'review' tipovi (vidi ActivityItem u owner-mobile) se nikad ne
    // popunjavaju: nema alerting/monitoring modula niti reviews/ratings tabele
    // u šemi, pa bi bilo koja stavka tog tipa bila izmišljena.
    return items
      .sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime())
      .slice(0, limit);
  }

  // `tenantId` is required: a legalEntityId stored on a location is not
  // authorization, so a row that points at another tenant's entity must not
  // leak that tenant's phone number.
  private async resolvePhone(tenantId: string, legalEntityId: string): Promise<string> {
    if (!legalEntityId) return '';
    const [entity] = await this.db
      .select({ contactPhone: schema.legalEntities.contactPhone })
      .from(schema.legalEntities)
      .where(
        and(eq(schema.legalEntities.id, legalEntityId), eq(schema.legalEntities.tenantId, tenantId))
      )
      .limit(1);
    // `locations` nema svoje polje za telefon; najbliži realan podatak je
    // kontakt telefon pravnog lica (legal entity) koje poseduje lokaciju.
    // Prazan string (ne izmišljen broj) kad nije postavljen.
    return entity?.contactPhone ?? '';
  }

  private mapStatus(isActive: boolean): 'active' | 'inactive' | 'suspended' {
    // `locations` nema poseban status enum, samo `isActive: boolean`.
    // 'suspended' iz owner-mobile Restaurant/RestaurantListItem tipova nema
    // realnu podlogu na nivou lokacije (postoji samo na nivou tenant-a preko
    // `tenants.status`/subskripcije), pa se ovde nikad ne vraća.
    return isActive ? 'active' : 'inactive';
  }

  private formatAddress(address: unknown): string {
    if (!address || typeof address !== 'object') return '';
    const a = address as Record<string, unknown>;
    const parts = [a.street, a.city].filter(
      (p): p is string => typeof p === 'string' && p.length > 0
    );
    return parts.join(', ');
  }

  private minorToMajor(minor: number): number {
    // Novac se u šemi čuva u "minor" jedinicama (para; 100 minor = 1 RSD —
    // vidi `rsd()` helper u database/seed.ts). owner-mobile očekuje obične
    // brojeve u dinarima (vidi mock podatke u dashboardApi.ts), pa delimo sa 100.
    return Math.round(minor) / 100;
  }

  private percentChange(previous: number, current: number): string {
    if (previous === 0) {
      return current === 0 ? '0%' : '+100%';
    }
    const pct = Math.round(((current - previous) / previous) * 100);
    return `${pct >= 0 ? '+' : ''}${pct}%`;
  }

  private todayBusinessDate(): string {
    // `orders.businessDate` je poslovni datum u vremenskoj zoni LOKACIJE. Na
    // owner nivou agregiramo preko više lokacija (potencijalno različitih
    // vremenskih zona), pa kao razumnu aproksimaciju koristimo UTC "danas" —
    // isti kompromis koji ostali date-range endpoint-i (npr. /analytics/sales/daily
    // pozvan sa from=to=danas) prave kad ne postoji jedinstvena TZ referenca.
    return new Date().toISOString().slice(0, 10);
  }

  private addDays(dateStr: string, delta: number): string {
    const d = new Date(`${dateStr}T00:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() + delta);
    return d.toISOString().slice(0, 10);
  }

  private toIso(value: Date | string): string {
    return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
  }
}
