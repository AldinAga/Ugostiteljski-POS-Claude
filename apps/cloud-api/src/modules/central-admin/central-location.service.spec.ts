import { CentralLocationService } from './central-location.service';
import { chain } from './test-helpers';

describe('CentralLocationService', () => {
  let db: any;
  let service: CentralLocationService;

  const locationRow = {
    id: 'loc-1',
    tenantId: 'tenant-1',
    name: 'Centar',
    code: 'CEN',
    timezone: 'Europe/Belgrade',
    address: { street: 'Knez Mihailova 1', city: 'Beograd', country: 'RS' },
    isActive: true,
    createdAt: new Date('2025-11-05T10:00:00Z'),
    updatedAt: new Date('2026-01-05T10:00:00Z'),
  };

  beforeEach(() => {
    db = { select: jest.fn() };
    service = new CentralLocationService(db);
  });

  describe('list', () => {
    it('paginates across all tenants and maps to Location, joining the tenant name', async () => {
      db.select
        .mockReturnValueOnce(chain([{ location: locationRow, tenantName: 'Tenant One' }]))
        .mockReturnValueOnce(chain([{ value: 1 }]))
        .mockReturnValueOnce(chain([])); // no gateway devices

      const result = await service.list({});

      expect(result).toMatchObject({ total: 1, page: 1, pageSize: 50, totalPages: 1 });
      expect(result.data[0]).toEqual({
        id: 'loc-1',
        tenantId: 'tenant-1',
        tenantName: 'Tenant One',
        displayName: 'Centar',
        code: 'CEN',
        timezone: 'Europe/Belgrade',
        addressLine: 'Knez Mihailova 1',
        city: 'Beograd',
        country: 'RS',
        technicalStatus: 'ACTIVE',
        gatewayStatus: undefined,
        createdAt: locationRow.createdAt,
        updatedAt: locationRow.updatedAt,
      });
    });

    it('maps an inactive location to DECOMMISSIONED and never invents MAINTENANCE/LOCKED', async () => {
      db.select
        .mockReturnValueOnce(
          chain([{ location: { ...locationRow, isActive: false }, tenantName: 'Tenant One' }])
        )
        .mockReturnValueOnce(chain([{ value: 1 }]))
        .mockReturnValueOnce(chain([]));

      const result = await service.list({});
      expect(result.data[0].technicalStatus).toBe('DECOMMISSIONED');
    });

    it('reports a fresh site_gateway as ONLINE and a stale one as OFFLINE', async () => {
      db.select
        .mockReturnValueOnce(
          chain([
            { location: locationRow, tenantName: 'Tenant One' },
            { location: { ...locationRow, id: 'loc-2' }, tenantName: 'Tenant One' },
          ])
        )
        .mockReturnValueOnce(chain([{ value: 2 }]))
        .mockReturnValueOnce(
          chain([
            { locationId: 'loc-1', status: 'active', lastSeenAt: new Date() },
            {
              locationId: 'loc-2',
              status: 'active',
              lastSeenAt: new Date('2026-01-01T00:00:00Z'),
            },
          ])
        );

      const result = await service.list({});
      expect(result.data[0].gatewayStatus).toBe('ONLINE');
      expect(result.data[1].gatewayStatus).toBe('OFFLINE');
    });

    it('never reports a revoked gateway as ONLINE even with a fresh last_seen_at', async () => {
      db.select
        .mockReturnValueOnce(chain([{ location: locationRow, tenantName: 'Tenant One' }]))
        .mockReturnValueOnce(chain([{ value: 1 }]))
        .mockReturnValueOnce(
          chain([{ locationId: 'loc-1', status: 'revoked', lastSeenAt: new Date() }])
        );

      const result = await service.list({});
      expect(result.data[0].gatewayStatus).toBe('OFFLINE');
    });

    it('resolves gateway health in ONE extra query for the page, not one per row', async () => {
      const rows = Array.from({ length: 25 }, (_, i) => ({
        location: { ...locationRow, id: `loc-${i}` },
        tenantName: 'Tenant One',
      }));
      db.select
        .mockReturnValueOnce(chain(rows))
        .mockReturnValueOnce(chain([{ value: 25 }]))
        .mockReturnValueOnce(chain([]));

      await service.list({ pageSize: 25 });

      // page + COUNT + one gateway lookup for all 25 locations
      expect(db.select).toHaveBeenCalledTimes(3);
    });

    it('skips the gateway query entirely when the page is empty', async () => {
      db.select.mockReturnValueOnce(chain([])).mockReturnValueOnce(chain([{ value: 0 }]));

      const result = await service.list({ page: 9 });

      expect(result.data).toEqual([]);
      expect(result.totalPages).toBe(1);
      expect(db.select).toHaveBeenCalledTimes(2);
    });

    it('clamps pageSize to the 200 the DTO allows and page to at least 1', async () => {
      db.select.mockReturnValue(chain([]));
      const result = await service.list({ page: 0, pageSize: 5000 });
      expect(result.page).toBe(1);
      expect(result.pageSize).toBe(200);
    });

    it('leaves missing address fields null rather than fabricating a city or country', async () => {
      db.select
        .mockReturnValueOnce(
          chain([{ location: { ...locationRow, address: {} }, tenantName: 'Tenant One' }])
        )
        .mockReturnValueOnce(chain([{ value: 1 }]))
        .mockReturnValueOnce(chain([]));

      const result = await service.list({});
      expect(result.data[0]).toMatchObject({ addressLine: null, city: null, country: null });
    });
  });
});
