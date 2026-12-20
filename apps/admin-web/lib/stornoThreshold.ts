import { PERMISSIONS } from '@/lib/permissions';
import { formatMinorAmount } from '@/lib/money';
import type { StornoThreshold, StornoThresholdStatus } from '@/types/storno';

/** Who may change the threshold: the cloud PUT requires settings.manage only. */
export const STORNO_THRESHOLD_MANAGE_KEYS: readonly string[] = [PERMISSIONS.SETTINGS_MANAGE];

/** Server-side upper bound (int4). */
export const MAX_THRESHOLD_MINOR = 2147483647;

export type ParseResult = { ok: true; minor: number } | { ok: false; error: string };

const fail = (error: string): ParseResult => ({ ok: false, error });

/**
 * Dinars typed by a human -> integer para, string math only (no floats).
 * Comma is the decimal separator ("1.500,50"); without a comma a dot is a
 * thousands separator only when it groups three digits ("1.500"), otherwise
 * it is a decimal point ("1500.5"). Spaces are ignored. At most 2 decimals.
 */
export function parseDinarsToMinor(input: string): ParseResult {
  const text = input.replace(/\s/g, '');
  if (!text) return fail('Unesite iznos praga (0 ako svaki storno traži šefa).');
  if (text.startsWith('-')) return fail('Iznos ne može biti negativan.');

  let whole: string;
  let frac = '';
  if (text.includes(',')) {
    const parts = text.split(',');
    if (parts.length !== 2) return fail('Iznos nije ispravan. Primer: 1.500,00');
    whole = parts[0].replace(/\./g, '');
    frac = parts[1];
    if (/^\d{1,3}(\.\d{3})+$|^\d+$/.test(parts[0]) === false) {
      return fail('Iznos nije ispravan. Primer: 1.500,00');
    }
  } else if (/^\d{1,3}(\.\d{3})+$/.test(text)) {
    whole = text.replace(/\./g, '');
  } else if (/^\d+\.\d+$/.test(text)) {
    [whole, frac] = text.split('.');
  } else {
    whole = text;
  }

  if (!/^\d+$/.test(whole) || (frac !== '' && !/^\d+$/.test(frac))) {
    return fail('Iznos nije ispravan. Unesite samo cifre, npr. 1.500,00');
  }
  if (frac.length > 2) return fail('Najviše dve decimale (para).');

  const wholeTrimmed = whole.replace(/^0+(?=\d)/, '');
  // 10 digits of dinars already exceeds the limit; reject before Number() can lose precision.
  if (wholeTrimmed.length > 10) return fail(tooBig());
  const minor = Number(wholeTrimmed) * 100 + Number(frac.padEnd(2, '0') || '0');
  if (minor > MAX_THRESHOLD_MINOR) return fail(tooBig());
  return { ok: true, minor };
}

function tooBig() {
  return `Iznos je prevelik. Najviše ${formatDinars(MAX_THRESHOLD_MINOR)}.`;
}

/** 150000 -> "1.500,00 din." */
export function formatDinars(minor: number): string {
  return `${formatMinorAmount(minor)} din.`;
}

/** Plain editable form for the input: 150000 -> "1.500,00". */
export function minorToInputText(minor: number): string {
  return formatMinorAmount(minor);
}

/** version 0 = no row (default); appliedVersion null counts as 0. */
export function thresholdStatus(t: StornoThreshold): StornoThresholdStatus {
  if (t.version === 0) return 'default';
  return (t.appliedVersion ?? 0) >= t.version ? 'applied' : 'pending';
}

/** Serbian message for a failed GET/PUT. */
export function describeStornoError(err: unknown): string {
  const e = err as { status?: number; message?: string } | null;
  const status = e?.status;
  const message = e?.message ?? '';
  if (status === 403) {
    // The cloud guard is @RequireModule('fiscalization'); other modules' 403s are not ours.
    if (/fiscalization/i.test(message)) {
      return 'Modul „fiskalizacija“ (fiscalization) nije uključen za vaš paket ili lokaciju, pa se prag storna ne može podešavati. Uključite modul u odeljku Moduli.';
    }
    return 'Nemate ovlašćenje za prag storna (potrebno je settings.manage).';
  }
  if (status === 400)
    return `Server nije prihvatio vrednost. Unesite iznos od 0 do ${formatDinars(MAX_THRESHOLD_MINOR)}.`;
  if (status === 404)
    return 'Lokacija nije pronađena. Osvežite stranicu i izaberite lokaciju ponovo.';
  if (status === undefined) return 'Nema veze sa serverom. Proverite mrežu i pokušajte ponovo.';
  return message || 'Operacija nije uspela.';
}
