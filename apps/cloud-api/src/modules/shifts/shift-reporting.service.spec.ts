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
});
