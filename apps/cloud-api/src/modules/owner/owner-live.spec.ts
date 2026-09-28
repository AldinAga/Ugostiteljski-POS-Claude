import { NotFoundException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PERMISSION_KEY } from '../../common/guards/permissions.decorator';
import { OwnerController } from './owner.controller';
import { OwnerLiveService, summarizeLive } from './owner-live.service';

describe('summarizeLive', () => {
  it('fills zero for locations with nothing open and totals the rest', () => {
    const out = summarizeLive(
      [
        { id: 'a', name: 'Centar' },
        { id: 'b', name: 'Novi Beograd' },
      ],
      [{ locationId: 'a', n: 3 }],
      [
        { locationId: 'a', n: 1 },
        { locationId: 'b', n: 2 },
      ],
      '2026-09-28T10:00:00.000Z'
    );
    expect(out.locations).toEqual([
      { locationId: 'a', locationName: 'Centar', openTables: 3, openGuestRequests: 1 },
      { locationId: 'b', locationName: 'Novi Beograd', openTables: 0, openGuestRequests: 2 },
    ]);
    expect(out.totals).toEqual({ openTables: 3, openGuestRequests: 3 });
  });

  it('ignores counts for locations outside the tenant list', () => {
    const out = summarizeLive([{ id: 'a', name: 'A' }], [{ locationId: 'zzz', n: 9 }], [], 'x');
    expect(out.totals.openTables).toBe(0);
  });
});

describe('OwnerLiveService.getLive', () => {
  it('404s a locationId that is not one of the caller tenant locations', async () => {
    const locationService: any = {
      findByTenant: jest.fn().mockResolvedValue([{ id: 'a', name: 'A' }]),
    };
    const service = new OwnerLiveService({} as any, locationService);
    await expect(service.getLive('tenant-1', 'b')).rejects.toBeInstanceOf(NotFoundException);
    expect(locationService.findByTenant).toHaveBeenCalledWith('tenant-1', true);
  });

  describe('deactivated locations', () => {
    // Fake mirrors LocationService.findByTenant(tenantId, activeOnly): the
    // inactive row is only filtered out when activeOnly is requested.
    const rows = [
      { id: 'active', name: 'Otvoren', isActive: true },
      { id: 'inactive', name: 'Zatvoren', isActive: false },
    ];
    const locationService: any = {
      findByTenant: jest.fn(async (_t: string, activeOnly = false) =>
        activeOnly ? rows.filter((r) => r.isActive) : rows
      ),
    };
    const db: any = {
      select: () => db,
      from: () => db,
      where: () => db,
      groupBy: async () => [],
    };

    it('are excluded from the list', async () => {
      const out = await new OwnerLiveService(db, locationService).getLive('tenant-1');
      expect(out.locations.map((l) => l.locationId)).toEqual(['active']);
    });

    it('404 when targeted by locationId', async () => {
      await expect(
        new OwnerLiveService(db, locationService).getLive('tenant-1', 'inactive')
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});

describe('OwnerController.getLive', () => {
  it('scopes by the authenticated tenant, never by a client value', async () => {
    const ownerLive: any = { getLive: jest.fn().mockResolvedValue({}) };
    const controller = new OwnerController({} as any, ownerLive);
    await controller.getLive({ locationId: 'loc-1' }, { tenantId: 'tenant-from-jwt' });
    expect(ownerLive.getLive).toHaveBeenCalledWith('tenant-from-jwt', 'loc-1');
  });

  it('requires the owner dashboard permission', () => {
    const perm = new Reflector().get(PERMISSION_KEY, OwnerController.prototype.getLive);
    expect([perm].flat()).toContain('owner.dashboard.view');
  });
});
