import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import {
  CashVarianceTrendChart,
  DailyRevenueChart,
  MarginTopChart,
} from '@/components/reports/ReportCharts';

describe('ReportCharts', () => {
  it('renders nothing for empty data (no fake numbers)', () => {
    const a = render(<DailyRevenueChart rows={[]} />);
    const b = render(<MarginTopChart rows={[]} />);
    const c = render(<CashVarianceTrendChart rows={[]} />);
    expect(a.container.innerHTML).toBe('');
    expect(b.container.innerHTML).toBe('');
    expect(c.container.innerHTML).toBe('');
  });

  it('daily chart exposes a text alternative with the total', () => {
    const row = (d: string, g: number) => ({
      businessDate: d,
      orderCount: 1,
      grossRevenueMinor: g,
      taxMinor: 0,
      discountMinor: 0,
      tipMinor: 0,
    });
    render(<DailyRevenueChart rows={[row('2026-09-01', 100000), row('2026-09-02', 50000)]} />);
    expect(screen.getByRole('img').getAttribute('aria-label')).toContain('ukupno 1.500,00');
  });

  it('margin chart keeps the top 10 and says how many items had unknown cost', () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({
      productId: `p${i}`,
      productName: `Artikal ${i}`,
      quantitySold: 1,
      revenueMinor: 1000,
      cogsMinor: 100,
      marginMinor: 100 * (i + 1),
    }));
    rows.push({
      productId: 'x',
      productName: 'Bez troška',
      quantitySold: 1,
      revenueMinor: 1,
      cogsMinor: null as unknown as number,
      marginMinor: null as unknown as number,
    });
    render(<MarginTopChart rows={rows} />);
    const label = screen.getByRole('img').getAttribute('aria-label') ?? '';
    expect(label.split(';').length).toBe(10);
    expect(label).toContain('Artikal 11 +12,00');
    expect(label).not.toContain('Artikal 0 ');
    expect(screen.getByText(/1 artikala nije prikazano/)).toBeTruthy();
  });

  it('cash trend carries the sign in text, not only colour', () => {
    render(
      <CashVarianceTrendChart
        rows={[
          { date: '2026-09-01', sessionCount: 1, totalVarianceMinor: -500, avgVarianceMinor: -500 },
          { date: '2026-09-02', sessionCount: 1, totalVarianceMinor: 250, avgVarianceMinor: 250 },
        ]}
      />
    );
    const label = screen.getByRole('img').getAttribute('aria-label') ?? '';
    expect(label).toContain('-5,00');
    expect(label).toContain('+2,50');
  });
});
