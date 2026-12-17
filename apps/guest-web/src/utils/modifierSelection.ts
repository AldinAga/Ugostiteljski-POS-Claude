import type { ProductModifierGroup } from '@/stores/catalog';

/** groupId -> selected modifier ids. Pure data so the sheet's rules are testable without a DOM. */
export type Selection = Record<string, string[]>;

export interface CartModifier {
  modifierId: string;
  groupId: string;
  name: string;
  priceDeltaMinor: number;
}

/**
 * A group can hold the same option more than once (the demo menu on staging has every option 4x,
 * each a separate row). A guest cannot tell them apart, so options with the same name and price
 * collapse to the first one. Which row is sent does not matter: the server prices by id.
 */
function uniqueOptions(g: ProductModifierGroup): ProductModifierGroup {
  const seen = new Set<string>();
  const modifiers = [...g.modifiers]
    .sort((a, b) => a.displayOrder - b.displayOrder)
    .filter((m) => {
      const k = `${m.name.trim().toLowerCase()}|${m.priceDeltaMinor}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  return { ...g, modifiers };
}

export function sortedGroups(groups: ProductModifierGroup[] | undefined): ProductModifierGroup[] {
  return [...(groups ?? [])]
    .map(uniqueOptions)
    .filter((g) => g.modifiers.length > 0)
    .sort((a, b) => a.displayOrder - b.displayOrder);
}

const mustChoose = (g: ProductModifierGroup) => g.isRequired || g.minSelect > 0;

/** Required single-choice groups start on their default (or first) option, like the POS picker. */
export function defaultSelection(groups: ProductModifierGroup[]): Selection {
  const selection: Selection = {};
  for (const g of groups) {
    const mods = [...g.modifiers].sort((a, b) => a.displayOrder - b.displayOrder);
    const defaults = mods.filter((m) => m.isDefault);
    if (g.maxSelect === 1) {
      const pre = mustChoose(g) ? (defaults[0] ?? mods[0]) : defaults[0];
      selection[g.id] = pre ? [pre.id] : [];
    } else {
      // null = unlimited. slice(0, null) would be slice(0, 0) and silently drop every default.
      selection[g.id] = (g.maxSelect === null ? defaults : defaults.slice(0, g.maxSelect)).map(
        (m) => m.id
      );
    }
  }
  return selection;
}

/** Single-select swaps (a second tap clears an optional choice); multi-select toggles up to maxSelect. */
export function toggleModifier(
  selection: Selection,
  group: ProductModifierGroup,
  modifierId: string
): Selection {
  const current = selection[group.id] ?? [];
  const on = current.includes(modifierId);
  let next: string[];
  if (group.maxSelect === 1) {
    next = on ? (mustChoose(group) ? current : []) : [modifierId];
  } else if (on) {
    next = current.filter((id) => id !== modifierId);
  } else if (group.maxSelect !== null && current.length >= group.maxSelect) {
    // (null = unlimited: `length >= null` is `length >= 0`, i.e. always true, so it needs the guard)
    next = current;
  } else {
    next = [...current, modifierId];
  }
  return { ...selection, [group.id]: next };
}

export function unmetGroupIds(groups: ProductModifierGroup[], selection: Selection): string[] {
  return groups
    .filter((g) => (selection[g.id]?.length ?? 0) < Math.max(g.minSelect, g.isRequired ? 1 : 0))
    .map((g) => g.id);
}

export function selectedModifiers(
  groups: ProductModifierGroup[],
  selection: Selection
): CartModifier[] {
  const out: CartModifier[] = [];
  for (const g of groups) {
    for (const id of selection[g.id] ?? []) {
      const m = g.modifiers.find((x) => x.id === id);
      if (m) {
        out.push({
          modifierId: m.id,
          groupId: g.id,
          name: m.name,
          priceDeltaMinor: m.priceDeltaMinor,
        });
      }
    }
  }
  return out;
}

export function modifierDeltaMinor(mods: CartModifier[]): number {
  return mods.reduce((sum, m) => sum + m.priceDeltaMinor, 0);
}
