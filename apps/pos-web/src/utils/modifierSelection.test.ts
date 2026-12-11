import { describe, expect, it } from 'vitest';
import {
  initialSelection,
  noteHeadingFor,
  prepAreaOf,
  quickNotesFor,
  isSelectionComplete,
  normalizeNote,
  selectedModifiers,
  toggleModifier,
  toggleQuickNote,
  unitPriceWithModifiers,
  unmetGroups,
} from './modifierSelection';
import type { ProductModifierGroup } from '@/stores/catalog';

const milk: ProductModifierGroup = {
  id: 'g-milk',
  name: 'Mleko',
  minSelect: 1,
  maxSelect: 1,
  isRequired: true,
  displayOrder: 2,
  modifiers: [
    { id: 'm-none', name: 'Bez mleka', priceDeltaMinor: 0, isDefault: true, displayOrder: 1 },
    { id: 'm-oat', name: 'Ovseno', priceDeltaMinor: 5000, isDefault: false, displayOrder: 3 },
  ],
};
const extras: ProductModifierGroup = {
  id: 'g-x',
  name: 'Dodaci',
  minSelect: 0,
  maxSelect: 2,
  isRequired: false,
  displayOrder: 4,
  modifiers: [
    { id: 'm-a', name: 'Kačkavalj', priceDeltaMinor: 15000, isDefault: false, displayOrder: 1 },
    { id: 'm-b', name: 'Šunka', priceDeltaMinor: 12000, isDefault: false, displayOrder: 2 },
    { id: 'm-c', name: 'Masline', priceDeltaMinor: 8000, isDefault: false, displayOrder: 3 },
  ],
};

describe('modifierSelection', () => {
  it('pre-selects the default of a required group and nothing in optional groups', () => {
    expect(initialSelection([milk, extras])).toEqual({ 'g-milk': ['m-none'], 'g-x': [] });
  });

  it('falls back to the first modifier when a required group has no default', () => {
    const noDefault = {
      ...milk,
      modifiers: milk.modifiers.map((m) => ({ ...m, isDefault: false })),
    };
    expect(initialSelection([noDefault])).toEqual({ 'g-milk': ['m-none'] });
  });

  it('single-select groups replace the choice; multi-select toggles up to maxSelect', () => {
    let s = initialSelection([milk, extras]);
    s = toggleModifier([milk, extras], s, 'g-milk', 'm-oat');
    expect(s['g-milk']).toEqual(['m-oat']);
    s = toggleModifier([milk, extras], s, 'g-x', 'm-a');
    s = toggleModifier([milk, extras], s, 'g-x', 'm-b');
    s = toggleModifier([milk, extras], s, 'g-x', 'm-c'); // over max — ignored
    expect(s['g-x']).toEqual(['m-a', 'm-b']);
    s = toggleModifier([milk, extras], s, 'g-x', 'm-a'); // toggle off
    expect(s['g-x']).toEqual(['m-b']);
  });

  it('keeps the choice when the selected option of a required single-select group is tapped again', () => {
    const s = toggleModifier([milk], { 'g-milk': ['m-none'] }, 'g-milk', 'm-none');
    expect(s['g-milk']).toEqual(['m-none']);
  });

  it('reports unmet required/min groups and completeness', () => {
    const empty = { 'g-milk': [], 'g-x': [] };
    expect(unmetGroups([milk, extras], empty)).toEqual(['g-milk']);
    expect(isSelectionComplete([milk, extras], empty)).toBe(false);
    expect(isSelectionComplete([milk, extras], initialSelection([milk, extras]))).toBe(true);
    expect(isSelectionComplete([], {})).toBe(true); // product without groups never blocks "Dodaj"
  });

  it('treats isRequired as needing one choice even when minSelect is 0', () => {
    const requiredNoMin = { ...milk, minSelect: 0 };
    expect(unmetGroups([requiredNoMin], { 'g-milk': [] })).toEqual(['g-milk']);
  });

  it('builds the selected modifiers in group order and prices the unit', () => {
    let s = initialSelection([milk, extras]);
    s = toggleModifier([milk, extras], s, 'g-milk', 'm-oat');
    s = toggleModifier([milk, extras], s, 'g-x', 'm-a');
    const selected = selectedModifiers([milk, extras], s);
    expect(selected.map((m) => m.name)).toEqual(['Ovseno', 'Kačkavalj']);
    expect(unitPriceWithModifiers(25000, selected)).toBe(25000 + 5000 + 15000);
  });

  describe('quick notes follow where the item is prepared', () => {
    it('reads the preparation area from the product station code', () => {
      // The codes the onboarding stations step and the demo catalog actually write.
      expect(prepAreaOf('Kitchen')).toBe('kitchen');
      expect(prepAreaOf('Beverages')).toBe('bar');
      // Hand-entered codes in either language, in any case.
      expect(prepAreaOf('kuhinja')).toBe('kitchen');
      expect(prepAreaOf(' BAR ')).toBe('bar');
      expect(prepAreaOf('Šank')).toBe('bar');
      // Pastry is neither a hot kitchen nor a bar; no station at all is unknown too.
      expect(prepAreaOf('Pastry')).toBe('unknown');
      expect(prepAreaOf(null)).toBe('unknown');
      expect(prepAreaOf(undefined)).toBe('unknown');
      expect(prepAreaOf('')).toBe('unknown');
    });

    it('offers food notes for the kitchen, drink notes for the bar, only the universal two otherwise', () => {
      expect(quickNotesFor('kitchen')).toEqual([
        'Bez luka',
        'Ljuto',
        'Blago',
        'Dobro pečeno',
        'Alergija',
        'Za poneti',
      ]);
      expect(quickNotesFor('bar')).toEqual([
        'Bez šećera',
        'Sa mlekom',
        'Bez leda',
        'Sa limunom',
        'Za poneti',
      ]);
      expect(quickNotesFor('unknown')).toEqual(['Alergija', 'Za poneti']);
    });

    it('names the note after the place that reads it', () => {
      expect(noteHeadingFor('kitchen')).toBe('Napomena za kuhinju');
      expect(noteHeadingFor('bar')).toBe('Napomena za šank');
      expect(noteHeadingFor('unknown')).toBe('Napomena');
    });
  });

  it('an unlimited group (maxSelect null) is multi-select with no ceiling, never single-choice', () => {
    const unlimited: ProductModifierGroup = { ...extras, maxSelect: null };
    let s = initialSelection([unlimited]);
    for (const id of ['m-a', 'm-b', 'm-c']) s = toggleModifier([unlimited], s, 'g-x', id);
    expect(s['g-x']).toEqual(['m-a', 'm-b', 'm-c']);
    s = toggleModifier([unlimited], s, 'g-x', 'm-b');
    expect(s['g-x']).toEqual(['m-a', 'm-c']);
  });

  it('quick notes toggle in and out of the note text; the note is trimmed and capped at 200', () => {
    let note = toggleQuickNote('', 'Bez luka');
    note = toggleQuickNote(note, 'Ljuto');
    expect(note).toBe('Bez luka, Ljuto');
    expect(toggleQuickNote(note, 'Bez luka')).toBe('Ljuto');
    expect(normalizeNote('   ')).toBeUndefined();
    expect(normalizeNote('  Bez šećera ')).toBe('Bez šećera');
    expect(normalizeNote('x'.repeat(250))).toHaveLength(200);
  });
});
