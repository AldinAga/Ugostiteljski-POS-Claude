/** @author Ald1n <https://ald1n.com> */
// @vitest-environment node
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const stylesheet = readFileSync(new URL('./index.css', import.meta.url), 'utf8');

function palette(selector: string) {
  const body = stylesheet.split(`${selector} {`)[1]?.split('}')[0] ?? '';
  return Object.fromEntries(
    Array.from(body.matchAll(/(--color-[\w-]+): #([a-f0-9]{6});/g), ([, token, color]) => [
      token,
      color,
    ])
  );
}

function luminance(hex: string) {
  const channels = [0, 2, 4].map((offset) => {
    const srgb = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(foreground: string, background: string) {
  const a = luminance(foreground);
  const b = luminance(background);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

it('keeps warning text readable on the amber fill and hover fill in both themes', () => {
  const dark = palette(':root');
  const light = { ...dark, ...palette('.light') };
  expect(dark['--color-warning-fill']).toBe(dark['--color-warning']);
  for (const colors of [dark, light]) {
    expect(
      contrast(colors['--color-on-warning'], colors['--color-warning-fill'])
    ).toBeGreaterThanOrEqual(4.5);
    expect(
      contrast(colors['--color-on-warning'], colors['--color-warning-fill-hover'])
    ).toBeGreaterThanOrEqual(4.5);
  }
});
