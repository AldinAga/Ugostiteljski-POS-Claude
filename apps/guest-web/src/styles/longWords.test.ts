/** @author Ald1n <https://ald1n.com> */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { MESSAGES } from '@/i18n';

const css = readFileSync(resolve(__dirname, 'index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** Declarations of every top-level rule whose selector list contains `selector`, joined. */
function declarations(selector: string): string {
  let out = '';
  for (const m of css.matchAll(/([^{}@]+)\{([^{}]*)\}/g)) {
    if (m[1].split(',').some((s) => s.trim() === selector)) out += m[2];
  }
  return out;
}

describe('long words at 360 px (German compounds)', () => {
  it('the page hyphenates in its own language and breaks a token that still does not fit', () => {
    const body = declarations('body');
    expect(body).toMatch(/hyphens:\s*auto/);
    expect(body).toMatch(/overflow-wrap:\s*break-word/);
  });

  // Flex/grid items ignore break-word when sizing, so the text controls need `anywhere`.
  it.each([
    '.banner',
    '.allergen-filter-chip',
    '.guest-request-button',
    '.guest-submit-button',
    '.cart-pill-label',
    '.product-card-name',
    '.guest-cart-item-name',
  ])('%s can break a long word', (selector) => {
    expect(declarations(selector)).toMatch(/overflow-wrap:\s*anywhere/);
  });

  it('the longest German word is one the rules above can handle (guard against a new monster)', () => {
    const longest = Object.values(MESSAGES.de)
      .flatMap((v) => v.split(/[\s,.;:!?()/–-]+/))
      .reduce((a, b) => (b.length > a.length ? b : a), '');
    // 360 px minus 2 x 16 px padding at ~9 px per character: about 36 characters per line.
    expect(longest.length).toBeLessThanOrEqual(30);
  });
});
