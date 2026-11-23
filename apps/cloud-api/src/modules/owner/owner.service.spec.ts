jest.mock('drizzle-orm', () => {
  const actual = jest.requireActual('drizzle-orm');
  return {
    ...actual,
    eq: jest.fn(actual.eq),
    and: jest.fn(actual.and),
    inArray: jest.fn(actual.inArray),
    desc: jest.fn(actual.desc),
    sql: jest.fn(actual.sql) as any,
  };
});

import { NotFoundException } from '@nestjs/common';
import { OwnerService } from './owner.service';
import * as schema from '../../database/schema';

type Row = Record<string, any>;

/**
 * Generički mock za `db.select({...}).from(table)[.innerJoin()].where()
 * [.groupBy()][.orderBy()][.limit()]` lanac — isti obrazac kao
 * analytics.service.spec.ts. Koji redovi se vraćaju zavisi isključivo od
 * tabele prosleđene u `.from()`.
 */
function makeDb(fixtures: (table: any) => Row[]) {
  const db: any = {
    select: jest.fn(() => ({
      from: jest.fn((table: any) => {
        const rows = fixtures(table);
        const p = Promise.resolve(rows);
        const chain: any = {
          then: p.then.bind(p),
          catch: p.catch.bind(p),
          finally: p.finally.bind(p),
          innerJoin: jest.fn(() => chain),
          leftJoin: jest.fn(() => chain),
          where: jest.fn(() => chain),
          groupBy: jest.fn(() => chain),
          orderBy: jest.fn(() => chain),
          limit: jest.fn(() => chain),
        };
        return chain;
      }),
    })),
  };
  return db;
}

function makeLocation(overrides: Partial<Row> = {}): Row {
  return {
    id: 'loc-1',
    tenantId: 'tenant-1',
    legalEntityId: 'le-1',
    name: 'Restoran "Kod Milana"',
    code: 'LOC1',
    address: { street: 'Knez Mihailova 15', city: 'Beograd' },
    isActive: true,
    createdAt: new Date('2025-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

describe('OwnerService', () => {
  let locationService: any;
  let analyticsService: any;

  beforeEach(() => {
    locationService = {
      findByTenant: jest.fn(),
      findById: jest.fn(),
    };
    analyticsService = {
      dailySales: jest.fn().mockResolvedValue([]),
      paymentsByMethod: jest.fn().mockResolvedValue([]),
    };
  });

  describe('listRestaurants', () => {
    it('mapira lokacije tenant-a u RestaurantListItem oblik, sa realnim tablesCount/todayRevenue', async () => {
      locationService.findByTenant.mockResolvedValue([makeLocation()]);
      analyticsService.dailySales.mockResolvedValue([
        {
          businessDate: '2026-08-17',
          orderCount: 3,
          grossRevenueMinor: 450000,
          taxMinor: 0,
          discountMinor: 0,
          tipMinor: 0,
        },
      ]);
      const db = makeDb((table: any) =>
        table === schema.tables
          ? [
              { locationId: 'loc-1', status: 'occupied', cnt: 2 },
              { locationId: 'loc-1', status: 'available', cnt: 10 },
            ]
          : []
      );
      const service = new OwnerService(db, locationService, analyticsService);

      const result = await service.listRestaurants('tenant-1', {});

      expect(result.items).toEqual([
        {
          id: 'loc-1',
          name: 'Restoran "Kod Milana"',
          address: 'Knez Mihailova 15, Beograd',
          status: 'active',
          tablesCount: 12,
          todayRevenue: 4500,
        },
      ]);
      expect(result.total).toBe(1);
      expect(result.page).toBe(1);
      expect(result.pageSize).toBe(20);
      expect(result.totalPages).toBe(1);
    });

    it('filtrira po statusu (mapiranom iz isActive) i pretrazi po nazivu/adresi', async () => {
      locationService.findByTenant.mockResolvedValue([
        makeLocation({ id: 'loc-1', name: 'Pizzeria Bella', isActive: true }),
        makeLocation({ id: 'loc-2', name: 'Kafana Stara', isActive: false }),
      ]);
      const db = makeDb(() => []);
      const service = new OwnerService(db, locationService, analyticsService);

      const inactiveOnly = await service.listRestaurants('tenant-1', { status: 'inactive' });
      expect(inactiveOnly.items.map((i) => i.id)).toEqual(['loc-2']);

      const bySearch = await service.listRestaurants('tenant-1', { search: 'pizzeria' });
      expect(bySearch.items.map((i) => i.id)).toEqual(['loc-1']);
    });

    it('paginira rezultate', async () => {
      locationService.findByTenant.mockResolvedValue([
        makeLocation({ id: 'loc-1' }),
        makeLocation({ id: 'loc-2' }),
        makeLocation({ id: 'loc-3' }),
      ]);
      const db = makeDb(() => []);
      const service = new OwnerService(db, locationService, analyticsService);

      const page1 = await service.listRestaurants('tenant-1', { page: 1, pageSize: 2 });
      expect(page1.items.map((i) => i.id)).toEqual(['loc-1', 'loc-2']);
      expect(page1.total).toBe(3);
      expect(page1.totalPages).toBe(2);

      const page2 = await service.listRestaurants('tenant-1', { page: 2, pageSize: 2 });
      expect(page2.items.map((i) => i.id)).toEqual(['loc-3']);
    });
  });

  describe('getRestaurant', () => {
    it('vraća detalje lokacije uz telefon iz legal entity-ja, kad pripada pozivaocevom tenant-u', async () => {
      locationService.findById.mockResolvedValue(makeLocation());
      const db = makeDb((table: any) =>
        table === schema.legalEntities ? [{ contactPhone: '+381 11 234 5678' }] : []
      );
      const service = new OwnerService(db, locationService, analyticsService);

      const result = await service.getRestaurant('tenant-1', 'loc-1');

      expect(result.phone).toBe('+381 11 234 5678');
      expect(result.createdAt).toBe('2025-01-01T00:00:00.000Z');
      expect(result.id).toBe('loc-1');
    });

    it('baca 404 kada lokacija ne postoji', async () => {
      locationService.findById.mockResolvedValue(undefined);
      const service = new OwnerService(
        makeDb(() => []),
        locationService,
        analyticsService
      );

      await expect(service.getRestaurant('tenant-1', 'missing')).rejects.toThrow(NotFoundException);
    });

    it('baca 404 (ne otkriva postojanje) kada lokacija pripada DRUGOM tenant-u', async () => {
      // LocationService.findById(id, tenantId) is scoped in SQL now: a
      // cross-tenant id resolves to undefined, exactly like a missing one —
      // there is no "row with the wrong tenantId" outcome the real service can
      // return, so the mock matches that rather than the old JS-compare shape.
      locationService.findById.mockResolvedValue(undefined);
      const service = new OwnerService(
        makeDb(() => []),
        locationService,
        analyticsService
      );

      await expect(service.getRestaurant('tenant-1', 'loc-1')).rejects.toThrow(NotFoundException);
      // Proves the tenant is actually forwarded, not merely that a 404 happens
      // to come out — a mock that ignores arguments would pass this test even
      // if the tenant were silently dropped.
      expect(locationService.findById).toHaveBeenCalledWith('loc-1', 'tenant-1');
    });
  });

  describe('getTodayRevenue', () => {
    it('sumira grossRevenueMinor/orderCount za današnji poslovni dan i konvertuje u RSD', async () => {
      locationService.findById.mockResolvedValue(makeLocation());
      analyticsService.dailySales.mockResolvedValue([
        {
          businessDate: '2026-08-17',
          orderCount: 5,
          grossRevenueMinor: 1234500,
          taxMinor: 0,
          discountMinor: 0,
          tipMinor: 0,
        },
      ]);
      const service = new OwnerService(
        makeDb(() => []),
        locationService,
        analyticsService
      );

      const result = await service.getTodayRevenue('tenant-1', 'loc-1');

      expect(result).toEqual({ revenue: 12345, ordersCount: 5 });
    });

    it('tenant-izolacija: 404 kad lokacija ne pripada pozivaocu', async () => {
      locationService.findById.mockResolvedValue(undefined);
      const service = new OwnerService(
        makeDb(() => []),
        locationService,
        analyticsService
      );

      await expect(service.getTodayRevenue('tenant-1', 'loc-1')).rejects.toThrow(NotFoundException);
      expect(locationService.findById).toHaveBeenCalledWith('loc-1', 'tenant-1');
    });
  });

  describe('getDashboardStatsForRestaurant / getOwnerDashboard', () => {
    it('averageRating i ratingChange su uvek 0 / "0%" (nema reviews feature-a)', async () => {
      locationService.findById.mockResolvedValue(makeLocation());
      analyticsService.dailySales.mockResolvedValue([]);
      const service = new OwnerService(
        makeDb(() => []),
        locationService,
        analyticsService
      );

      const stats = await service.getDashboardStatsForRestaurant('tenant-1', 'loc-1');

      expect(stats.averageRating).toBe(0);
      expect(stats.ratingChange).toBe('0%');
    });

    it('računa revenueChange/ordersChange poredeći danas naspram juče', async () => {
      locationService.findById.mockResolvedValue(makeLocation());
      analyticsService.dailySales.mockImplementation(({ from, to }: any) => {
        if (from === to && from) {
          // today call happens first in Promise.all ordering (computeDashboardStats
          // calls revenueByLocationForDate(today) pre yesterday) — determine by value.
        }
        return Promise.resolve([]);
      });
      // Direktnije: mock po redosledu poziva (today pa yesterday), determinisano
      // pomoću implementacije koja prati broj poziva.
      let call = 0;
      analyticsService.dailySales.mockImplementation(() => {
        call += 1;
        if (call === 1) {
          return Promise.resolve([
            {
              businessDate: 'today',
              orderCount: 10,
              grossRevenueMinor: 20000,
              taxMinor: 0,
              discountMinor: 0,
              tipMinor: 0,
            },
          ]);
        }
        return Promise.resolve([
          {
            businessDate: 'yesterday',
            orderCount: 5,
            grossRevenueMinor: 10000,
            taxMinor: 0,
            discountMinor: 0,
            tipMinor: 0,
          },
        ]);
      });
      const service = new OwnerService(
        makeDb(() => []),
        locationService,
        analyticsService
      );

      const stats = await service.getDashboardStatsForRestaurant('tenant-1', 'loc-1');

      expect(stats.revenueChange).toBe('+100%');
      expect(stats.ordersChange).toBe('+100%');
      expect(stats.totalRevenue).toBe(200);
      expect(stats.ordersToday).toBe(10);
    });

    it('getOwnerDashboard agregira restorane, statistike i skorašnju aktivnost (payment + order, bez review/alert)', async () => {
      locationService.findByTenant.mockResolvedValue([makeLocation()]);
      analyticsService.dailySales.mockResolvedValue([]);
      const db = makeDb((table: any) => {
        if (table === schema.payments) {
          return [
            {
              id: 'p1',
              amountMinor: 500000,
              capturedAt: new Date('2026-08-17T10:00:00.000Z'),
              locationId: 'loc-1',
            },
          ];
        }
        if (table === schema.orders) {
          return [
            {
              id: 'o1',
              orderNumber: 42,
              totalMinor: 600000,
              openedAt: new Date('2026-08-17T09:00:00.000Z'),
              locationId: 'loc-1',
            },
          ];
        }
        return [];
      });
      const service = new OwnerService(db, locationService, analyticsService);

      const dashboard = await service.getOwnerDashboard('tenant-1');

      expect(dashboard.restaurants).toHaveLength(1);
      expect(dashboard.stats.averageRating).toBe(0);
      const types = dashboard.recentActivity.map((a) => a.type);
      expect(types).toEqual(expect.arrayContaining(['payment', 'order']));
      expect(types).not.toContain('review');
      expect(types).not.toContain('alert');
      // Sortirano opadajuće po timestamp-u: payment (10:00) pre order (09:00).
      expect(dashboard.recentActivity[0].type).toBe('payment');
      // The owner app prints this sentence as-is, so the amount must already be "1.611,20 RSD",
      // never a bare major-unit number such as "1611.2 RSD".
      for (const item of dashboard.recentActivity) {
        expect(item.description).toMatch(/ - \d{1,3}(\.\d{3})*,\d{2} RSD$/);
      }
    });

    it('getOwnerDashboard vraća byLocation razbijanje samo za lokacije POZIVAOCEVOG tenant-a', async () => {
      // Tenant-izolacija: findByTenant je već tenant-scoped (LocationService),
      // pa byLocation ne sme sadržati ništa van onoga što findByTenant vrati —
      // ovaj test proverava da agregacija po lokaciji ne "curi" van tog skupa
      // dodavanjem druge lokacije koja bi bila vidljiva samo greškom.
      locationService.findByTenant.mockResolvedValue([
        makeLocation({ id: 'loc-1', name: 'Kod Milana' }),
        makeLocation({ id: 'loc-2', name: 'Kod Pere' }),
      ]);
      let call = 0;
      analyticsService.dailySales.mockImplementation(({ locationId }: any) => {
        call += 1;
        // Prvih dva poziva su "danas" (revenueByLocationForDate za today),
        // redosled prati locationIds iz getOwnerDashboard.
        const isToday = call <= 2;
        if (locationId === 'loc-1') {
          return Promise.resolve(
            isToday
              ? [
                  {
                    businessDate: 'today',
                    orderCount: 4,
                    grossRevenueMinor: 40000,
                    taxMinor: 0,
                    discountMinor: 0,
                    tipMinor: 0,
                  },
                ]
              : []
          );
        }
        return Promise.resolve([]);
      });
      const db = makeDb(() => []);
      const service = new OwnerService(db, locationService, analyticsService);

      const dashboard = await service.getOwnerDashboard('tenant-1');

      expect(dashboard.byLocation.map((b) => b.locationId).sort()).toEqual(['loc-1', 'loc-2']);
      const loc1 = dashboard.byLocation.find((b) => b.locationId === 'loc-1')!;
      expect(loc1.locationName).toBe('Kod Milana');
      expect(loc1.revenue).toBe(400);
      expect(loc1.orderCount).toBe(4);
      expect(loc1.averageTicket).toBe(100);
      const loc2 = dashboard.byLocation.find((b) => b.locationId === 'loc-2')!;
      expect(loc2.revenue).toBe(0);
      expect(loc2.orderCount).toBe(0);
      // Nikakva treća lokacija (npr. iz drugog tenant-a) se ne pojavljuje —
      // byLocation je striktno ograničen na ono što findByTenant('tenant-1') vrati.
      expect(dashboard.byLocation).toHaveLength(2);
    });

    it('dashboard stats carry cashRevenue and cardRevenue', async () => {
      locationService.findByTenant.mockResolvedValue([
        makeLocation({ id: 'loc-1' }),
        makeLocation({ id: 'loc-2' }),
      ]);
      analyticsService.paymentsByMethod.mockImplementation(({ locationId }: any) =>
        Promise.resolve(
          locationId === 'loc-1'
            ? [
                { methodType: 'cash', paymentCount: 2, amountMinor: 6000 },
                { methodType: 'card', paymentCount: 1, amountMinor: 4000 },
                // Neither cash nor card: in totalRevenue (via dailySales), in neither split.
                { methodType: 'voucher', paymentCount: 1, amountMinor: 500 },
              ]
            : [{ methodType: 'card', paymentCount: 1, amountMinor: 1050 }]
        )
      );
      const service = new OwnerService(
        makeDb(() => []),
        locationService,
        analyticsService
      );

      const { stats } = await service.getOwnerDashboard('tenant-1');

      // Major units, like totalRevenue: 6000 minor = 60 RSD; card 4000 + 1050.
      expect(stats.cashRevenue).toBe(60);
      expect(stats.cardRevenue).toBe(50.5);
      // Today only, one call per location, always with the caller's tenant.
      const calls = analyticsService.paymentsByMethod.mock.calls.map(([f]: any) => f);
      expect(calls.map((f: any) => f.locationId).sort()).toEqual(['loc-1', 'loc-2']);
      for (const f of calls) {
        expect(f.tenantId).toBe('tenant-1');
        expect(f.from).toBe(f.to);
      }
      // The same "today" the revenue figures use.
      const todayCall = analyticsService.dailySales.mock.calls[0][0];
      expect(calls[0].from).toBe(todayCall.from);
    });
  });

  describe('getRevenueSeries', () => {
    it('agregira po businessDate preko svih lokacija tenant-a kad restaurantId nije prosleđen', async () => {
      locationService.findByTenant.mockResolvedValue([
        makeLocation({ id: 'loc-1' }),
        makeLocation({ id: 'loc-2' }),
      ]);
      analyticsService.dailySales.mockImplementation(({ locationId }: any) => {
        if (locationId === 'loc-1') {
          return Promise.resolve([
            {
              businessDate: '2026-08-17',
              orderCount: 2,
              grossRevenueMinor: 10000,
              taxMinor: 0,
              discountMinor: 0,
              tipMinor: 0,
            },
          ]);
        }
        return Promise.resolve([
          {
            businessDate: '2026-08-17',
            orderCount: 3,
            grossRevenueMinor: 5000,
            taxMinor: 0,
            discountMinor: 0,
            tipMinor: 0,
          },
        ]);
      });
      const service = new OwnerService(
        makeDb(() => []),
        locationService,
        analyticsService
      );

      const series = await service.getRevenueSeries('tenant-1', {});

      expect(series).toEqual([{ date: '2026-08-17', revenue: 150, orders: 5 }]);
    });

    it('koristi samo tu lokaciju kad je restaurantId prosleđen, i tenant-izoluje', async () => {
      locationService.findById.mockResolvedValue(undefined);
      const service = new OwnerService(
        makeDb(() => []),
        locationService,
        analyticsService
      );

      await expect(service.getRevenueSeries('tenant-1', { restaurantId: 'loc-1' })).rejects.toThrow(
        NotFoundException
      );
      expect(locationService.findById).toHaveBeenCalledWith('loc-1', 'tenant-1');
    });
  });
});
