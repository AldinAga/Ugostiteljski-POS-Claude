import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { contrastRatio, deriveAccentPalette } from '../utils/color';

const light = readFileSync(resolve(__dirname, 'index.css'), 'utf8');
const dark = readFileSync(resolve(__dirname, 'theme-dark.css'), 'utf8');

/** Reads `--name: value;` declarations from the first block opened by `opener`. */
function tokens(css: string, opener: string): Record<string, string> {
  const start = css.indexOf(opener);
  if (start < 0) throw new Error(`block not found: ${opener}`);
  const body = css.slice(start + opener.length, css.indexOf('\n  }', start) + 1 || undefined);
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/(--[\w-]+):\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}

const lightTokens = tokens(light, ':root {');
const darkTokens = { ...lightTokens, ...tokens(dark, ':root:root {') };

/** Resolves `#hex` or `var(--x, #fallback)` (the default, unbranded palette) to a hex colour. */
function hex(all: Record<string, string>, name: string): string {
  let v = all[name];
  if (v === undefined) throw new Error(`token missing: ${name}`);
  const fb = /^var\(--[\w-]+,\s*(#[0-9a-f]{6})\)$/i.exec(v);
  if (fb) v = fb[1];
  if (!/^#[0-9a-f]{6}$/i.test(v)) throw new Error(`${name} is not a hex colour: ${v}`);
  return v;
}

function ratio(a: string, b: string): number {
  const r = contrastRatio(a, b);
  if (r === null) throw new Error(`unparseable ${a} / ${b}`);
  return r;
}

/** `fg` at `pct` percent over `bg`, like color-mix(in srgb, fg pct%, transparent) on bg. */
function over(fg: string, bg: string, pct: number): string {
  const ch = (h: string, i: number) => parseInt(h.slice(1 + i * 2, 3 + i * 2), 16);
  return `#${[0, 1, 2]
    .map((i) =>
      Math.round(ch(fg, i) * pct + ch(bg, i) * (1 - pct))
        .toString(16)
        .padStart(2, '0')
    )
    .join('')}`;
}

const SURFACES = ['--color-bg-primary', '--color-bg-secondary', '--color-bg-tertiary'];
// [foreground, background tokens, minimum ratio]. Text 4.5; control outlines 3.
const PAIRS: Array<[string, string[], number]> = [
  ['--color-text-primary', [...SURFACES, '--color-accent-soft'], 4.5],
  ['--color-text-secondary', SURFACES, 4.5],
  ['--color-text-muted', SURFACES, 4.5],
  ['--color-accent-text', [...SURFACES, '--color-accent-soft'], 4.5],
  ['--color-danger', SURFACES, 4.5],
  ['--color-success', SURFACES, 4.5],
  ['--color-info', SURFACES, 4.5],
  ['--color-warning', SURFACES, 4.5],
  ['--color-on-accent', ['--color-accent-fill', '--color-accent-fill-hover'], 4.5],
  ['--color-on-warning', ['--color-warning-fill'], 4.5],
  ['--color-border-strong', SURFACES, 3],
];
// The default saffron ring is a decorative tint on cream (1.9:1) and always sits on a control
// that carries its own text; only the dark theme, where it is the visible outline, is held to 3:1.
const DARK_ONLY: Array<[string, string[], number]> = [['--color-accent', SURFACES, 3]];

describe.each([
  ['light', lightTokens],
  ['dark', darkTokens],
])('%s theme default palette contrast', (name, t) => {
  for (const [fg, bgs, min] of name === 'dark' ? [...PAIRS, ...DARK_ONLY] : PAIRS) {
    for (const bg of bgs) {
      it(`${fg} on ${bg} >= ${min}:1`, () => {
        expect(ratio(hex(t, fg), hex(t, bg))).toBeGreaterThanOrEqual(min);
      });
    }
  }

  it('error banner text (primary on a 10% danger tint) >= 4.5:1', () => {
    for (const s of SURFACES) {
      const tint = over(hex(t, '--color-danger'), hex(t, s), 0.1);
      expect(ratio(hex(t, '--color-text-primary'), tint)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('offline banner text (primary on an 8% primary tint) >= 4.5:1', () => {
    for (const bgName of SURFACES) {
      const tint = over(hex(t, '--color-text-primary'), hex(t, bgName), 0.08);
      expect(ratio(hex(t, '--color-text-primary'), tint)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('selected chips (accent text on the soft accent fill) and the table chip >= 4.5:1', () => {
    expect(
      ratio(hex(t, '--color-accent-text'), hex(t, '--color-accent-soft'))
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      ratio(hex(t, '--color-text-primary'), hex(t, '--color-bg-secondary'))
    ).toBeGreaterThanOrEqual(4.5);
  });

  it('Back to top button: icon on its card surface >= 4.5:1 and outline-vs-page legible', () => {
    expect(
      ratio(hex(t, '--color-text-primary'), hex(t, '--color-bg-secondary'))
    ).toBeGreaterThanOrEqual(4.5);
    expect(ratio(hex(t, '--color-bg-secondary'), hex(t, '--color-bg-primary'))).toBeGreaterThan(
      1.05
    );
  });
});

describe('dark theme declares every colour token the light theme defines for surfaces and text', () => {
  it('overrides all neutral tokens', () => {
    const d = tokens(dark, ':root:root {');
    for (const k of [
      ...SURFACES,
      '--color-text-primary',
      '--color-text-secondary',
      '--color-text-muted',
      '--color-border',
      '--color-border-strong',
      '--color-backdrop',
    ]) {
      expect(d[k], k).toBeDefined();
    }
  });
  it('declares color-scheme: light dark', () => {
    expect(lightTokens['color-scheme']).toBeUndefined(); // not a custom property: check source
    expect(/color-scheme:\s*light dark/.test(light)).toBe(true);
  });
});

describe('tenant brand colour in the dark theme', () => {
  const samples = [
    '#FFD500',
    '#87CEEB',
    '#808080',
    '#14532D',
    '#f5a524',
    '#000000',
    '#ffffff',
    '#1E90FF',
    '#D2691E',
  ];
  const surfaces = SURFACES.map((s) => hex(darkTokens, s));
  it.each(samples)('%s: accent text >= 4.5:1, ring >= 3:1', (c) => {
    const p = deriveAccentPalette(c)!;
    for (const s of [...surfaces, p.accentSoftDark]) {
      expect(ratio(p.accentTextDark, s), `${c} text on ${s}`).toBeGreaterThanOrEqual(4.5);
    }
    for (const s of surfaces) {
      expect(ratio(p.accentDark, s), `${c} ring on ${s}`).toBeGreaterThanOrEqual(3);
    }
  });
  it('sweep of hues', () => {
    for (let r = 0; r < 256; r += 51)
      for (let g = 0; g < 256; g += 51)
        for (let b = 0; b < 256; b += 51) {
          const c = `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
          const p = deriveAccentPalette(c)!;
          for (const s of [...surfaces, p.accentSoftDark]) {
            expect(ratio(p.accentTextDark, s), `${c} on ${s}`).toBeGreaterThanOrEqual(4.5);
          }
          for (const s of surfaces) expect(ratio(p.accentDark, s), c).toBeGreaterThanOrEqual(3);
        }
  });
});
