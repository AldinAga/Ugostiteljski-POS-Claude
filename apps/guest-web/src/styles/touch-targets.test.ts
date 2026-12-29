import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(__dirname, 'index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const TOUCH_MIN = 48; // --touch-target-min

/** Effective px of `prop` for the LAST top-level rule whose selector list contains `selector`. */
function px(selector: string, props: string[]): number | undefined {
  let found: number | undefined;
  for (const m of css.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    if (!m[1].split(',').some((s) => s.trim() === selector)) continue;
    for (const prop of props) {
      const d = new RegExp(`(?:^|;|\\s)${prop}:\\s*([^;]+);`).exec(m[2]);
      if (!d) continue;
      const v = d[1].trim();
      if (v === 'var(--touch-target-min)') found = TOUCH_MIN;
      else if (v.endsWith('rem')) found = parseFloat(v) * 16;
      else if (v.endsWith('px')) found = parseFloat(v);
    }
  }
  return found;
}

// Every control a guest taps must be at least 48 px in both directions (project rule, WCAG 2.5.5).
const CONTROLS: Array<[string, string[], string[]]> = [
  ['.product-card-stepper button', ['width', 'min-width'], ['height', 'min-height']],
  ['.quantity-step-button', ['width', 'min-width'], ['height', 'min-height']],
  ['.lang-switcher-btn', ['min-width', 'width'], ['min-height', 'height']],
  ['.guest-cart-item-note', [], ['min-height', 'height']],
  ['.option-chip', [], ['min-height', 'height']],
  ['.allergen-filter-chip', [], ['min-height', 'height']],
  ['.guest-submit-button', [], ['min-height', 'height']],
  ['.guest-request-button', [], ['min-height', 'height']],
  ['.back-to-top', ['width', 'min-width'], ['height', 'min-height']],
  ['.banner-dismiss', [], ['min-height', 'height']],
];

// The loading placeholder must stop animating for guests who prefer reduced motion.
describe('menu skeleton', () => {
  it('disables its shimmer under prefers-reduced-motion', () => {
    expect(css).toMatch(
      /prefers-reduced-motion: reduce\)\s*\{\s*\.product-card-skeleton\s*\{\s*animation:\s*none/
    );
  });
});

describe('touch targets', () => {
  it.each(CONTROLS)('%s is at least 48 px', (selector, w, h) => {
    if (w.length) expect(px(selector, w), `${selector} width`).toBeGreaterThanOrEqual(TOUCH_MIN);
    expect(px(selector, h), `${selector} height`).toBeGreaterThanOrEqual(TOUCH_MIN);
  });
});

// axe color-contrast: the dismiss button sits on the red-tinted error banner, where the accent
// text colour measured 4.23:1 (< 4.5). It must use the primary text colour, which passes in both themes.
describe('error banner dismiss button', () => {
  it('uses the primary text colour, not the accent text colour', () => {
    const rule = /\.banner-dismiss\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toMatch(/color:\s*var\(--color-text-primary\)/);
  });
});
