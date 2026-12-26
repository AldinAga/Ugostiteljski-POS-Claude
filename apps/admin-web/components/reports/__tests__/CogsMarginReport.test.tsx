import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { CogsMarginReport } from '../CogsMarginReport';
import type { CogsReport, CogsReportRow } from '@/types/cogs';

// Test-only fixtures: production code never carries sample numbers.
const row = (over: Partial<CogsReportRow>): CogsReportRow => {
  const r: CogsReportRow = {
    groupKey: 'k',
    groupLabel: 'Artikal',
    revenueMinor: 10000,
    revenueWithCostMinor: 0,
    cogsNetMinor: 4000,
    marginMinor: null,
    marginPctBps: 6000,
    costStatus: 'costed',
    estimatedShareBps: 0,
    ...over,
  };
  // Server semantics: a fully costed row's known revenue is its revenue; unknown cost has none.
  if (over.revenueWithCostMinor === undefined) {
    r.revenueWithCostMinor = r.cogsNetMinor === null ? 0 : r.revenueMinor;
  }
  if (over.marginMinor === undefined) {
    r.marginMinor = r.cogsNetMinor === null ? null : r.revenueWithCostMinor - r.cogsNetMinor;
  }
  return r;
};

const report = (rows: CogsReportRow[], over: Partial<CogsReport> = {}): CogsReport => ({
  groupBy: 'product',
  currency: 'RSD',
  rows,
  coverageWarning: null,
  refundWriteOffMinor: null,
  refunded: null,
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
              cogsNetMinor: null,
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
            coverageWarning: {
              itemsWithoutCost: 7,
              revenueWithoutCostShareBps: 1250,
              partialRefunds: null,
            },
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

  it('shows partial refunds in their own notice, and no notice when there are none', () => {
    const { rerender } = render(
      <CogsMarginReport
        state={ready(
          report([row({})], {
            coverageWarning: {
              itemsWithoutCost: 0,
              revenueWithoutCostShareBps: 0,
              partialRefunds: { documents: 2, amountMinor: 150000 },
            },
          })
        )}
      />
    );
    const n = screen.getByTestId('cogs-partial-refunds');
    expect(n.textContent).toContain('2 dokumenata');
    expect(n.textContent).toContain('1.500,00');
    rerender(<CogsMarginReport state={ready(report([row({})]))} />);
    expect(screen.queryByTestId('cogs-partial-refunds')).toBeNull();
  });

  it('shows written-off goods apart from the cost card, and hides it when the server sent none', () => {
    const { rerender } = render(
      <CogsMarginReport state={ready(report([row({})], { refundWriteOffMinor: 70000 }))} />
    );
    const card = screen.getByTestId('cogs-card-writeoff');
    expect(card.textContent).toContain('700,00');
    expect(screen.getByTestId('cogs-card-cogs').textContent).not.toContain('700,00');
    rerender(<CogsMarginReport state={ready(report([row({})]))} />);
    expect(screen.queryByTestId('cogs-card-writeoff')).toBeNull();
  });

  it('keeps a mixed row in the main table with its status, margin over the known part', () => {
    render(
      <CogsMarginReport
        state={ready(
          report([
            row({
              groupLabel: 'Mešano',
              revenueMinor: 10000,
              revenueWithCostMinor: 4000,
              cogsNetMinor: 1000,
              costStatus: 'no_recipe',
              marginPctBps: 7500,
            }),
          ])
        )}
      />
    );
    const tr = screen.getByText('Mešano').closest('tr') as HTMLElement;
    expect(within(tr).getByText('nema recepta')).toBeTruthy();
    expect(tr.textContent).toContain('30,00');
    expect(tr.textContent).toContain('75,00 %');
    expect(screen.queryByTestId('cogs-legacy')).toBeNull();
  });

  it('shows a written-off-only group as a red loss with a minus sign and no percent', () => {
    render(
      <CogsMarginReport
        state={ready(
          report([
            row({
              groupLabel: 'Otpis',
              revenueMinor: 0,
              revenueWithCostMinor: 0,
              cogsNetMinor: 400,
              marginMinor: -400,
              marginPctBps: null,
            }),
          ])
        )}
      />
    );
    const tr = screen.getByText('Otpis').closest('tr') as HTMLElement;
    const loss = within(tr).getByTestId('cogs-negative');
    expect(loss.textContent).toContain('-4,00');
    expect(loss.textContent).toContain('gubitak');
    expect(loss.className).toContain('text-red-700');
    expect(loss.className).toContain('dark:text-red-400');
    expect(within(tr).getByTestId('cogs-pct-none').textContent).toContain('nema prihoda');
    expect(tr.textContent).not.toMatch(/100,00 %/);
    // the summary card is red too and carries the minus
    const card = screen.getByTestId('cogs-card-margin');
    expect(card.textContent).toContain('-4,00');
    expect(card.textContent).toContain('gubitak');
  });

  it('shows a restocked-only group as neutral zero, not red', () => {
    render(
      <CogsMarginReport
        state={ready(
          report([
            row({
              groupLabel: 'Vraćeno',
              revenueMinor: 0,
              revenueWithCostMinor: 0,
              cogsNetMinor: 0,
              marginMinor: 0,
              marginPctBps: null,
            }),
          ])
        )}
      />
    );
    const tr = screen.getByText('Vraćeno').closest('tr') as HTMLElement;
    expect(within(tr).queryByTestId('cogs-negative')).toBeNull();
    expect(within(tr).getByTestId('cogs-pct-none').textContent).toContain('nema prihoda');
  });

  it('does not explain a dash percent when the cost itself is unknown', () => {
    render(
      <CogsMarginReport
        state={ready(
          report([
            row({
              groupLabel: 'Nepoznato',
              cogsNetMinor: null,
              marginMinor: null,
              marginPctBps: null,
              costStatus: 'no_recipe',
            }),
          ])
        )}
      />
    );
    const tr = screen.getByText('Nepoznato').closest('tr') as HTMLElement;
    expect(within(tr).getByTestId('cogs-pct-none').textContent).toBe('—');
  });

  it('shows the refunded block apart from revenue, and hides it when there is none', () => {
    const { rerender } = render(
      <CogsMarginReport
        state={ready(report([row({})], { refunded: { items: 3, revenueMinor: 120000 } }))}
      />
    );
    const n = screen.getByTestId('cogs-refunded');
    expect(n.textContent).toContain('3 stavki');
    expect(n.textContent).toContain('1.200,00');
    expect(screen.getByTestId('cogs-card-revenue').textContent).not.toContain('1.200,00');
    rerender(
      <CogsMarginReport
        state={ready(report([row({})], { refunded: { items: 0, revenueMinor: 0 } }))}
      />
    );
    expect(screen.queryByTestId('cogs-refunded')).toBeNull();
    rerender(<CogsMarginReport state={ready(report([row({})]))} />);
    expect(screen.queryByTestId('cogs-refunded')).toBeNull();
  });

  it('presents the write-off as already included and does not subtract it again', () => {
    render(<CogsMarginReport state={ready(report([row({})], { refundWriteOffMinor: 70000 }))} />);
    expect(screen.getByTestId('cogs-card-writeoff').textContent).toContain('već uračunato');
    // 100,00 revenue, 40,00 cost, 60,00 margin: untouched by the 700,00 write-off
    expect(screen.getByTestId('cogs-card-margin').textContent).toContain('60,00');
    expect(screen.getByTestId('cogs-card-margin').textContent).not.toContain('-');
    expect(screen.getByTestId('cogs-card-cogs').textContent).toContain('40,00');
  });

  it('shows the error message it is given', () => {
    render(<CogsMarginReport state={{ status: 'error', message: 'Nemaš dozvolu.' }} />);
    expect(screen.getByRole('alert').textContent).toBe('Nemaš dozvolu.');
  });
});
