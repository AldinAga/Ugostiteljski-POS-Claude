import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  AnalyticsExportDto,
  AnalyticsKdsStationOptionsDto,
  CashAnalyticsRangeDto,
  KdsAnalyticsRangeDto,
  isRealCalendarDate,
} from './analytics.dto';

async function validateDto<T extends object>(cls: new () => T, payload: Record<string, unknown>) {
  const instance = plainToInstance(cls, payload, { enableImplicitConversion: true });
  return validate(instance, { whitelist: true, forbidNonWhitelisted: true });
}

// Version (4) i variant (8) nibbles moraju biti validni da bi class-validator's
// IsUUID() (default 'all') prošao — ne bilo koji 32-hex string prolazi.
const LOCATION_ID = '11111111-1111-4111-8111-111111111111';
const EMPLOYEE_ID = '22222222-2222-4222-8222-222222222222';
const STATION_ID = '33333333-3333-4333-8333-333333333333';

describe('isRealCalendarDate', () => {
  it('prihvata realan kalendarski datum', () => {
    expect(isRealCalendarDate('2026-04-02')).toBe(true);
  });

  it('odbija datum koji se prevrće (2026-02-30)', () => {
    expect(isRealCalendarDate('2026-02-30')).toBe(false);
  });

  it('odbija besmislen mesec/dan (2026-99-99) bez bacanja greške', () => {
    // Invalid Date guard mora da prođe pre .toISOString() poziva, koji bi
    // inače bacio grešku na Invalid Date.
    expect(() => isRealCalendarDate('2026-99-99')).not.toThrow();
    expect(isRealCalendarDate('2026-99-99')).toBe(false);
  });
});

describe('CashAnalyticsRangeDto', () => {
  it('prihvata validan opseg od tačno 92 uključiva dana', async () => {
    const errors = await validateDto(CashAnalyticsRangeDto, {
      locationId: LOCATION_ID,
      from: '2026-01-01',
      to: '2026-04-02',
    });
    expect(errors).toHaveLength(0);
  });

  it('odbija opseg od 93 uključiva dana', async () => {
    const errors = await validateDto(CashAnalyticsRangeDto, {
      locationId: LOCATION_ID,
      from: '2026-01-01',
      to: '2026-04-03',
    });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('odbija from > to', async () => {
    const errors = await validateDto(CashAnalyticsRangeDto, {
      locationId: LOCATION_ID,
      from: '2026-04-02',
      to: '2026-01-01',
    });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('odbija nedostajući from', async () => {
    const errors = await validateDto(CashAnalyticsRangeDto, {
      locationId: LOCATION_ID,
      to: '2026-01-01',
    });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('prihvata opcioni employeeId', async () => {
    const errors = await validateDto(CashAnalyticsRangeDto, {
      locationId: LOCATION_ID,
      from: '2026-01-01',
      to: '2026-01-02',
      employeeId: EMPLOYEE_ID,
    });
    expect(errors).toHaveLength(0);
  });
});

describe('KdsAnalyticsRangeDto', () => {
  it('prihvata validan opseg sa opcionim stationId', async () => {
    const errors = await validateDto(KdsAnalyticsRangeDto, {
      locationId: LOCATION_ID,
      from: '2026-01-01',
      to: '2026-01-10',
      stationId: STATION_ID,
    });
    expect(errors).toHaveLength(0);
  });

  it('odbija nerealan kalendarski datum (2026-02-30)', async () => {
    const errors = await validateDto(KdsAnalyticsRangeDto, {
      locationId: LOCATION_ID,
      from: '2026-02-30',
      to: '2026-03-01',
    });
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe('AnalyticsKdsStationOptionsDto', () => {
  it('zahteva validan UUID za locationId', async () => {
    const errors = await validateDto(AnalyticsKdsStationOptionsDto, { locationId: 'not-a-uuid' });
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe('AnalyticsExportDto — required-range provera samo za nove report ključeve', () => {
  it.each(['daily', 'by-item', 'by-employee'])(
    'postojeći report=%s i dalje prihvata odsustvo from/to (nepromenjeno ponašanje)',
    async (report) => {
      const errors = await validateDto(AnalyticsExportDto, { locationId: LOCATION_ID, report });
      expect(errors).toHaveLength(0);
    }
  );

  it.each(['daily', 'by-item', 'by-employee'])(
    'postojeći report=%s prihvata samo from bez to (nepromenjeno ponašanje)',
    async (report) => {
      const errors = await validateDto(AnalyticsExportDto, {
        locationId: LOCATION_ID,
        report,
        from: '2026-01-01',
      });
      expect(errors).toHaveLength(0);
    }
  );

  it.each(['cash-sessions', 'cash-trend', 'kds-performance', 'kds-sla-breach'])(
    'novi report=%s odbija odsustvo from/to',
    async (report) => {
      const errors = await validateDto(AnalyticsExportDto, { locationId: LOCATION_ID, report });
      expect(errors.length).toBeGreaterThan(0);
    }
  );

  it.each(['cash-sessions', 'cash-trend', 'kds-performance', 'kds-sla-breach'])(
    'novi report=%s odbija samo from bez to',
    async (report) => {
      const errors = await validateDto(AnalyticsExportDto, {
        locationId: LOCATION_ID,
        report,
        from: '2026-01-01',
      });
      expect(errors.length).toBeGreaterThan(0);
    }
  );

  it.each(['cash-sessions', 'cash-trend', 'kds-performance', 'kds-sla-breach'])(
    'novi report=%s prihvata validan ograničen opseg',
    async (report) => {
      const errors = await validateDto(AnalyticsExportDto, {
        locationId: LOCATION_ID,
        report,
        from: '2026-01-01',
        to: '2026-01-10',
      });
      expect(errors).toHaveLength(0);
    }
  );

  it('novi report na 93-dnevnom opsegu i dalje pada', async () => {
    const errors = await validateDto(AnalyticsExportDto, {
      locationId: LOCATION_ID,
      report: 'cash-trend',
      from: '2026-01-01',
      to: '2026-04-03',
    });
    expect(errors.length).toBeGreaterThan(0);
  });

  it('prihvata employeeId/stationId kao opciona polja (whitelist ih ne odbacuje)', async () => {
    const errors = await validateDto(AnalyticsExportDto, {
      locationId: LOCATION_ID,
      report: 'cash-sessions',
      from: '2026-01-01',
      to: '2026-01-02',
      employeeId: EMPLOYEE_ID,
      stationId: STATION_ID,
    });
    expect(errors).toHaveLength(0);
  });
});
