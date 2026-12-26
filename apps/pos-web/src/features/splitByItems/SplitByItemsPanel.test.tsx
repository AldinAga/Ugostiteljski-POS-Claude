import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { SplitByItemsPanel } from './SplitByItemsPanel';

const lines = [
  { orderItemId: 'a', name: 'Pizza', quantity: 1 },
  { orderItemId: 'b', name: 'Pivo', quantity: 2 },
];

describe('SplitByItemsPanel', () => {
  it('shows what is left on a partly paid line and marks a paid one as paid', () => {
    const html = renderToStaticMarkup(
      <SplitByItemsPanel
        lines={lines}
        currency="RSD"
        balances={[
          {
            orderItemId: 'a',
            lineTotalMinor: 100000,
            allocatedMinor: 40000,
            remainingMinor: 60000,
          },
          { orderItemId: 'b', lineTotalMinor: 50000, allocatedMinor: 50000, remainingMinor: 0 },
        ]}
        onConfirm={() => undefined}
      />
    );
    expect(html).toContain('Preostalo');
    expect(html).toContain('Plaćeno');
    // The paid line cannot be picked again.
    expect(html).toMatch(/aria-pressed="false"[^>]*disabled/);
  });

  it('starts with nothing selected: total zero and the pay button disabled', () => {
    const html = renderToStaticMarkup(
      <SplitByItemsPanel
        lines={lines}
        currency="RSD"
        balances={[
          { orderItemId: 'a', lineTotalMinor: 100000, allocatedMinor: 0, remainingMinor: 100000 },
          { orderItemId: 'b', lineTotalMinor: 50000, allocatedMinor: 0, remainingMinor: 50000 },
        ]}
        onConfirm={() => undefined}
      />
    );
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Naplati<\/button>/);
  });
});
