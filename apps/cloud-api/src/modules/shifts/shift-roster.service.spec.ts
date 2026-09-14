import { RosterService } from './shift-roster.service';
import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';

type Row = Record<string, any>;

function makeInsertReturning(rows: Row[]) {
  return { values: jest.fn(() => ({ returning: jest.fn().mockResolvedValue(rows) })) };
}
function makeUpdateReturning(rows: Row[]) {
  return {
    set: jest.fn(() => ({
      where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue(rows) })),
    })),
  };
}
function makeSelectLimit(rows: Row[]) {
  return { from: () => ({ where: () => ({ limit: () => Promise.resolve(rows) }) }) };
}
function makeSelectPlain(rows: Row[]) {
  return { from: () => ({ where: () => Promise.resolve(rows) }) };
}
function makeSelectListing(rows: Row[]) {
  return {
    from: () => ({
      where: () => ({
        orderBy: () => ({ limit: () => ({ offset: () => Promise.resolve(rows) }) }),
      }),
    }),
  };
}

describe('RosterService', () => {
  let db: any;
  let service: RosterService;

  beforeEach(() => {
    db = {
      insert: jest.fn(),
      update: jest.fn(),
      select: jest.fn(),
      query: {
        locations: { findFirst: jest.fn().mockResolvedValue({ id: 'l1', tenantId: 't1' }) },
        employees: { findFirst: jest.fn().mockResolvedValue({ id: 'e1', tenantId: 't1' }) },
      },
    };
    service = new RosterService(db);
  });

  describe('createEntry', () => {
    it('kreira unos u rasporedu', async () => {
      const entry = { id: 'r1', tenantId: 't1' };
      db.insert.mockReturnValueOnce(makeInsertReturning([entry]));

      const result = await service.createEntry({
        tenantId: 't1',
        locationId: 'l1',
        employeeId: 'e1',
        scheduledStart: new Date('2026-01-01T08:00:00Z'),
        scheduledEnd: new Date('2026-01-01T16:00:00Z'),
      });
      expect(result.id).toBe('r1');
    });

    it('odbija kada je kraj pre ili jednak početku', async () => {
      await expect(
        service.createEntry({
          tenantId: 't1',
          locationId: 'l1',
          employeeId: 'e1',
          scheduledStart: new Date('2026-01-01T16:00:00Z'),
          scheduledEnd: new Date('2026-01-01T08:00:00Z'),
        })
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('odbija kada zaposleni pripada drugom tenantu (cross-tenant)', async () => {
      db.query.employees.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.createEntry({
          tenantId: 't2',
          locationId: 'l1',
          employeeId: 'e1',
          scheduledStart: new Date('2026-01-01T08:00:00Z'),
          scheduledEnd: new Date('2026-01-01T16:00:00Z'),
        })
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('odbija kada lokacija pripada drugom tenantu', async () => {
      db.query.locations.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.createEntry({
          tenantId: 't2',
          locationId: 'l1',
          employeeId: 'e1',
          scheduledStart: new Date('2026-01-01T08:00:00Z'),
          scheduledEnd: new Date('2026-01-01T16:00:00Z'),
        })
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(db.insert).not.toHaveBeenCalled();
    });
  });

  describe('listEntries (tenant scoping)', () => {
    it('vraća unose za dati tenant', async () => {
      const rows = [{ id: 'r1', tenantId: 't1' }];
      db.select.mockReturnValueOnce(makeSelectListing(rows));
      const result = await service.listEntries({ tenantId: 't1' });
      expect(result).toEqual(rows);
    });
  });

  describe('cancelEntry (claim-update)', () => {
    it('otkazuje zakazan unos', async () => {
      const cancelled = { id: 'r1', status: 'cancelled' };
      db.update.mockReturnValueOnce(makeUpdateReturning([cancelled]));

      const result = await service.cancelEntry('r1', 't1');
      expect(result.status).toBe('cancelled');
    });

    it('baca NotFoundException kada unos ne postoji (ili pripada drugom tenantu)', async () => {
      db.update.mockReturnValueOnce(makeUpdateReturning([]));
      db.select.mockReturnValueOnce(makeSelectLimit([]));

      await expect(service.cancelEntry('r1', 't2')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('baca ConflictException kada unos više nije u statusu "scheduled"', async () => {
      db.update.mockReturnValueOnce(makeUpdateReturning([]));
      db.select.mockReturnValueOnce(
        makeSelectLimit([{ id: 'r1', tenantId: 't1', status: 'fulfilled' }])
      );

      await expect(service.cancelEntry('r1', 't1')).rejects.toBeInstanceOf(ConflictException);
    });
  });

  describe('tryFulfillEntry', () => {
    it('vraća red kada je claim uspeo', async () => {
      const fulfilled = { id: 'r1', status: 'fulfilled' };
      db.update.mockReturnValueOnce(makeUpdateReturning([fulfilled]));

      const result = await service.tryFulfillEntry('r1', 't1');
      expect(result).toEqual(fulfilled);
    });

    it('vraća null (ne baca) kada claim ne uspe', async () => {
      db.update.mockReturnValueOnce(makeUpdateReturning([]));

      const result = await service.tryFulfillEntry('r1', 't1');
      expect(result).toBeNull();
    });
  });
});
