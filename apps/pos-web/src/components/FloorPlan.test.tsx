import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { FloorPlan } from './FloorPlan';
import type { VenueTable } from '@/stores';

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

// ---------------------------------------------------------------------------
// Per-table size and always-visible name (owner request: every table has a
// custom name and a changeable size).
// ---------------------------------------------------------------------------

/** The scale factors FloorPlan puts on a table's wrapper. */
function scaleOf(html: string, id: string): { sx: number; sy: number } | null {
  const wrap = html.match(
    new RegExp(`<div class="floor-table-wrap[^"]*"[^>]*data-table-id="${id}"[^>]*>`)
  );
  if (!wrap) throw new Error(`wrapper for ${id} not rendered`);
  const sx = wrap[0].match(/--table-sx:([0-9.]+)/);
  const sy = wrap[0].match(/--table-sy:([0-9.]+)/);
  return sx && sy ? { sx: Number(sx[1]), sy: Number(sy[1]) } : null;
}

const render = (tables: VenueTable[]) =>
  renderToStaticMarkup(<FloorPlan tables={tables} onSelect={() => undefined} />);

describe('FloorPlan per-table size', () => {
  it('renders a table with settings.size larger than the default', () => {
    const big = {
      ...table('big', 1),
      settings: { shape: 'square' as const, size: { w: 168, h: 168 } },
    };
    expect(scaleOf(render([big]), 'big')).toEqual({ sx: 2, sy: 2 });
  });

  it('renders a table with a smaller settings.size smaller than the default', () => {
    const small = {
      ...table('small', 1),
      settings: { shape: 'rectangle' as const, size: { w: 64, h: 32 } },
    };
    expect(scaleOf(render([small]), 'small')).toEqual({ sx: 0.5, sy: 0.5 });
  });

  it('scales a rectangle in each direction on its own', () => {
    const wide = {
      ...table('wide', 1),
      settings: { shape: 'rectangle' as const, size: { w: 256, h: 64 } },
    };
    expect(scaleOf(render([wide]), 'wide')).toEqual({ sx: 2, sy: 1 });
  });

  it('renders the default (factor 1) when settings.size is missing, for every shape', () => {
    for (const shape of ['round', 'square', 'rectangle'] as const) {
      const t = { ...table(shape, 1), settings: { shape } };
      expect(scaleOf(render([t]), shape)).toEqual({ sx: 1, sy: 1 });
    }
    expect(scaleOf(render([table('none', 1)]), 'none')).toEqual({ sx: 1, sy: 1 });
  });

  it('falls back to the default for a malformed size instead of rendering NaN', () => {
    const bad = {
      ...table('bad', 1),
      settings: {
        shape: 'round' as const,
        size: { w: 'x', h: null },
      } as unknown as VenueTable['settings'],
    };
    expect(scaleOf(render([bad]), 'bad')).toEqual({ sx: 1, sy: 1 });
  });

  it('keeps proportions between tables: the bigger table has the bigger factor', () => {
    const a = { ...table('a', 1), settings: { shape: 'round' as const, size: { w: 126, h: 126 } } };
    const b = { ...table('b', 2), settings: { shape: 'round' as const, size: { w: 42, h: 42 } } };
    const html = render([a, b]);
    expect(scaleOf(html, 'a')!.sx / scaleOf(html, 'b')!.sx).toBe(3);
  });
});

describe('FloorPlan table name label', () => {
  it('carries the full name in a title attribute', () => {
    const html = render([{ ...table('n', 7), name: 'Terasa kod fontane' }]);
    expect(html).toContain(
      '<span class="floor-table-label" title="Terasa kod fontane">Terasa kod fontane</span>'
    );
  });

  it('titles the Sto N fallback too when there is no name', () => {
    const html = render([{ ...table('n', 7), name: null }]);
    expect(html).toContain('<span class="floor-table-label" title="Sto 7">Sto 7</span>');
  });

  it('does not hide the label from the markup', () => {
    const html = render([{ ...table('n', 7), name: 'Bašta' }]);
    const label = html.match(/<span class="floor-table-label"[^>]*>/)![0];
    expect(label).not.toMatch(/hidden|display/);
  });

  it('gives a lone table the widest label room and a crowded row a narrow one', () => {
    expect(render([table('l', 1)])).toMatch(/--label-room:40/);
    const crowded = render([
      { ...table('c1', 1), position: { x: 0, y: 0 } },
      { ...table('c2', 2), position: { x: 10, y: 0 } },
      { ...table('c3', 3), position: { x: 1000, y: 0 } },
    ]);
    const room = (id: string) =>
      Number(crowded.match(new RegExp(`data-table-id="${id}"[^>]*--label-room:([0-9.]+)`))![1]);
    // c1 and c2 are neighbours in one row; c3 has the whole other side to itself.
    expect(room('c1')).toBeLessThan(room('c3'));
    expect(room('c1')).toBeLessThan(40);
  });
});

describe('guest-request badge stays on the table, not on its name', () => {
  // jsdom has no layout, so the geometry itself is proved in the Playwright tier
  // (e2e/tests/floor-plan-badge.spec.ts). What can be proved here is the structure that makes
  // the geometry right: the badge shares a box with the table button, and the name is outside
  // that box, so a long name has no way to widen what the badge is anchored to.
  const longNamed = {
    ...table('t9', 9),
    name: 'Veliki sto kod prozora na terasi',
  };
  const markup = () =>
    renderToStaticMarkup(
      <FloorPlan
        tables={[longNamed]}
        onSelect={() => undefined}
        requestTypesByTable={{ t9: ['call_waiter'] }}
        onRequestsTap={() => undefined}
      />
    );

  it('puts the table button and the badge in the same table-sized box', () => {
    const box = markup().match(
      /<div class="floor-table-box">([\s\S]*?)<\/div><span class="floor-table-label"/
    );
    expect(box, 'box closes right before the label').not.toBeNull();
    expect(box![1]).toContain('class="floor-table floor-table--');
    expect(box![1]).toContain('class="floor-table-request"');
    expect(box![1]).not.toContain('floor-table-label');
  });

  it('keeps the name out of the box, as a sibling after it', () => {
    const html = markup();
    expect(html.indexOf('floor-table-box')).toBeLessThan(html.indexOf('floor-table-label'));
    expect(html).toMatch(/<\/div><span class="floor-table-label"/);
  });

  it('takes the label out of flow and gives the box the exact table size in CSS', () => {
    const css = readFileSync(path.resolve(__dirname, '../styles/index.css'), 'utf8');
    const body = (sel: string) =>
      css.match(new RegExp(`\\n${sel.replace('.', '\\.')} \\{([^}]*)\\}`))![1];
    expect(body('.floor-table-label')).toMatch(/position:\s*absolute/);
    expect(body('.floor-table-label')).toMatch(/left:\s*50%/);
    expect(body('.floor-table-label')).toMatch(/translateX\(-50%\)/);
    expect(body('.floor-table-box')).toMatch(/position:\s*relative/);
    expect(body('.floor-table-box')).toMatch(/width:\s*var\(--floor-table-w\)/);
    expect(body('.floor-table-box')).toMatch(/height:\s*var\(--floor-table-h\)/);
    // The wrap must not size itself to its widest child again.
    expect(body('.floor-table-wrap')).not.toMatch(/display:\s*flex/);
  });

  it('caps the label room by the distance to the plan edge', () => {
    // Two tables: the left one lands at the 14% padding line, so 2 * 14 = 28% at most.
    const html = render([
      { ...table('l', 1), position: { x: 0, y: 0 } },
      { ...table('r', 2), position: { x: 1000, y: 1000 } },
    ]);
    const room = (id: string) =>
      Number(html.match(new RegExp(`data-table-id="${id}"[^>]*--label-room:([0-9.]+)`))![1]);
    expect(room('l')).toBe(28);
    expect(room('r')).toBe(28);
  });
});

describe('floor plan label CSS', () => {
  const css = readFileSync(path.resolve(__dirname, '../styles/index.css'), 'utf8');
  const rulesFor = (selector: string) =>
    [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
      .map((m) => ({ selector: m[1].trim(), body: m[2] }))
      .filter((r) => r.selector.split(',').some((s) => s.trim().endsWith(selector)));

  it('never hides the table label with display:none / visibility / zero opacity', () => {
    const rules = rulesFor('.floor-table-label');
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) {
      expect(rule.body, rule.selector).not.toMatch(
        /display:\s*none|visibility:\s*hidden|opacity:\s*0\s*;/
      );
    }
  });

  it('lets the label use at least the table width instead of a fixed 110px cap', () => {
    const base = rulesFor('.floor-table-label').find((r) => r.body.includes('text-overflow'))!;
    expect(base.body).not.toMatch(/max-width:\s*110px/);
    expect(base.body).toMatch(/max-width:[^;]*--floor-table-w/);
  });

  it('leaves bottom room under the plan for the name of the lowest row', () => {
    const plan = rulesFor('.floor-plan').find((r) => r.body.includes('aspect-ratio'))!;
    expect(plan.body).toMatch(
      /margin-bottom:[^;]*--font-size-xs[^;]*--spacing-xs|margin-bottom:[^;]*--spacing-xs[^;]*--font-size-xs/
    );
  });

  it('keeps the tap target at 48px minimum', () => {
    expect(css).toMatch(/--floor-table-w:\s*max\(48px/);
    expect(css).toMatch(/--floor-table-h:\s*max\(48px/);
  });
});
