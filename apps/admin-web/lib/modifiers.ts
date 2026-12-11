import type { ModifierGroup } from '@/types/modifiers';

export interface GroupFormValues {
  code: string;
  name: string;
  minSelect: string;
  maxSelect: string;
  isRequired: boolean;
}

export type ParsedGroup =
  | {
      ok: true;
      value: {
        code: string;
        name: string;
        minSelect: number;
        maxSelect: number;
        isRequired: boolean;
      };
    }
  | { ok: false; error: string };

/**
 * Provera forme grupe pre slanja: obavezna polja, celi brojevi >= 0 i min <= max.
 * Najveći broj izbora je obavezan: kolona max_select je NOT NULL (podrazumevano 1) i narudžbina
 * se odbija kad izbora ima više od toga, pa "prazno = bez ograničenja" backend ne poznaje.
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
  const max = toInt(v.maxSelect);
  if (max === null)
    return {
      ok: false,
      error: 'Najveći broj izbora je obavezan i mora biti ceo broj (0 ili veći).',
    };
  if (min > max) return { ok: false, error: 'Najmanji broj izbora ne može biti veći od najvećeg.' };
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
  return (minor / 100).toFixed(2).replace('.', ',');
}

/** Razumljiva poruka na srpskom za greške API-ja (400, 404, 409). */
export function modifierErrorMessage(err: unknown, fallback = 'Radnja nije uspela.'): string {
  const status = (err as { status?: number } | null)?.status;
  if (status === 409) return 'Šifra grupe već postoji. Izaberite drugu šifru.';
  if (status === 400)
    return 'Podaci nisu ispravni. Proverite da najmanji broj izbora nije veći od najvećeg.';
  if (status === 404) return 'Stavka više ne postoji. Osvežite prikaz.';
  if (status === 403) return 'Nemate ovlašćenje za ovu izmenu.';
  return fallback;
}

/** Razlika izabranih i trenutno dodeljenih grupa. */
export function diffGroupIds(current: string[], selected: string[]) {
  return {
    add: selected.filter((id) => !current.includes(id)),
    remove: current.filter((id) => !selected.includes(id)),
  };
}

export function groupRule(g: Pick<ModifierGroup, 'minSelect' | 'maxSelect'>): string {
  if (g.maxSelect === null || g.maxSelect === undefined) return `od ${g.minSelect}`;
  return g.minSelect === g.maxSelect ? `tačno ${g.minSelect}` : `${g.minSelect}–${g.maxSelect}`;
}
