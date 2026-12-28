/** @author Ald1n <https://ald1n.com> */
// @vitest-environment node
/**
 * "Nedavni računi" shipped with no CSS at all for its rows: the label and every button ran together
 * on one line and overflowed a phone, and the list kept its bullets. jsdom has no layout, so this
 * pins the rules that make the screen usable, read straight from the stylesheet. The measured
 * proof (375 and 768 px, dark and light, every button at least 44 px, no overflow) was taken in a
 * browser; this only stops the rules from being dropped again.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const stylesheet = readFileSync(new URL('./index.css', import.meta.url), 'utf8');

/** The declaration block of the LAST top-level rule that is exactly this selector. */
function block(selector: string): string {
  const matches = [
    ...stylesheet.matchAll(new RegExp(`^${selector.replace(/[.]/g, '\\.')} \\{([^}]*)\\}`, 'gm')),
  ];
  return matches.at(-1)?.[1] ?? '';
}

describe('recent receipts layout rules', () => {
  it.each(['.fiscal-recent', '.fiscal-doc-list', '.fiscal-doc-row', '.fiscal-doc-note'])(
    '%s has rules',
    (selector) => expect(block(selector)).not.toBe('')
  );

  it('a row wraps its buttons instead of overflowing a phone', () => {
    expect(block('.fiscal-doc-row')).toMatch(/display:\s*flex/);
    expect(block('.fiscal-doc-row')).toMatch(/flex-wrap:\s*wrap/);
    expect(block('.fiscal-doc-row')).toMatch(/min-width:\s*0/);
  });

  it('the list has no bullets and no default padding', () => {
    expect(block('.fiscal-doc-list')).toMatch(/list-style:\s*none/);
    expect(block('.fiscal-doc-list')).toMatch(/padding:\s*0/);
  });

  it('the reason under a row takes its own line', () => {
    expect(block('.fiscal-doc-note')).toMatch(/flex:\s*1 1 100%/);
  });

  it('uses theme tokens only, so dark and light both follow', () => {
    for (const selector of [
      '.fiscal-recent',
      '.fiscal-doc-list',
      '.fiscal-doc-row',
      '.fiscal-doc-note',
    ]) {
      expect(block(selector)).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(/);
    }
  });

  it('every button keeps the 44px touch target', () => {
    expect(block('.touch-button')).toMatch(/min-height:\s*var\(--touch-target-min\)/);
    expect(block(':root')).toMatch(/--touch-target-min:\s*44px/);
  });
});
