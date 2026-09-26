import type { ProductModifierGroup } from '@/stores/catalog';

/** groupId -> selected modifier ids. Pure data so the picker logic is testable without a DOM. */
export type Selection = Record<string, string[]>;

export interface SelectedModifier {
  modifierId: string;
  name: string;
  priceDeltaMinor: number;
  quantity: 1;
}

export const QUICK_NOTES = [
  'Bez luka',
  'Bez leda',
  'Ljuto',
  'Blago',
  'Dobro pečeno',
  'Alergija',
  'Za poneti',
] as const;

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
  if (group.maxSelect <= 1) {
    // Single choice: tapping the selected one clears it only when the group may be empty.
    next = current[0] === modifierId && !needsChoice(group) ? [] : [modifierId];
  } else if (current.includes(modifierId)) {
    next = current.filter((id) => id !== modifierId);
  } else {
    next = current.length >= group.maxSelect ? current : [...current, modifierId];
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
