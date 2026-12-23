/** @author Ald1n <https://ald1n.com> */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(__dirname, 'index.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

function bottomDeclarations(selector: string): string[] {
  const esc = selector.replace(/\./g, '\\.');
  const rule = new RegExp(`(?:^|\\})\\s*${esc}\\s*\\{([^}]*)\\}`, 'g');
  return [...css.matchAll(rule)].flatMap((m) =>
    [...m[1].matchAll(/bottom:\s*(calc\([^;]*\));/g)].map((d) => d[1])
  );
}

const SPACING_LG = 24; // --spacing-lg
const CHIP_HEIGHT = 60; // "powered by" chip: 48 px language buttons + padding + border at 375 px
const GAP = 8;

describe('back-to-top stacking', () => {
  it('clears the "powered by" chip, which the request bar lifts by its own height', () => {
    const chip = bottomDeclarations('.has-guest-request-bar .app-footer');
    expect(chip).toHaveLength(1);
    const chipRem = parseFloat(/\+\s*([\d.]+)rem/.exec(chip[0])![1]) * 16;
    const btt = bottomDeclarations('.back-to-top');
    expect(btt.length).toBeGreaterThan(0);
    for (const decl of btt) {
      const rem = parseFloat(/calc\(([\d.]+)rem/.exec(decl)![1]) * 16;
      expect(rem).toBeGreaterThanOrEqual(SPACING_LG + chipRem + CHIP_HEIGHT + GAP);
    }
  });
});
