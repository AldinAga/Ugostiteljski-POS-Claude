import { describe, expect, it } from 'vitest';
import type { ProductModifierGroup } from '@/stores/catalog';
import {
  defaultSelection,
  selectedModifiers,
  sortedGroups,
  toggleModifier,
  unmetGroupIds,
} from './modifierSelection';

const mod = (id: string, d = 0, isDefault = false) => ({
  id,
  name: id,
  priceDeltaMinor: d,
  isDefault,
  displayOrder: 0,
});
const milk: ProductModifierGroup = {
  id: 'milk',
  name: 'Mleko',
  minSelect: 1,
  maxSelect: 1,
  isRequired: true,
  displayOrder: 1,
  modifiers: [mod('cow'), mod('oat', 50)],
};
const extras: ProductModifierGroup = {
  id: 'extras',
  name: 'Dodaci',
  minSelect: 0,
  maxSelect: 2,
  isRequired: false,
  displayOrder: 2,
  modifiers: [mod('a', 10), mod('b', 20), mod('c', 30)],
};

describe('modifierSelection', () => {
  it('pre-selects a required single group and leaves optional ones empty', () => {
    expect(defaultSelection([milk, extras])).toEqual({ milk: ['cow'], extras: [] });
  });
  it('a required single group cannot be cleared, only swapped', () => {
    const s = toggleModifier(defaultSelection([milk]), milk, 'cow');
    expect(s.milk).toEqual(['cow']);
    expect(toggleModifier(s, milk, 'oat').milk).toEqual(['oat']);
  });
  it('multi-select stops at maxSelect', () => {
    let s = defaultSelection([extras]);
    s = toggleModifier(toggleModifier(toggleModifier(s, extras, 'a'), extras, 'b'), extras, 'c');
    expect(s.extras).toEqual(['a', 'b']);
  });
  it('an unlimited group (maxSelect null) has no ceiling and keeps all its defaults', () => {
    const unlimited: ProductModifierGroup = {
      ...extras,
      maxSelect: null,
      modifiers: [mod('a', 10, true), mod('b', 20, true), mod('c', 30)],
    };
    expect(defaultSelection([unlimited]).extras).toEqual(['a', 'b']);
    let s = defaultSelection([unlimited]);
    s = toggleModifier(s, unlimited, 'c');
    expect(s.extras).toEqual(['a', 'b', 'c']);
  });
  it('reports a required group with nothing chosen', () => {
    expect(unmetGroupIds([milk], { milk: [] })).toEqual(['milk']);
    expect(unmetGroupIds([milk], { milk: ['cow'] })).toEqual([]);
  });
  it('shows an option once when the catalog holds it several times (staging demo seed)', () => {
    const dup = (id: string, name: string, d: number, order: number) => ({
      id,
      name,
      priceDeltaMinor: d,
      isDefault: false,
      displayOrder: order,
    });
    const size: ProductModifierGroup = {
      ...milk,
      id: 'size',
      modifiers: [
        dup('s1', 'Mala', 0, 1),
        dup('s2', 'Mala', 0, 1),
        dup('m1', 'Srednja', 100, 2),
        dup('m2', 'srednja ', 100, 2),
        dup('l1', 'Velika', 200, 3),
      ],
    };
    const [group] = sortedGroups([size]);
    expect(group.modifiers.map((m) => m.id)).toEqual(['s1', 'm1', 'l1']);
    // Same name at another price is a different option, not a duplicate.
    const priced = sortedGroups([
      { ...size, modifiers: [dup('a', 'Mala', 0, 1), dup('b', 'Mala', 50, 2)] },
    ]);
    expect(priced[0].modifiers).toHaveLength(2);
  });
  it('collects chosen modifiers with their group ids', () => {
    expect(selectedModifiers([milk], { milk: ['oat'] })).toEqual([
      { modifierId: 'oat', groupId: 'milk', name: 'oat', priceDeltaMinor: 50 },
    ]);
  });
});
