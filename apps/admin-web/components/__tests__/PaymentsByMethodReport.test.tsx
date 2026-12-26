import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { PaymentsByMethodReport } from '../reports/PaymentsByMethodReport';

// Shape of GET /analytics/payments/by-method rows (AnalyticsService.paymentsByMethod).
const rows = [
  { methodType: 'cash', paymentCount: 12, amountMinor: 123400 },
  { methodType: 'card', paymentCount: 5, amountMinor: 50000 },
];

describe('PaymentsByMethodReport', () => {
  it('renders one row per method with Serbian labels and „1.234,00 din.“ amounts', () => {
    const html = renderToStaticMarkup(<PaymentsByMethodReport rows={rows} currency="RSD" />);
    expect(html).toContain('Gotovina');
    expect(html).toContain('Kartica');
    expect(html).toContain('1.234,00 din.');
    expect(html).toContain('500,00 din.');
    // Payment counts sit in the table, next to the amounts.
    expect(html).toContain('>12<');
    expect(html).toContain('>5<');
  });

  it('shows the grand total and each method share of it', () => {
    const html = renderToStaticMarkup(<PaymentsByMethodReport rows={rows} currency="RSD" />);
    // 123400 + 50000 = 173400
    expect(html).toContain('1.734,00 din.');
    // 123400 / 173400 = 71,2 %, 50000 / 173400 = 28,8 %
    expect(html).toContain('71,2%');
    expect(html).toContain('28,8%');
  });

  it('keeps a method the app does not know by its raw key', () => {
    const html = renderToStaticMarkup(
      <PaymentsByMethodReport
        rows={[...rows, { methodType: 'voucher', paymentCount: 1, amountMinor: 1000 }]}
        currency="RSD"
      />
    );
    expect(html).toContain('voucher');
    expect(html).toContain('10,00 din.');
    // The unknown method counts toward the grand total: 173400 + 1000.
    expect(html).toContain('1.744,00 din.');
  });

  it('states that reversals are excluded and shows an empty state without rows', () => {
    const html = renderToStaticMarkup(<PaymentsByMethodReport rows={[]} currency="RSD" />);
    expect(html).toContain('Nema naplata za odabrani period.');
    expect(html).not.toContain('<table');
    const withRows = renderToStaticMarkup(<PaymentsByMethodReport rows={rows} currency="RSD" />);
    expect(withRows).toContain('stornirane uplate nisu uračunate');
  });

  it('shows Gotovina and Kartica tiles even when one of them has no payments', () => {
    const html = renderToStaticMarkup(
      <PaymentsByMethodReport
        rows={[{ methodType: 'cash', paymentCount: 2, amountMinor: 2000 }]}
        currency="RSD"
      />
    );
    // The card tile reads 0,00 din. instead of disappearing from the summary.
    expect(html).toContain('0,00 din.');
    expect(html).toContain('data-testid="tile-card"');
    expect(html).toContain('data-testid="tile-cash"');
  });
});
