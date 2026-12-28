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

// The status carries no time zone, so dates follow the restaurant's: Belgrade. A deadline of
// 23:30 UTC on 29 June is 01:30 on 30 June there, and the owner reads the local day.
const DATE_ZONE = 'Europe/Belgrade';
const dateParts = new Intl.DateTimeFormat('en-GB', {
  timeZone: DATE_ZONE,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});

/**
 * dd.mm.gggg. in Belgrade time. Built by hand from numeric parts (not the 'sr-RS' locale, whose
 * output depends on the ICU build, same reasoning as lib/money.ts).
 */
export function formatDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const part = (type: string) => dateParts.formatToParts(d).find((p) => p.type === type)!.value;
  return `${part('day')}.${part('month')}.${part('year')}.`;
}

export const STATE_LABEL: Record<LicenceState, string> = {
  VALID: 'Licenca je aktivna',
  GRACE: 'Prelazni rok',
  EXPIRED: 'Licenca je istekla',
  NONE: 'Nema licence',
};

export const BLOCKED_LABEL = 'Licenca je blokirana';
export const BLOCKED_TEXT = `${BLOCKED_LABEL}. Obratite se podršci.`;

/** EXPIRED with a reason other than 'expired' (also an unrecognised one) is a block, not an expiry. */
export const isBlocked = (state: LicenceState, reason?: string | null) =>
  state === 'EXPIRED' && reason !== 'expired';

// Parent 'none' (what Central Admin sends for a cancelled subscription) reaches us as state NONE
// with no reason, so NONE cannot be told apart from "never licensed": it says only what is known.
export const NO_LICENCE_TEXT =
  'Nema aktivne licence. Za aktivaciju ili ponovno aktiviranje se obratite podršci.';

type Notice = { label: string; text: string };
const GENERIC_BLOCK: Notice = { label: BLOCKED_LABEL, text: BLOCKED_TEXT };
// One sentence per block reason (everything locked; only the till may still settle open bills).
const BLOCK_BY_REASON = new Map<string, Notice>([
  [
    'suspended',
    {
      label: 'Licenca je suspendovana',
      text: 'Licenca je suspendovana. Rad je blokiran. Obratite se podršci.',
    },
  ],
  [
    'revoked',
    {
      label: 'Licenca je opozvana',
      text: 'Licenca je opozvana. Rad je blokiran. Obratite se podršci.',
    },
  ],
  [
    'cancelled',
    {
      label: 'Pretplata je otkazana',
      text: 'Pretplata je otkazana. Za ponovno aktiviranje se obratite podršci.',
    },
  ],
]);
export const blockNotice = (reason?: string | null): Notice =>
  BLOCK_BY_REASON.get(reason ?? '') ?? GENERIC_BLOCK;

/** Label and text for a fully locked licence; status undefined (block known only from a 402) = generic. */
export function lockNotice(
  status: { state: LicenceState; reason?: string | null } | null | undefined
): Notice {
  if (status?.state === 'NONE') return { label: STATE_LABEL.NONE, text: NO_LICENCE_TEXT };
  return status && isBlocked(status.state, status.reason)
    ? blockNotice(status.reason)
    : GENERIC_BLOCK;
}

export const stateLabel = (s: LicenceState, reason?: string | null, trial?: boolean) =>
  isBlocked(s, reason)
    ? blockNotice(reason).label
    : trial && s === 'VALID'
      ? 'Probna verzija'
      : STATE_LABEL[s];

export function stateExplanation(s: LicenceState, reason?: string | null): string {
  if (isBlocked(s, reason)) return blockNotice(reason).text;
  switch (s) {
    case 'VALID':
      return 'Svi moduli iz vaše licence rade bez ograničenja.';
    case 'GRACE':
      return 'Licenca je istekla, ali radite u prelaznom roku. Produžite licencu pre njegovog isteka.';
    case 'EXPIRED':
      return 'Licenca je istekla i rad je ograničen. Obratite se vlasniku licence.';
    case 'NONE':
      return 'Za ovaj lokal nema aktivne licence.';
  }
}

/** Lead-in for the date on the licence card; an expired date must not read "važi do". */
export const periodEndLabel = (s: LicenceState, trial?: boolean) =>
  trial && s === 'VALID'
    ? 'Probna verzija ističe: '
    : s === 'GRACE'
      ? 'Prelazni rok traje do: '
      : s === 'EXPIRED'
        ? 'Licenca je istekla: '
        : 'Licenca važi do: ';

/** Serbian plural: 1, 21, 31 ... dan (but 11 dana); everything else dana. */
export const dayWord = (n: number) => (n % 10 === 1 && n % 100 !== 11 ? 'dan' : 'dana');

export type BannerLevel = 'd14' | 'd7' | 'd1' | 'grace' | 'expired';
export type Banner = {
  tone: 'info' | 'warn' | 'danger';
  level: BannerLevel;
  text: string;
  role: 'status' | 'alert';
  /** Only the 14 and 7 day warnings may be closed for the session. */
  dismissible: boolean;
};

export const TONE_CLASS: Record<Banner['tone'], string> = {
  info: 'bg-blue-100 text-blue-900 dark:bg-blue-950 dark:text-blue-100',
  warn: 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-100',
  danger: 'bg-red-100 text-red-900 dark:bg-red-950 dark:text-red-100',
};

/** The single header message for this status, or null (no data = no banner, nothing invented). */
export function bannerFor(status: LicenceStatus | null | undefined, now: Date): Banner | null {
  if (!status) return null;
  if (status.state === 'NONE') {
    // Every request is refused with 402 no_entitlement, so the strip must say so too.
    return {
      tone: 'danger',
      level: 'expired',
      role: 'alert',
      dismissible: false,
      text: NO_LICENCE_TEXT,
    };
  }
  if (status.state === 'EXPIRED') {
    const blocked = isBlocked(status.state, status.reason);
    return {
      tone: 'danger',
      level: 'expired',
      role: 'alert',
      dismissible: false,
      text: blocked
        ? blockNotice(status.reason).text
        : 'Licenca je istekla. Izmene su zaključane, a deo pregleda može biti nedostupan.',
    };
  }
  if (status.state === 'GRACE') {
    const until = formatDate(status.graceUntil);
    return {
      tone: 'warn',
      level: 'grace',
      role: 'status',
      dismissible: false,
      text: until
        ? `Licenca je istekla, radite u prelaznom roku do ${until}`
        : 'Licenca je istekla, radite u prelaznom roku.',
    };
  }
  if (status.state === 'VALID') {
    const days = daysLeft(status.currentPeriodEnd, now);
    const level = warningLevel(days);
    if (days === null || level === 'expired') return null;
    if (level === 'none' && !(status.trial && days > 0)) return null;
    // Never null here: daysLeft parsed the same value, so the date parses too.
    const until = formatDate(status.currentPeriodEnd)!;
    // A trial always says so, from the first day; the 24 h warning below stays the louder one.
    if (status.trial && level !== 'd1') {
      return {
        tone: level === 'd7' ? 'warn' : 'info',
        level: level === 'none' ? 'd14' : level,
        role: 'status',
        dismissible: false,
        text: `Probna verzija, ističe za ${days} ${dayWord(days)}, ${until} Obnovite je na vreme.`,
      };
    }
    if (level === 'd1') {
      return {
        tone: 'danger',
        level,
        role: 'status',
        dismissible: false,
        text: `Licenca ističe u roku od 24 sata, ${until} Obnovite je danas.`,
      };
    }
    if (level === 'none') return null;
    return {
      tone: level === 'd7' ? 'warn' : 'info',
      level,
      role: 'status',
      dismissible: true,
      text: `Licenca ističe za ${days} ${dayWord(days)}, ${until} Obnovite je na vreme.`,
    };
  }
  return null;
}

/** Serbian text for a 402 from the licence guard; undefined for anything else (keep the server text). */
export function licenceErrorMessage(
  status: number,
  code: unknown,
  reason?: unknown
): string | undefined {
  if (status !== 402) return undefined;
  if (code === 'no_entitlement') return NO_LICENCE_TEXT;
  if (code === 'licence_blocked') {
    return blockNotice(typeof reason === 'string' ? reason : null).text;
  }
  if (code === 'subscription_expired') {
    return 'Licenca je istekla. Ova radnja nije dostupna dok se licenca ne obnovi. Pogledajte stranicu Licenca.';
  }
  // licence_blocked, no_entitlement, no code, or a code we do not know: a block, never the server text.
  return BLOCKED_TEXT;
}

/** mailto:/tel:/https: link for the configured support contact; null when unset or not recognisable. */
export function supportHref(raw: string): string | null {
  const v = raw.trim();
  if (/^(https:|mailto:|tel:)/i.test(v)) return v;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? `mailto:${v}` : null;
}
