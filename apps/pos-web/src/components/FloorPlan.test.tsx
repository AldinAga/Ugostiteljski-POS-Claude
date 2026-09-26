import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { FloorPlan } from './FloorPlan';
import type { VenueTable } from '@/stores';

const table = (id: string, number: number): VenueTable => ({
  id,
  areaId: 'a',
  number,
  name: null,
  capacity: 4,
  status: 'occupied',
  position: { x: number * 10, y: 0 },
  isActive: true,
});

describe('FloorPlan guest-request badge', () => {
  it('renders a labelled badge button only on tables with open requests', () => {
    const html = renderToStaticMarkup(
      <FloorPlan
        tables={[table('t4', 4), table('t5', 5)]}
        onSelect={() => undefined}
        requestTypesByTable={{ t4: ['request_bill', 'call_waiter'] }}
        onRequestsTap={() => undefined}
      />
    );
    expect(html.match(/class="floor-table-request"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="Sto 4: traži račun, poziva konobara"');
    // The badge is its own button, so it stays tappable on an occupied (disabled) table.
    expect(html).toMatch(/<button type="button" class="floor-table-request"[^>]*>/);
    expect(html).not.toMatch(/class="floor-table-request"[^>]*disabled/);
  });

  it('renders no badge when there are no requests', () => {
    const html = renderToStaticMarkup(
      <FloorPlan tables={[table('t4', 4)]} onSelect={() => undefined} />
    );
    expect(html).not.toContain('floor-table-request');
  });
});
