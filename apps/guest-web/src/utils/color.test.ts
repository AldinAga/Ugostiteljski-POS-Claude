import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { contrastRatio, deriveAccentPalette } from './color';

const DARKEST_SURFACE = '#efebe3';
const SAMPLES = ['#FFD500', '#87CEEB', '#808080', '#14532D', '#f5a524'];

function ratio(a: string, b: string): number {
  const r = contrastRatio(a, b);
  if (r === null) throw new Error(`unparseable colour pair ${a} / ${b}`);
  return r;
}

describe('deriveAccentPalette contrast (tenant colour path)', () => {
  it.each(SAMPLES)(
    '%s: on-accent text reaches 4.5:1 on the fill, its gradient top and hover',
    (hex) => {
      const p = deriveAccentPalette(hex)!;
      expect(ratio(p.onAccent, p.accentFill)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(p.onAccent, p.accentFillTop)).toBeGreaterThanOrEqual(4.5);
      expect(ratio(p.onAccent, p.accentFillHover)).toBeGreaterThanOrEqual(4.5);
    }
  );

  it.each(SAMPLES)('%s: accent text reaches 4.5:1 on #efebe3 and on the pale tint', (hex) => {
    const p = deriveAccentPalette(hex)!;
    expect(ratio(p.accentText, DARKEST_SURFACE)).toBeGreaterThanOrEqual(4.5);
    expect(ratio(p.accentText, p.accentSoft)).toBeGreaterThanOrEqual(4.5);
  });

  it('holds for a sweep of hues and lightnesses, not only the named samples', () => {
    for (let r = 0; r < 256; r += 51) {
      for (let g = 0; g < 256; g += 51) {
        for (let b = 0; b < 256; b += 51) {
          const hex = `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
          const p = deriveAccentPalette(hex)!;
          expect(ratio(p.onAccent, p.accentFillTop), hex).toBeGreaterThanOrEqual(4.5);
          expect(ratio(p.accentText, DARKEST_SURFACE), hex).toBeGreaterThanOrEqual(4.5);
          expect(ratio(p.accentText, p.accentSoft), hex).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it('returns null for a value that is not a 6-digit hex colour', () => {
    expect(deriveAccentPalette('red')).toBeNull();
  });
});

describe('border-strong token', () => {
  it('as declared in index.css is at least 3:1 on the page and on white (control outline minimum)', () => {
    const css = readFileSync(resolve(__dirname, '../styles/index.css'), 'utf8');
    const value = /--color-border-strong:\s*(#[0-9a-f]{6})/i.exec(css)?.[1];
    expect(value).toBeDefined();
    expect(ratio(value!, '#f6f4ef')).toBeGreaterThanOrEqual(3);
    expect(ratio(value!, '#ffffff')).toBeGreaterThanOrEqual(3);
  });
});
