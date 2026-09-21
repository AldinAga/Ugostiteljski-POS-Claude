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
    db = { select: jest.fn(), update: jest.fn() };
    service = new CentralDeviceService(db);
  });

  describe('list', () => {
    it('paginates across all tenants and maps to Device, joining tenant + location names', async () => {
      db.select
        .mockReturnValueOnce(
          chain([{ device: deviceRow, tenantName: 'Tenant One', locationName: 'Centar' }])
        )
        .mockReturnValueOnce(chain([{ value: 1 }]));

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
        // locationName null models the leftJoin finding nothing, which is what a
        // device with no locationId produces.
        .mockReturnValueOnce(
          chain([{ device: revoked, tenantName: 'Tenant One', locationName: null }])
        )
        .mockReturnValueOnce(chain([{ value: 1 }]));

      const result = await service.list({});
      expect(result.data[0].status).toBe('REVOKED');
      expect(result.data[0].locationName).toBeNull();
    });

    it('filters by tenantId when provided', async () => {
      db.select
        .mockReturnValueOnce(
          chain([{ device: deviceRow, tenantName: 'Tenant One', locationName: 'Centar' }])
        )
        .mockReturnValueOnce(chain([{ value: 1 }]));

      const result = await service.list({ tenantId: 'tenant-1' });
      expect(result.data).toHaveLength(1);
    });

    it('maps a device seen within the last 3 minutes to ONLINE (heartbeat is fresh)', async () => {
      const freshlySeen = { ...deviceRow, lastSeenAt: new Date(Date.now() - 30_000) }; // 30s ago
      db.select
        .mockReturnValueOnce(
          chain([{ device: freshlySeen, tenantName: 'Tenant One', locationName: 'Centar' }])
        )
        .mockReturnValueOnce(chain([{ value: 1 }]));

      const result = await service.list({});
      expect(result.data[0].status).toBe('ONLINE');
    });

    it('maps an active device that has never been seen to OFFLINE', async () => {
      const neverSeen = { ...deviceRow, lastSeenAt: null };
      db.select
        .mockReturnValueOnce(
          chain([{ device: neverSeen, tenantName: 'Tenant One', locationName: 'Centar' }])
        )
        .mockReturnValueOnce(chain([{ value: 1 }]));

      const result = await service.list({});
      expect(result.data[0].status).toBe('OFFLINE');
    });

    it('maps unmapped device types (backoffice_terminal/print_agent) to OTHER', async () => {
      const other = { ...deviceRow, deviceType: 'backoffice_terminal', locationId: null };
      db.select
        .mockReturnValueOnce(
          chain([{ device: other, tenantName: 'Tenant One', locationName: 'Centar' }])
        )
        .mockReturnValueOnce(chain([{ value: 1 }]));

      const result = await service.list({});
      expect(result.data[0].type).toBe('OTHER');
    });
  });

  describe('getUpdateChannel', () => {
    it('returns the device channel plus the latest known version for that channel', async () => {
      db.select
        .mockReturnValueOnce(chain([{ id: 'dev-1', updateChannel: 'pilot' }]))
        .mockReturnValueOnce(chain([{ latestVersion: '1.7.0' }]));

      const result = await service.getUpdateChannel('dev-1');
      expect(result).toEqual({ channel: 'pilot', latestVersionForChannel: '1.7.0' });
    });

    it('returns null latestVersionForChannel when no reference row exists yet for that channel', async () => {
      db.select
        .mockReturnValueOnce(chain([{ id: 'dev-1', updateChannel: 'internal' }]))
        .mockReturnValueOnce(chain([]));

      const result = await service.getUpdateChannel('dev-1');
      expect(result).toEqual({ channel: 'internal', latestVersionForChannel: null });
    });

    it('throws NotFoundException for an unknown device id', async () => {
      db.select.mockReturnValueOnce(chain([]));
      await expect(service.getUpdateChannel('missing')).rejects.toThrow('Device not found');
    });
  });

  describe('setUpdateChannel', () => {
    it('updates the device channel and returns the new value', async () => {
      db.update = jest.fn().mockReturnValueOnce(chain([{ id: 'dev-1', updateChannel: 'stable' }]));

      const result = await service.setUpdateChannel('dev-1', 'stable');
      expect(result).toEqual({ id: 'dev-1', channel: 'stable' });
    });

    it('throws NotFoundException for an unknown device id', async () => {
      db.update = jest.fn().mockReturnValueOnce(chain([]));
      await expect(service.setUpdateChannel('missing', 'stable')).rejects.toThrow(
        'Device not found'
      );
    });
  });
});
