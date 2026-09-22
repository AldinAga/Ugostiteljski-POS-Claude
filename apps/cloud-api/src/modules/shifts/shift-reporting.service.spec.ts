import { ShiftReportingService } from './shift-reporting.service';
import { ShiftService } from './shift.service';
import { NotFoundException } from '@nestjs/common';

describe('ShiftReportingService', () => {
  let db: any;
  let shiftService: ShiftService;
  let service: ShiftReportingService;

  beforeEach(() => {
    db = { select: jest.fn() };
    shiftService = { ensureShift: jest.fn() } as any;
    service = new ShiftReportingService(db, shiftService);
  });

  it('vraća kase koje se preklapaju sa prozorom smene', async () => {
    const shift = {
      id: 's1',
      tenantId: 't1',
      locationId: 'l1',
      clockInAt: new Date('2026-01-01T08:00:00Z'),
      clockOutAt: new Date('2026-01-01T16:00:00Z'),
    };
    (shiftService.ensureShift as jest.Mock).mockResolvedValue(shift);
    const sessions = [{ id: 'cs1' }, { id: 'cs2' }];
    db.select.mockReturnValueOnce({ from: () => ({ where: () => Promise.resolve(sessions) }) });

    const result = await service.findOverlappingCashSessions('s1', 't1');
    expect(result).toEqual(sessions);
    expect(shiftService.ensureShift).toHaveBeenCalledWith('s1', 't1');
  });

  it('propagira NotFoundException kada smena ne postoji za dati tenant (ensureShift je i autorizacija)', async () => {
    (shiftService.ensureShift as jest.Mock).mockRejectedValue(
      new NotFoundException('Smena nije pronađena')
    );

    await expect(service.findOverlappingCashSessions('nope', 't2')).rejects.toBeInstanceOf(
      NotFoundException
    );
    expect(db.select).not.toHaveBeenCalled();
  });

  it('koristi trenutno vreme umesto clockOutAt kada je smena i dalje otvorena', async () => {
    const shift = {
      id: 's1',
      tenantId: 't1',
      locationId: 'l1',
      clockInAt: new Date('2026-01-01T08:00:00Z'),
      clockOutAt: null,
    };
    (shiftService.ensureShift as jest.Mock).mockResolvedValue(shift);
    db.select.mockReturnValueOnce({ from: () => ({ where: () => Promise.resolve([]) }) });

    const result = await service.findOverlappingCashSessions('s1', 't1');
    expect(result).toEqual([]);
  });

  describe('laborSummary', () => {
    function mockRows(rows: any[]) {
      db.select.mockReturnValueOnce({
        from: () => ({
          innerJoin: () => ({
            leftJoin: () => ({
              where: () => Promise.resolve(rows),
            }),
          }),
        }),
      });
    }

    it('sabira sate, kašnjenje i prekovremeni rad po zaposlenom preko dve smene', async () => {
      mockRows([
        {
          employeeId: 'e1',
          firstName: 'Marko',
          lastName: 'Marković',
          hourlyRateMinor: 100,
          clockInAt: new Date('2026-01-01T08:15:00Z'),
          clockOutAt: new Date('2026-01-01T16:30:00Z'),
          scheduledStart: new Date('2026-01-01T08:00:00Z'),
          scheduledEnd: new Date('2026-01-01T16:00:00Z'),
        },
        {
          employeeId: 'e1',
          firstName: 'Marko',
          lastName: 'Marković',
          hourlyRateMinor: 100,
          clockInAt: new Date('2026-01-02T08:00:00Z'),
          clockOutAt: new Date('2026-01-02T12:00:00Z'),
          scheduledStart: null,
          scheduledEnd: null,
        },
      ]);

      const result = await service.laborSummary({
        tenantId: 't1',
        from: new Date('2026-01-01'),
        to: new Date('2026-01-03'),
      });

      expect(result.rows).toHaveLength(1);
      const row = result.rows[0]!;
      expect(row.employeeId).toBe('e1');
      expect(row.employeeName).toBe('Marko Marković');
      expect(row.shiftsCount).toBe(2);
      expect(row.scheduledShiftsCount).toBe(1);
      expect(row.workedMinutes).toBe(495 + 240); // 8h15 + 4h
      expect(row.lateMinutes).toBe(15);
      expect(row.overtimeMinutes).toBe(15); // worked 495 vs scheduled 480
      expect(row.laborCostMinor).toBe(Math.round((495 / 60) * 100) + Math.round((240 / 60) * 100));
      expect(result.coverage).toEqual({ employeesWithKnownRate: 1, employeesWithUnknownRate: 0 });
    });

    it('ne pretvara nepoznatu satnicu u nulti trošak', async () => {
      mockRows([
        {
          employeeId: 'e2',
          firstName: 'Jelena',
          lastName: null,
          hourlyRateMinor: null,
          clockInAt: new Date('2026-01-01T08:00:00Z'),
          clockOutAt: new Date('2026-01-01T12:00:00Z'),
          scheduledStart: null,
          scheduledEnd: null,
        },
      ]);

      const result = await service.laborSummary({
        tenantId: 't1',
        from: new Date('2026-01-01'),
        to: new Date('2026-01-03'),
      });

      expect(result.rows[0]!.laborCostMinor).toBeNull();
      expect(result.coverage).toEqual({ employeesWithKnownRate: 0, employeesWithUnknownRate: 1 });
    });
  });
});
