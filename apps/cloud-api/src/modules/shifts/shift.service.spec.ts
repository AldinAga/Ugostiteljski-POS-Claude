import { ShiftService } from './shift.service';
import { RosterService } from './shift-roster.service';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';

type Row = Record<string, any>;

function makeInsertReturning(rows: Row[]) {
  return { values: jest.fn(() => ({ returning: jest.fn().mockResolvedValue(rows) })) };
}
function makeInsertRejecting(err: any) {
  return { values: jest.fn(() => ({ returning: jest.fn().mockRejectedValue(err) })) };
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

describe('ShiftService', () => {
  let db: any;
  let roster: RosterService;
  let service: ShiftService;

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
    roster = { tryFulfillEntry: jest.fn().mockResolvedValue(null) } as any;
    service = new ShiftService(db, roster);
  });

  describe('clockIn', () => {
    it('otvara smenu za zaposlenog', async () => {
      const shift = {
        id: 's1',
        tenantId: 't1',
        employeeId: 'e1',
        locationId: 'l1',
        status: 'open',
      };
      db.insert.mockReturnValueOnce(makeInsertReturning([shift]));

      const result = await service.clockIn({ tenantId: 't1', locationId: 'l1', employeeId: 'e1' });
      expect(result.id).toBe('s1');
    });

    it('baca ConflictException kada je zaposleni već na smeni (unique violation)', async () => {
      const uniqueViolation = { code: '23505', message: 'duplicate key' };
      db.insert.mockReturnValueOnce(makeInsertRejecting(uniqueViolation));

      await expect(
        service.clockIn({ tenantId: 't1', locationId: 'l1', employeeId: 'e1' })
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('prosleđuje ostale greške iz insert-a bez pretvaranja u Conflict', async () => {
      const otherError = new Error('boom');
      db.insert.mockReturnValueOnce(makeInsertRejecting(otherError));

      await expect(
        service.clockIn({ tenantId: 't1', locationId: 'l1', employeeId: 'e1' })
      ).rejects.toThrow('boom');
    });

    it('odbija clock-in kada zaposleni pripada drugom tenantu (cross-tenant)', async () => {
      // The tenant-scoping predicate lives inside assertEmployeeBelongsToTenant's
      // db.query.employees.findFirst call, which is itself parameterized on
      // tenantId — simulate the query finding nothing because the employee
      // belongs to a different tenant than the caller claims.
      db.query.employees.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.clockIn({ tenantId: 't2', locationId: 'l1', employeeId: 'e1' })
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('odbija clock-in kada lokacija pripada drugom tenantu', async () => {
      db.query.locations.findFirst.mockResolvedValueOnce(null);

      await expect(
        service.clockIn({ tenantId: 't2', locationId: 'l1', employeeId: 'e1' })
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('best-effort ispunjava roster unos kada je rosterEntryId prosleđen, ali ne baca grešku ako claim ne uspe', async () => {
      const shift = { id: 's1', tenantId: 't1', employeeId: 'e1' };
      db.insert.mockReturnValueOnce(makeInsertReturning([shift]));
      (roster.tryFulfillEntry as jest.Mock).mockResolvedValueOnce(null);

      const result = await service.clockIn({
        tenantId: 't1',
        locationId: 'l1',
        employeeId: 'e1',
        rosterEntryId: 'r1',
      });
      expect(result.id).toBe('s1');
      expect(roster.tryFulfillEntry).toHaveBeenCalledWith('r1', 't1');
    });
  });

  describe('clockOut', () => {
    it('zatvara sopstvenu smenu (claim-update)', async () => {
      const closed = { id: 's1', status: 'closed', employeeId: 'e1' };
      db.update.mockReturnValueOnce(makeUpdateReturning([closed]));

      const result = await service.clockOut('s1', { requestingEmployeeId: 'e1' }, 't1');
      expect(result.status).toBe('closed');
    });

    it('baca NotFoundException kada smena ne postoji (ili pripada drugom tenantu)', async () => {
      db.update.mockReturnValueOnce(makeUpdateReturning([]));
      db.select.mockReturnValueOnce(makeSelectLimit([]));

      await expect(service.clockOut('s1', {}, 't2')).rejects.toBeInstanceOf(NotFoundException);
    });

    it('baca BadRequestException kada je smena već zatvorena (ne generički 500)', async () => {
      db.update.mockReturnValueOnce(makeUpdateReturning([]));
      db.select.mockReturnValueOnce(
        makeSelectLimit([{ id: 's1', tenantId: 't1', employeeId: 'e1', status: 'closed' }])
      );

      await expect(service.clockOut('s1', {}, 't1')).rejects.toBeInstanceOf(BadRequestException);
    });

    it('baca ForbiddenException kada zaposleni pokuša da zatvori tuđu smenu (self-service)', async () => {
      db.update.mockReturnValueOnce(makeUpdateReturning([]));
      db.select.mockReturnValueOnce(
        makeSelectLimit([{ id: 's1', tenantId: 't1', employeeId: 'someone-else', status: 'open' }])
      );

      await expect(
        service.clockOut('s1', { requestingEmployeeId: 'e1' }, 't1')
      ).rejects.toBeInstanceOf(ForbiddenException);
    });

    it('force-close (bez requestingEmployeeId) zatvara tuđu smenu', async () => {
      const closed = { id: 's1', status: 'closed', employeeId: 'someone-else' };
      db.update.mockReturnValueOnce(makeUpdateReturning([closed]));

      const result = await service.clockOut('s1', { closedByEmployeeId: 'manager-1' }, 't1');
      expect(result.status).toBe('closed');
    });
  });

  describe('getCurrentShift', () => {
    it('vraća otvorenu smenu', async () => {
      db.select.mockReturnValueOnce(
        makeSelectLimit([{ id: 's1', employeeId: 'e1', tenantId: 't1', status: 'open' }])
      );
      const result = await service.getCurrentShift('e1', 't1');
      expect(result.id).toBe('s1');
    });

    it('baca NotFoundException kada nema otvorene smene', async () => {
      db.select.mockReturnValueOnce(makeSelectLimit([]));
      await expect(service.getCurrentShift('e1', 't1')).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
