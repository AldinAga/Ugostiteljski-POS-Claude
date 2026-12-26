import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { FloorPlan } from './FloorPlan';
import type { VenueTable } from '@/stores';

// Staff text follows the device language; pin Serbian so these assertions are deterministic.
Object.defineProperty(navigator, 'language', { value: 'sr-RS', configurable: true });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
    // The badge is its own button, separate from the table's own (which opens the bill).
    expect(html).toMatch(/<button type="button" class="floor-table-request"[^>]*>/);
    expect(html).not.toMatch(/class="floor-table-request"[^>]*disabled/);
  });

  it('keeps the table itself tappable when it is occupied', () => {
    const html = renderToStaticMarkup(
      <FloorPlan tables={[table('t4', 4)]} onSelect={() => undefined} />
    );
    expect(html).not.toMatch(/class="floor-table [^"]*"[^>]*disabled/);
  });

  it('renders no badge when there are no requests', () => {
    const html = renderToStaticMarkup(
      <FloorPlan tables={[table('t4', 4)]} onSelect={() => undefined} />
    );
    expect(html).not.toContain('floor-table-request');
  });
});

describe('FloorPlan default tappability', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('lets a free table be seated and an occupied one be reopened; nothing else', () => {
    const statuses: VenueTable['status'][] = [
      'available',
      'occupied',
      'reserved',
      'cleaning',
      'maintenance',
      'closed',
    ];
    const tables = statuses.map((status, i) => ({ ...table(`t${i + 1}`, i + 1), status }));
    const onSelect = vi.fn();
    act(() => root.render(<FloorPlan tables={tables} onSelect={onSelect} />));

    for (const button of host.querySelectorAll<HTMLButtonElement>('button.floor-table')) {
      act(() => button.click());
    }

    expect(onSelect.mock.calls.map(([t]) => t.status)).toEqual(['available', 'occupied']);
  });
});
