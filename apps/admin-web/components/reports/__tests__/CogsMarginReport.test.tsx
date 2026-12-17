import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { CogsMarginReport } from '../CogsMarginReport';
import { useCogsReport } from '@/hooks/useMarginReport';
import type { CogsReport, CogsReportRow } from '@/types/cogs';

// Test-only fixtures: production code never carries sample numbers.
const row = (over: Partial<CogsReportRow>): CogsReportRow => ({
  groupKey: 'k',
  groupLabel: 'Artikl',
  revenueMinor: 10000,
  cogsNetMinor: 4000,
  marginMinor: 6000,
  marginPctBps: 6000,
  costStatus: 'costed',
  estimatedShareBps: 0,
  ...over,
});

const report = (rows: CogsReportRow[], over: Partial<CogsReport> = {}): CogsReport => ({
  groupBy: 'product',
  currency: 'RSD',
  rows,
  coverage: {},
  coverageWarning: null,
  ...over,
});

const ready = (r: CogsReport) => ({ status: 'ready' as const, report: r });

describe('CogsMarginReport', () => {
  it('shows unknown cost as text and never as zero', () => {
    render(
      <CogsMarginReport
        state={ready(
          report([
            row({
              groupKey: 'a',
              groupLabel: 'Bez recepta',
              revenueMinor: 77700,
              cogsNetMinor: null,
              marginMinor: null,
              marginPctBps: null,
              costStatus: 'no_recipe',
            }),
          ])
        )}
      />
    );
    const tr = screen.getByText('Bez recepta').closest('tr') as HTMLElement;
    expect(within(tr).getByText('nepoznat trošak, unesi recept')).toBeTruthy();
    expect(tr.textContent).not.toMatch(/0,00/);
  });

  it('marks estimated cost with a "procena" badge and the estimate share', () => {
    render(
      <CogsMarginReport
        state={ready(
          report([row({ groupLabel: 'Pivo', costStatus: 'estimated', estimatedShareBps: 2500 })])
        )}
      />
    );
    const tr = screen.getByText('Pivo').closest('tr') as HTMLElement;
    expect(within(tr).getByText(/^procena 25,00 %$/)).toBeTruthy();
  });

  it('does not badge a fully costed row as an estimate', () => {
    render(<CogsMarginReport state={ready(report([row({ groupLabel: 'Kafa' })]))} />);
    const tr = screen.getByText('Kafa').closest('tr') as HTMLElement;
    expect(within(tr).queryByText(/procena/)).toBeNull();
  });

  it('shows legacy rows in their own labelled section, outside the totals', () => {
    render(
      <CogsMarginReport
        state={ready(
          report([
            row({ groupLabel: 'Snimljen', revenueMinor: 10000, cogsNetMinor: 4000 }),
            row({
              groupKey: 'l',
              groupLabel: 'Stari artikl',
              revenueMinor: 500000,
              cogsNetMinor: 100000,
              marginMinor: 400000,
              costStatus: 'legacy',
            }),
          ])
        )}
      />
    );
    const legacy = screen.getByTestId('cogs-legacy');
    expect(within(legacy).getByText('Stari artikl')).toBeTruthy();
    expect(within(legacy).getByText('Stari obračun (standardna cena)')).toBeTruthy();
    // the snapshot table must not contain the legacy row
    expect(
      screen.getByRole('table', { name: 'Marža sa snimljenim troškom' }).textContent
    ).not.toContain('Stari artikl');
    // totals count only the snapshot row (100,00 revenue), not the 5.000,00 legacy revenue
    expect(screen.getByTestId('cogs-card-revenue').textContent).toContain('100,00');
    expect(screen.getByTestId('cogs-card-revenue').textContent).not.toContain('5.000,00');
  });

  it('renders the coverage warning as a status region', () => {
    render(
      <CogsMarginReport
        state={ready(
          report([row({})], {
            coverageWarning: { itemsWithoutCost: 7, revenueWithoutCostShareBps: 1250 },
          })
        )}
      />
    );
    const warning = screen.getByRole('status');
    expect(warning.textContent).toContain('7 stavki');
    expect(warning.textContent).toContain('12,50 %');
  });

  it('shows no margin percentage when nothing has a known cost (no division by zero)', () => {
    render(
      <CogsMarginReport
        state={ready(
          report([
            row({
              cogsNetMinor: null,
              marginMinor: null,
              marginPctBps: null,
              costStatus: 'no_recipe',
            }),
          ])
        )}
      />
    );
    const card = screen.getByTestId('cogs-card-margin');
    expect(card.textContent).not.toMatch(/NaN|Infinity/);
    expect(card.textContent).toContain('—');
  });

  it('shows the revenue-weighted estimate share in its card', () => {
    render(
      <CogsMarginReport
        state={ready(
          report([
            row({ groupKey: 'a', revenueMinor: 90000, estimatedShareBps: 1000 }),
            row({
              groupKey: 'b',
              revenueMinor: 10000,
              estimatedShareBps: 9000,
              costStatus: 'estimated',
            }),
          ])
        )}
      />
    );
    expect(screen.getByTestId('cogs-card-estimated').textContent).toContain('18,00 %');
  });

  it('shows an empty state for a report with no rows', () => {
    render(<CogsMarginReport state={ready(report([]))} />);
    expect(screen.getByText(/Nema zatvorenih računa/)).toBeTruthy();
    expect(screen.queryByTestId('cogs-card-revenue')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('shows "unavailable" with no figures while the endpoint does not exist', () => {
    const { container } = render(
      <CogsMarginReport
        state={useCogsReport({
          locationId: 'l',
          from: '2026-01-01',
          to: '2026-01-02',
          groupBy: 'product',
        })}
      />
    );
    expect(screen.getByRole('status').textContent).toContain('još nije dostupan');
    expect(container.querySelector('table')).toBeNull();
    expect(container.textContent).not.toMatch(/\d/);
  });
});
