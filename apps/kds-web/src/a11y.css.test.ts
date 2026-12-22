import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

// Read from disk: vitest's CSS handling blanks `?raw` css imports.
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const indexCss = read('./index.css');
const orderCardCss = read('./components/OrderCard.module.css');
const settingsCss = read('./routes/Settings.module.css');
const loginCss = read('./routes/Login.module.css');
const footerCss = read('./components/Footer.module.css');
const stationCss = read('./routes/Station.module.css');
const dashboardCss = read('./routes/Dashboard.module.css');
const backToTopCss = read('./components/BackToTop.module.css');
const pinCss = read('./components/ManagerPinDialog.module.css');

type Rgba = [number, number, number, number];

function block(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`);
  if (start < 0) throw new Error(`selector not found: ${selector}`);
  return css.slice(start, css.indexOf('}', start));
}

function tokens(css: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of css.matchAll(/(--color-[\w-]+):\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim();
  return out;
}

function parse(v: string): Rgba {
  const hex = v.match(/^#([0-9a-f]{6})$/i);
  if (hex) {
    const n = parseInt(hex[1]!, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255, 1];
  }
  const rgba = v.match(/^rgba\((\d+),\s*(\d+),\s*(\d+),\s*([\d.]+)\)$/);
  if (rgba) return [Number(rgba[1]), Number(rgba[2]), Number(rgba[3]), Number(rgba[4])];
  throw new Error(`unsupported colour: ${v}`);
}

function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top[3];
  return [0, 1, 2].map((i) => top[i]! * a + bottom[i]! * (1 - a)).concat(1) as Rgba;
}

function luminance([r, g, b]: Rgba): number {
  const f = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

export function contrast(fg: Rgba, bg: Rgba): number {
  const [hi, lo] = [luminance(fg), luminance(bg)].sort((a, b) => b - a);
  return (hi! + 0.05) / (lo! + 0.05);
}

const base = tokens(block(indexCss, ':root'));
const themes: Record<string, Record<string, string>> = {
  default: base,
  'high-contrast': { ...base, ...tokens(block(indexCss, '.kds-high-contrast')) },
};

// [text token, background token, optional tint token painted over --color-bg-secondary]
const PAIRS: Array<[string, string, string?]> = [
  ['--color-text-primary', '--color-bg-card'],
  ['--color-text-secondary', '--color-bg-card'],
  ['--color-text-muted', '--color-bg-card'],
  ['--color-text-primary', '--color-bg-highlight'],
  ['--color-text-secondary', '--color-bg-highlight'],
  ['--color-text-muted', '--color-bg-highlight'],
  ['--color-text-secondary', '--color-pending-row'],
  ['--color-text-secondary', '--color-urgent-row'],
  ['--color-text-primary', '--color-pending-row'],
  ['--color-text-primary', '--color-urgent-row'],
  ['--color-pending', '--color-bg-highlight'],
  ['--color-pending', '--color-pending-row'],
  ['--color-pending', '--color-urgent-row'],
  ['--color-pending', '--color-bg-card'],
  ['--color-ready', '--color-bg-card'],
  ['--color-accent', '--color-bg-card'],
  // Ticket header, tinted by state (SLA colours).
  ['--color-text-primary', '--color-bg-secondary', '--color-info-soft'],
  ['--color-text-primary', '--color-bg-secondary', '--color-pending-soft'],
  ['--color-text-primary', '--color-bg-secondary', '--color-urgent-soft'],
  ['--color-info', '--color-bg-secondary', '--color-info-soft'],
  ['--color-pending', '--color-bg-secondary', '--color-pending-soft'],
  ['--color-urgent', '--color-bg-secondary', '--color-urgent-soft'],
  ['--color-ready', '--color-bg-secondary', '--color-ready-soft'], // station status pill
  ['--color-urgent', '--color-bg-card', '--color-urgent-soft'], // .lateBadge
  ['--color-accent', '--color-bg-secondary', '--color-info-soft'], // table name
  // Dark text on filled status badges and the primary button.
  ['--color-on-status', '--color-pending'],
  ['--color-on-status', '--color-urgent'],
  ['--color-on-status', '--color-ready'],
  ['--color-on-accent', '--color-accent-fill'],
];

describe('WCAG AA contrast of ticket text in every SLA colour', () => {
  for (const [theme, t] of Object.entries(themes)) {
    for (const [fg, bg, tint] of PAIRS) {
      it(`${theme}: ${fg} on ${tint ? `${tint} over ` : ''}${bg} >= 4.5:1`, () => {
        let background = parse(t[bg]!);
        if (tint) background = over(parse(t[tint]!), background);
        const ratio = contrast(parse(t[fg]!), background);
        expect(ratio).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
});

describe('licence / snapshot warning text (Station.module.css .warningText)', () => {
  // Read the token from the rule itself, so a colour change there is measured, not assumed.
  const token = block(stationCss, '.warningText').match(/color:\s*var\((--color-[\w-]+)\)/)?.[1];

  it('uses a colour token, and not the error colour', () => {
    expect(token).toBeDefined();
    expect(token).not.toBe('--color-urgent');
  });

  // The banner sits on the page itself (Layout paints --color-bg-primary under a 5 % glow).
  for (const [theme, t] of Object.entries(themes)) {
    it(`${theme}: .warningText on --color-bg-primary >= 4.5:1`, () => {
      expect(contrast(parse(t[token!]!), parse(t['--color-bg-primary']!))).toBeGreaterThanOrEqual(
        4.5
      );
    });
  }
});

describe('reduced motion and focus visibility', () => {
  it('drops the new-ticket entrance animation under prefers-reduced-motion', () => {
    const start = orderCardCss.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(start).toBeGreaterThan(-1);
    const reduced = orderCardCss.slice(start);
    expect(reduced).toMatch(/\.card\s*\{\s*animation:\s*none;/);
  });

  it('keeps the card entrance animation outside the reduced-motion block', () => {
    const start = orderCardCss.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(orderCardCss.slice(0, start)).toMatch(/animation:\s*fadeIn/);
  });

  it('has a 3px accent :focus-visible ring for every button', () => {
    expect(block(indexCss, ':focus-visible')).toMatch(/outline:\s*3px solid var\(--color-accent\)/);
  });

  it('no component stylesheet switches the focus outline off', () => {
    for (const css of [settingsCss, loginCss, pinCss, orderCardCss]) {
      expect(css).not.toMatch(/outline:\s*(none|0)\s*;/);
    }
  });

  it('drops every transition under prefers-reduced-motion in one global rule', () => {
    const start = indexCss.indexOf('@media (prefers-reduced-motion: reduce)');
    expect(start).toBeGreaterThan(-1);
    expect(indexCss.slice(start)).toMatch(/transition-duration:\s*0\.01ms\s*!important/);
  });

  it('gives the station back link a touch-sized target (the bare arrow glyph is not)', () => {
    expect(block(stationCss, '.backLink')).toMatch(/min-height:\s*var\(--touch-target-min\)/);
    expect(block(stationCss, '.backLink')).toMatch(/min-width:\s*var\(--touch-target-min\)/);
  });

  it('keeps the Dashboard Expo link off the first row of station cards', () => {
    expect(block(dashboardCss, '.expoLink')).toMatch(/margin-bottom:\s*var\(--spacing-lg\)/);
  });

  it('gives the footer credit link a 44px touch target without growing the pill', () => {
    const link = block(footerCss, '.link');
    expect(link).toMatch(/padding:\s*16px 8px/);
    expect(link).toMatch(/margin:\s*-16px -8px/);
  });
});

describe('BackToTop.module.css (floating Nazad na vrh)', () => {
  const css = backToTopCss;
  it('is fixed bottom-right with safe-area margins', () => {
    expect(css).toMatch(/position:\s*fixed/);
    expect(css).toMatch(/right:[^;]*env\(safe-area-inset-right\)/);
    expect(css).toMatch(/bottom:[^;]*env\(safe-area-inset-bottom\)/);
  });
  it('has a 48px touch target, visible focus and reduced-motion handling', () => {
    expect(css).toMatch(/min-width:\s*var\(--touch-target-min\)/);
    expect(css).toMatch(/min-height:\s*var\(--touch-target-min\)/);
    expect(css).toMatch(/\.btn:focus-visible\s*\{[^}]*outline:\s*3px/);
    expect(css).toMatch(/prefers-reduced-motion: reduce[^}]*\{[^}]*animation:\s*none/);
  });
});

describe('header on tablet widths', () => {
  it('wraps instead of clipping the right-hand buttons', () => {
    const header = read('./components/Header.module.css');
    expect(block(header, '.header')).toMatch(/flex-wrap:\s*wrap/);
    expect(block(header, '.right')).toMatch(/flex-wrap:\s*wrap/);
  });
});
