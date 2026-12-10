import type { ProductModifierGroup } from '@/stores/catalog';

/** groupId -> selected modifier ids. Pure data so the picker logic is testable without a DOM. */
export type Selection = Record<string, string[]>;

export interface SelectedModifier {
  modifierId: string;
  name: string;
  priceDeltaMinor: number;
  quantity: 1;
}

/**
 * Where an item is made, which decides which quick notes make sense for it. One fixed list for
 * every product put "Dobro pečeno" and "Bez luka" on a coffee.
 */
export type PrepArea = 'kitchen' | 'bar' | 'unknown';

/*
 * Read from the product's `kitchenStation`, the same code the cloud routes the item to a KDS
 * station by, so the note matches the screen that will actually read it. The onboarding
 * stations step and the demo catalog write 'Kitchen' / 'Beverages' / 'Pastry'; the other names
 * cover codes typed by hand in the admin product form. Pastry is neither a hot kitchen nor a
 * bar, so it gets the universal notes only.
 */
const KITCHEN_STATION_CODES = new Set(['kitchen', 'kuhinja', 'grill', 'roštilj', 'rostilj']);
const BAR_STATION_CODES = new Set([
  'beverages',
  'bar',
  'šank',
  'sank',
  'piće',
  'pice',
  'pića',
  'pica',
  'drinks',
]);

export function prepAreaOf(kitchenStation: string | null | undefined): PrepArea {
  const code = kitchenStation?.trim().toLowerCase();
  if (!code) return 'unknown';
  if (KITCHEN_STATION_CODES.has(code)) return 'kitchen';
  if (BAR_STATION_CODES.has(code)) return 'bar';
  return 'unknown';
}

const QUICK_NOTES: Record<PrepArea, readonly string[]> = {
  kitchen: ['Bez luka', 'Ljuto', 'Blago', 'Dobro pečeno', 'Alergija', 'Za poneti'],
  bar: ['Bez šećera', 'Sa mlekom', 'Bez leda', 'Sa limunom', 'Za poneti'],
  unknown: ['Alergija', 'Za poneti'],
};

const NOTE_HEADINGS: Record<PrepArea, string> = {
  kitchen: 'Napomena za kuhinju',
  bar: 'Napomena za šank',
  unknown: 'Napomena',
};

export function quickNotesFor(area: PrepArea): readonly string[] {
  return QUICK_NOTES[area];
}

export function noteHeadingFor(area: PrepArea): string {
  return NOTE_HEADINGS[area];
}

const NOTE_MAX = 200;
const needsChoice = (g: ProductModifierGroup) => g.isRequired || g.minSelect > 0;

/**
 * Does NOT mirror the server: the server (OrderService.priceFromCatalog) rejects a required
 * group with no default when nothing is sent at all -- it never falls back to "first option" on
 * its own. The till pre-selects a fallback (default, else first option) so it always sends an
 * explicit choice and that server-side rejection path is never actually exercised from the POS;
 * it only fires for a caller that skips this picker (e.g. the QR guest flow sending no
 * modifiers), where the server's own default-application logic takes over instead.
 */
export function initialSelection(groups: ProductModifierGroup[]): Selection {
  const selection: Selection = {};
  for (const group of groups) {
    const fallback = group.modifiers.find((m) => m.isDefault) ?? group.modifiers[0];
    selection[group.id] = needsChoice(group) && fallback ? [fallback.id] : [];
  }
  return selection;
}

export function toggleModifier(
  groups: ProductModifierGroup[],
  selection: Selection,
  groupId: string,
  modifierId: string
): Selection {
  const group = groups.find((g) => g.id === groupId);
  if (!group) return selection;
  const current = selection[groupId] ?? [];
  let next: string[];
  // maxSelect null = unlimited. Guard it first: `null <= 1` is TRUE in JS (null coerces to 0), so
  // an unlimited group would otherwise be treated as a single choice.
  if (group.maxSelect !== null && group.maxSelect <= 1) {
    // Single choice: tapping the selected one clears it only when the group may be empty.
    next = current[0] === modifierId && !needsChoice(group) ? [] : [modifierId];
  } else if (current.includes(modifierId)) {
    next = current.filter((id) => id !== modifierId);
  } else {
    const full = group.maxSelect !== null && current.length >= group.maxSelect;
    next = full ? current : [...current, modifierId];
  }
  return { ...selection, [groupId]: next };
}

export function unmetGroups(groups: ProductModifierGroup[], selection: Selection): string[] {
  return groups
    .filter((g) => (selection[g.id]?.length ?? 0) < Math.max(g.minSelect, g.isRequired ? 1 : 0))
    .map((g) => g.id);
}

export function isSelectionComplete(groups: ProductModifierGroup[], selection: Selection): boolean {
  return unmetGroups(groups, selection).length === 0;
}

export function selectedModifiers(
  groups: ProductModifierGroup[],
  selection: Selection
): SelectedModifier[] {
  const result: SelectedModifier[] = [];
  for (const group of groups) {
    for (const id of selection[group.id] ?? []) {
      const modifier = group.modifiers.find((m) => m.id === id);
      if (modifier) {
        result.push({
          modifierId: modifier.id,
          name: modifier.name,
          priceDeltaMinor: modifier.priceDeltaMinor,
          quantity: 1,
        });
      }
    }
  }
  return result;
}

export function unitPriceWithModifiers(
  basePriceMinor: number,
  selected: SelectedModifier[]
): number {
  return basePriceMinor + selected.reduce((sum, m) => sum + m.priceDeltaMinor * m.quantity, 0);
}

/** Quick notes are plain text in the note, comma-separated, so the cashier can still edit them. */
export function toggleQuickNote(note: string, chip: string): string {
  const parts = note
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const next = parts.includes(chip) ? parts.filter((p) => p !== chip) : [...parts, chip];
  return next.join(', ');
}

export function normalizeNote(note: string): string | undefined {
  const trimmed = note.trim();
  return trimmed ? trimmed.slice(0, NOTE_MAX) : undefined;
}
