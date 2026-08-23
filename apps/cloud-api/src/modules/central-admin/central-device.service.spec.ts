import { CentralDeviceService } from './central-device.service';
import { chain } from './test-helpers';

describe('CentralDeviceService', () => {
  let db: any;
  let service: CentralDeviceService;

  const deviceRow = {
    id: 'dev-1',
    tenantId: 'tenant-1',
    locationId: 'loc-1',
    deviceType: 'site_gateway',
    name: 'GW-Centar',
    appVersion: '1.6.0',
    status: 'active',
    lastSeenAt: new Date('2026-08-01T00:00:00Z'), // stale (way outside the 3-minute online window)
    createdAt: new Date('2025-11-05T10:00:00Z'),
    revokedAt: null,
  };

  beforeEach(() => {
    db = { select: jest.fn() };
    service = new CentralDeviceService(db);
  });

  describe('list', () => {
    it('paginates across all tenants and maps to Device, joining tenant + location names', async () => {
      db.select
        .mockReturnValueOnce(chain([deviceRow])) // page of devices
        .mockReturnValueOnce(chain([{ value: 1 }])) // total count
        .mockReturnValueOnce(chain([{ name: 'Tenant One' }])) // tenant join
        .mockReturnValueOnce(chain([{ name: 'Centar' }])); // location join

      const result = await service.list({});

      expect(result.total).toBe(1);
      expect(result.data[0]).toMatchObject({
        id: 'dev-1',
        tenantId: 'tenant-1',
        tenantName: 'Tenant One',
        locationId: 'loc-1',
        locationName: 'Centar',
        type: 'GATEWAY',
        displayName: 'GW-Centar',
        status: 'OFFLINE', // lastSeenAt is far outside the 3-minute online window
        appVersion: '1.6.0',
        protocolVersion: null,
        entitlementRevision: null,
        lastHeartbeatAt: deviceRow.lastSeenAt,
        connectedPos: null,
        connectedKds: null,
      });
    });

    it('maps a revoked device to REVOKED status and skips the location join when locationId is null', async () => {
      const revoked = {
        ...deviceRow,
        locationId: null,
        status: 'revoked',
        revokedAt: new Date('2026-07-02T10:00:00Z'),
      };
      db.select
        .mockReturnValueOnce(chain([revoked]))
        .mockReturnValueOnce(chain([{ value: 1 }]))
        .mockReturnValueOnce(chain([{ name: 'Tenant One' }]));

      const result = await service.list({});
      expect(result.data[0].status).toBe('REVOKED');
      expect(result.data[0].locationName).toBeNull();
    });

    it('filters by tenantId when provided', async () => {
      db.select
        .mockReturnValueOnce(chain([deviceRow]))
        .mockReturnValueOnce(chain([{ value: 1 }]))
        .mockReturnValueOnce(chain([{ name: 'Tenant One' }]))
        .mockReturnValueOnce(chain([{ name: 'Centar' }]));

      const result = await service.list({ tenantId: 'tenant-1' });
      expect(result.data).toHaveLength(1);
    });

    it('maps a device seen within the last 3 minutes to ONLINE (heartbeat is fresh)', async () => {
      const freshlySeen = { ...deviceRow, lastSeenAt: new Date(Date.now() - 30_000) }; // 30s ago
      db.select
        .mockReturnValueOnce(chain([freshlySeen]))
        .mockReturnValueOnce(chain([{ value: 1 }]))
        .mockReturnValueOnce(chain([{ name: 'Tenant One' }]))
        .mockReturnValueOnce(chain([{ name: 'Centar' }]));

      const result = await service.list({});
      expect(result.data[0].status).toBe('ONLINE');
    });

    it('maps an active device that has never been seen to OFFLINE', async () => {
      const neverSeen = { ...deviceRow, lastSeenAt: null };
      db.select
        .mockReturnValueOnce(chain([neverSeen]))
        .mockReturnValueOnce(chain([{ value: 1 }]))
        .mockReturnValueOnce(chain([{ name: 'Tenant One' }]))
        .mockReturnValueOnce(chain([{ name: 'Centar' }]));

      const result = await service.list({});
      expect(result.data[0].status).toBe('OFFLINE');
    });

    it('maps unmapped device types (backoffice_terminal/print_agent) to OTHER', async () => {
      const other = { ...deviceRow, deviceType: 'backoffice_terminal', locationId: null };
      db.select
        .mockReturnValueOnce(chain([other]))
        .mockReturnValueOnce(chain([{ value: 1 }]))
        .mockReturnValueOnce(chain([{ name: 'Tenant One' }]));

      const result = await service.list({});
      expect(result.data[0].type).toBe('OTHER');
    });
  });
});
