import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * zustand 5 turns a selector that builds a NEW object or array on every call into a render loop
 * ("Maximum update depth exceeded"); v4 only re-rendered too often. The stores here are read with
 * primitive or existing-reference selectors, and this guard keeps it that way. A selector that
 * really needs a derived object belongs behind useShallow from 'zustand/react/shallow'.
 */

const SRC = path.resolve(__dirname, '..');
const SELECTOR_BUILDING_A_VALUE =
  /use\w+Store\(\s*\(?\w+\)?\s*=>\s*(\(\s*\{|\{\s*\w+\s*:|\[|\w+\.\w+(\.\w+)*\.(filter|map|slice|sort|flatMap)\()/;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(ts|tsx)$/.test(entry.name) && !/\.test\./.test(entry.name) ? [full] : [];
  });
}

describe('store selectors', () => {
  it('finds the source files it is meant to scan', () => {
    expect(sourceFiles(SRC).length).toBeGreaterThan(20);
  });

  it('the pattern recognises a selector that builds a new value', () => {
    for (const bad of [
      'useCartStore((s) => ({ a: s.a }))',
      'useCartStore((s) => [s.a, s.b])',
      'useCartStore((s) => s.items.filter((i) => i.ok))',
    ]) {
      expect(SELECTOR_BUILDING_A_VALUE.test(bad), bad).toBe(true);
    }
    expect(SELECTOR_BUILDING_A_VALUE.test('useCartStore((s) => s.tableId)')).toBe(false);
  });

  it('no store is read with a selector that builds a new object or array', () => {
    const offenders = sourceFiles(SRC).flatMap((file) =>
      fs
        .readFileSync(file, 'utf8')
        .split('\n')
        .map((line, i) => ({ file: path.relative(SRC, file), line: i + 1, text: line.trim() }))
        .filter((l) => SELECTOR_BUILDING_A_VALUE.test(l.text))
    );
    expect(offenders).toEqual([]);
  });
});
