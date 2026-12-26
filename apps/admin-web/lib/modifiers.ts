import { formatMinorInput } from '@/lib/money';
import type { ModifierGroup, ProductModifierFields } from '@/types/modifiers';

export interface GroupFormValues {
  code: string;
  name: string;
  minSelect: string;
  maxSelect: string;
  /** Izričit izbor "neograničeno": šalje null, a polje za broj se ignoriše. */
  maxUnlimited: boolean;
  isRequired: boolean;
}

export type ParsedGroup =
  | {
      ok: true;
      value: {
        code: string;
        name: string;
        minSelect: number;
        maxSelect: number | null;
        isRequired: boolean;
      };
    }
  | { ok: false; error: string };

/**
 * Provera forme grupe pre slanja: obavezna polja, celi brojevi >= 0 i min <= max.
 * Najviše izbora je ili broj, ili izričito "neograničeno" (null). Prazno polje nije nijedno od
 * toga: backend ga u izmeni tumači kao "ne diraj", pa forma uvek šalje jedno od dvoga.
 */
export function parseGroupForm(v: GroupFormValues): ParsedGroup {
  const code = v.code.trim();
  const name = v.name.trim();
  if (!name) return { ok: false, error: 'Naziv grupe je obavezan.' };
  if (!code) return { ok: false, error: 'Šifra grupe je obavezna.' };
  const toInt = (s: string) => (/^\d+$/.test(s.trim()) ? Number(s.trim()) : null);
  const min = v.minSelect.trim() === '' ? 0 : toInt(v.minSelect);
  if (min === null)
    return { ok: false, error: 'Najmanji broj izbora mora biti ceo broj (0 ili veći).' };
  const max = v.maxUnlimited ? null : toInt(v.maxSelect);
  if (!v.maxUnlimited && max === null)
    return {
      ok: false,
      error: 'Unesite najveći broj izbora (ceo broj, 0 ili veći) ili izaberite "Neograničeno".',
    };
  if (max !== null && min > max)
    return { ok: false, error: 'Najmanji broj izbora ne može biti veći od najvećeg.' };
  return {
    ok: true,
    value: { code, name, minSelect: min, maxSelect: max, isRequired: v.isRequired },
  };
}

/** "2,50" / "-1.5" -> minor jedinice (integer); prazno = 0; neispravno = null. */
export function parsePriceDeltaMinor(text: string): number | null {
  const t = text.trim().replace(',', '.');
  if (t === '') return 0;
  if (!/^-?\d+(\.\d{1,2})?$/.test(t)) return null;
  return Math.round(Number(t) * 100);
}

export function minorToInput(minor: number): string {
  return formatMinorInput(minor);
}

/** Razumljiva poruka na srpskom za greške API-ja (400, 404, 409). */
export function modifierErrorMessage(err: unknown, fallback = 'Radnja nije uspela.'): string {
  const status = (err as { status?: number } | null)?.status;
  // A licence refusal (402) already carries the Serbian licence text from api/client.ts.
  if (status === 402 && err instanceof Error && err.message) return err.message;
  if (status === 409) return 'Šifra grupe već postoji. Izaberite drugu šifru.';
  if (status === 400)
    return 'Podaci nisu ispravni. Proverite da najmanji broj izbora nije veći od najvećeg.';
  if (status === 404) return 'Stavka više ne postoji. Osvežite prikaz.';
  if (status === 403) return 'Nemate ovlašćenje za ovu izmenu.';
  return fallback;
}

/**
 * Grupe dodeljene artiklu. assignedModifierGroupIds sadrži i sakrivene grupe, pa forma može da ih
 * prikaže kao označene; stariji odgovor ga nema, pa se vraćamo na aktivne grupe.
 */
export function assignedGroupIds(product: ProductModifierFields | null | undefined): string[] {
  if (!product) return [];
  return product.assignedModifierGroupIds ?? (product.modifierGroups ?? []).map((g) => g.id);
}

/** Razlika izabranih i trenutno dodeljenih grupa. */
export function diffGroupIds(current: string[], selected: string[]) {
  return {
    add: selected.filter((id) => !current.includes(id)),
    remove: current.filter((id) => !selected.includes(id)),
  };
}

export function groupRule(g: Pick<ModifierGroup, 'minSelect' | 'maxSelect'>): string {
  if (g.maxSelect === null || g.maxSelect === undefined)
    return `najmanje ${g.minSelect}, bez gornje granice`;
  return g.minSelect === g.maxSelect ? `tačno ${g.minSelect}` : `${g.minSelect}–${g.maxSelect}`;
}
