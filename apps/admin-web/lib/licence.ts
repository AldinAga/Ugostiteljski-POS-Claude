import type { LicenceState, LicenceStatus, WarningLevel } from '@/types/licence';

const DAY_MS = 86_400_000;

/** Serbian names for known limit keys; any other key is shown raw. */
export const LIMIT_LABELS: Record<string, string> = {
  locations: 'Lokacije',
  devices: 'Uređaji',
  users: 'Korisnici',
  installations: 'Instalacije',
  sms: 'SMS poruke',
};

/** Whole days until `iso` (rounded up, so 3 hours left is 1). <= 0 once passed; null if unparsable. */
export function daysLeft(iso: string | null | undefined, now: Date): number | null {
  if (!iso) return null;
  const end = Date.parse(iso);
  if (Number.isNaN(end)) return null;
  return Math.ceil((end - now.getTime()) / DAY_MS) || 0; // `|| 0` turns -0 into 0
}

export function warningLevel(days: number | null): WarningLevel {
  if (days === null) return 'none';
  if (days <= 0) return 'expired';
  if (days <= 1) return 'd1';
  if (days <= 7) return 'd7';
  if (days <= 14) return 'd14';
  return 'none';
}

/** Raw used/limit; null when either side is unknown or the limit is unlimited or not positive. */
export function usageRatio(used: number | null | undefined, limit: number | null | undefined) {
  if (typeof used !== 'number' || typeof limit !== 'number' || limit <= 0) return null;
  return used / limit;
}

/** "3 od 5"; null limit = unlimited; undefined limit or unknown usage = "—", never 0. */
export function usageLabel(used: number | null | undefined, limit: number | null | undefined) {
  if (limit === null) return 'bez ograničenja';
  if (typeof limit !== 'number' || typeof used !== 'number') return '—';
  return `${used} od ${limit}`;
}

export interface LimitRow {
  key: string;
  label: string;
  limit: number | null;
  /** Only when `usage` has a numeric field of the same name; otherwise the row is limit-only. */
  used: number | undefined;
}

/** One row per key of `limits`, in the order the server sent them. */
export function limitRows(status: LicenceStatus): LimitRow[] {
  const usage = (status.usage ?? {}) as unknown as Record<string, unknown>;
  return Object.entries(status.limits ?? {}).map(([key, limit]) => ({
    key,
    label: LIMIT_LABELS[key] ?? key,
    limit,
    used: typeof usage[key] === 'number' ? (usage[key] as number) : undefined,
  }));
}

/** Row text: "3 od 5" with usage, otherwise just the limit. */
export function limitRowLabel({ limit, used }: LimitRow): string {
  if (used !== undefined) return usageLabel(used, limit);
  return limit === null ? 'bez ograničenja' : `Limit: ${limit}`;
}

/** dd.mm.gggg. in UTC, so the date does not depend on the viewer's time zone. */
export function formatDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}.`;
}

export const STATE_LABEL: Record<LicenceState, string> = {
  VALID: 'Licenca je aktivna',
  GRACE: 'Prelazni rok',
  EXPIRED: 'Licenca je istekla',
  NONE: 'Nema licence',
};

export const stateLabel = (s: LicenceState) => STATE_LABEL[s];

export function stateExplanation(s: LicenceState): string {
  switch (s) {
    case 'VALID':
      return 'Svi moduli iz vaše licence rade bez ograničenja.';
    case 'GRACE':
      return 'Licenca je istekla, ali radite u prelaznom roku. Produžite licencu pre njegovog isteka.';
    case 'EXPIRED':
      return 'Licenca je istekla i rad je ograničen. Obratite se vlasniku licence.';
    case 'NONE':
      return 'Za ovaj lokal nije aktivirana nijedna licenca.';
  }
}

export const dayWord = (n: number) => (n === 1 ? 'dan' : 'dana');

export type Banner = { tone: 'warn' | 'danger'; text: string; role: 'status' | 'alert' };

/** The single header message for this status, or null (no data = no banner, nothing invented). */
export function bannerFor(status: LicenceStatus | null | undefined, now: Date): Banner | null {
  if (!status) return null;
  if (status.state === 'EXPIRED') {
    return { tone: 'danger', role: 'alert', text: 'Licenca je istekla. Rad je ograničen' };
  }
  if (status.state === 'GRACE') {
    const until = formatDate(status.graceUntil);
    return {
      tone: 'warn',
      role: 'status',
      text: until
        ? `Licenca je istekla, radite u prelaznom roku do ${until}`
        : 'Licenca je istekla, radite u prelaznom roku',
    };
  }
  if (status.state === 'VALID') {
    const days = daysLeft(status.currentPeriodEnd, now);
    if (days !== null && warningLevel(days) !== 'none' && days > 0) {
      return { tone: 'warn', role: 'status', text: `Licenca ističe za ${days} ${dayWord(days)}` };
    }
  }
  return null;
}
