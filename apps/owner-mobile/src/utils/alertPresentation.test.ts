import { describe, expect, it } from 'vitest';
import { alertBody, eventMeta } from './alertPresentation';

describe('eventMeta', () => {
  it('maps engine codes to Serbian labels and icons', () => {
    expect(eventMeta('cash.difference_above_limit')).toEqual({
      label: 'Razlika u kasi',
      icon: 'cash-outline',
    });
    expect(eventMeta('sales.daily_summary').label).toBe('Dnevni promet');
    expect(eventMeta('guest.request_created').label).toBe('Zahtev gosta');
    expect(eventMeta('kds.ticket_critical').label).toBe('Kritično kašnjenje u kuhinji');
  });

  it('never shows a raw code for an unknown event', () => {
    const meta = eventMeta('something.new_from_server');
    expect(meta.label).toBe('Obaveštenje');
    expect(meta.label).not.toContain('.');
  });
});

describe('alertBody', () => {
  it('rebuilds the cash difference body from payload minor units', () => {
    const body = alertBody({
      eventType: 'cash.difference_above_limit',
      body: 'Prebrojano 1985000, očekivano 2100000 — razlika -115000.',
      payload: { closingCountMinor: 1985000, expectedCashMinor: 2100000, varianceMinor: -115000 },
    });
    expect(body).toBe('Manjak 1.150,00 RSD. Prebrojano 19.850,00 RSD, očekivano 21.000,00 RSD.');
  });

  it('calls a positive variance a surplus', () => {
    const body = alertBody({
      eventType: 'cash.difference_above_limit',
      body: null,
      payload: { closingCountMinor: 2150000, expectedCashMinor: 2100000, varianceMinor: 50000 },
    });
    expect(body).toMatch(/^Višak 500,00 RSD\./);
  });

  it('formats the daily summary revenue (major units) and pluralises orders', () => {
    const body = alertBody({
      eventType: 'sales.daily_summary',
      body: 'Promet 2026-09-28: 12345 RSD, 3 porudžbina',
      payload: { revenue: 12345, orders: 3 },
    });
    expect(body).toBe('Promet: 12.345,00 RSD · 3 porudžbine');
  });

  it('prefers revenueMinor (integer minor units) over the legacy major-unit revenue field', () => {
    const body = alertBody({
      eventType: 'sales.daily_summary',
      body: 'Promet 2026-09-28: 12345 RSD, 3 porudžbina',
      // revenueMinor is authoritative; a stale/mismatched `revenue` must not
      // be used when it is present.
      payload: { revenue: 999, revenueMinor: 1234500, orders: 3 },
    });
    expect(body).toBe('Promet: 12.345,00 RSD · 3 porudžbine');
  });

  it('keeps the server body when the payload lacks the numbers', () => {
    expect(
      alertBody({ eventType: 'guest.request_created', body: 'Zahtev gosta: Sto 4', payload: {} })
    ).toBe('Zahtev gosta: Sto 4');
    expect(alertBody({ eventType: 'cash.difference_above_limit', body: 'x', payload: null })).toBe(
      'x'
    );
  });
});
