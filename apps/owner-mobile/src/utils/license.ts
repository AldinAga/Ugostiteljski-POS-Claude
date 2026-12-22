/**
 * Pure helpers for the read-only "Licenca i pretplata" screen. Same contract and same
 * thresholds as admin-web (apps/admin-web/lib/licence.ts, GET /licence/status), so both
 * apps tell the owner the same thing about the same licence.
 */

export type LicenseState = 'VALID' | 'GRACE' | 'EXPIRED' | 'NONE';

export interface LicenseStatus {
  /** Typed as the contract, but the wire is not trusted: see isKnownState. */
  state: LicenseState;
  /** ISO-8601 UTC end of the paid period. */
  currentPeriodEnd: string | null;
  graceUntil: string | null;
  /** Module keys. No names are sent, so the screen shows the key as is. */
  modules: string[];
  /** Free-form keys; `null` = unlimited, an absent key = unknown. */
  limits: Record<string, number | null>;
  usage?: Partial<Record<string, number>>;
}

const KNOWN_STATES: readonly string[] = ['VALID', 'GRACE', 'EXPIRED', 'NONE'];

/** Only the four contract states are understood; anything else must not read as "active". */
export const isKnownState = (state: unknown): state is LicenseState =>
  typeof state === 'string' && KNOWN_STATES.includes(state);

export type WarningLevel = 'none' | 'd14' | 'd7' | 'd1' | 'expired';

const DAY_MS = 86_400_000;

/** Serbian names for known limit keys; any other key is shown raw. */
const LIMIT_LABELS: Record<string, string> = {
  locations: 'Lokacije',
  devices: 'Uređaji',
  users: 'Korisnici',
  installations: 'Instalacije',
  sms: 'SMS poruke',
};

/** Whole days until `iso`, rounded up (3 hours left is 1); <= 0 once passed; null if unparsable. */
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

/** dd.mm.gggg. in UTC, so the date does not depend on the phone's time zone. */
export function formatDay(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}.`;
}

export type BannerTone = 'notice' | 'urgent' | 'critical' | 'expired';
export interface LicenseBanner {
  tone: BannerTone;
  title: string;
  message: string;
}

const dayWord = (n: number) => (n === 1 ? 'dan' : 'dana');

function bannerFor(s: LicenseStatus, days: number | null): LicenseBanner | null {
  if (!isKnownState(s.state)) return null;
  const expired: LicenseBanner = {
    tone: 'expired',
    title: 'Licenca je istekla',
    message: 'Rad je ograničen. Obratite se vlasniku licence da je obnovi.',
  };
  if (s.state === 'EXPIRED' || s.state === 'NONE') {
    return s.state === 'NONE'
      ? { ...expired, title: 'Nema licence', message: 'Za ovaj restoran nije aktivirana licenca.' }
      : expired;
  }
  if (s.state === 'GRACE') {
    const until = formatDay(s.graceUntil);
    return {
      tone: 'critical',
      title: 'Prelazni rok',
      message: `Licenca je istekla, radite u prelaznom roku${until ? ` do ${until}` : ''}. Obnovite je što pre.`,
    };
  }
  const level = warningLevel(days);
  // The server is the source of truth: a VALID state with a past date (phone clock, lag) is not
  // turned into "expired" here. The date only drives the "expires in N days" warning.
  if (level === 'expired' || level === 'none' || days === null) return null;
  if (level === 'd1') {
    return {
      tone: 'critical',
      title: days === 1 ? 'Licenca ističe sutra' : 'Licenca ističe danas',
      message: 'Obnovite pretplatu odmah da rad restorana ne bi bio prekinut.',
    };
  }
  return {
    tone: level === 'd7' ? 'urgent' : 'notice',
    title: `Licenca ističe za ${days} ${dayWord(days)}`,
    message: level === 'd7' ? 'Obnovite pretplatu ove sedmice.' : 'Planirajte obnovu pretplate.',
  };
}

export interface LicenseView {
  statusLabel: string;
  /** False for a state we do not understand: the screen then shows no modules. */
  known: boolean;
  active: boolean;
  expiryText: string;
  banner: LicenseBanner | null;
  /** Raw module keys, nothing hidden or renamed. Empty when the licence is not active. */
  modules: string[];
  /** False when the state is unknown or lapsed: no limits section, not even "none defined". */
  showLimits: boolean;
  limits: Array<{ key: string; label: string; text: string }>;
}

/** Empty when there is nothing true to say; the screen then hides the line. */
function expiryTextFor(
  s: LicenseStatus,
  known: boolean,
  end: string | null,
  days: number | null
): string {
  if (!known) return '';
  if (s.state === 'VALID') {
    if (!end) return 'Datum isteka nije poznat';
    // The server says valid but the date is past (phone clock, lag): do not print a past "valid until".
    return days !== null && days <= 0 ? 'Server javlja da licenca važi' : `Važi do ${end}`;
  }
  // EXPIRED, NONE, GRACE: never "Važi do"; a date is shown only when it really is in the past.
  return end && days !== null && days <= 0 ? `Istekla ${end}` : '';
}

export function buildLicenseView(s: LicenseStatus, now: Date): LicenseView {
  const days = daysLeft(s.currentPeriodEnd, now);
  const banner = bannerFor(s, days);
  const known = isKnownState(s.state);
  const lapsed = banner?.tone === 'expired';
  const active = known && !lapsed && s.state !== 'GRACE' && s.state !== 'NONE';
  const end = formatDay(s.currentPeriodEnd);
  const usage = s.usage ?? {};
  return {
    known,
    statusLabel: !known
      ? 'Stanje licence trenutno nije poznato'
      : s.state === 'NONE'
        ? 'Nema licence'
        : lapsed
          ? 'Licenca je istekla'
          : s.state === 'GRACE'
            ? 'Prelazni rok'
            : 'Licenca je aktivna',
    active,
    expiryText: expiryTextFor(s, known, end, days),
    banner,
    // Array.isArray: the wire is not trusted, a string would crash the screen's map().
    modules: lapsed || !known || !Array.isArray(s.modules) ? [] : s.modules,
    showLimits: known && !lapsed,
    // A lapsed or unknown licence carries no limits; "no limits defined" would read as unlimited.
    limits:
      lapsed || !known
        ? []
        : Object.entries(s.limits ?? {}).map(([key, limit]) => {
            const used = usage[key];
            const text =
              limit === null
                ? 'bez ograničenja'
                : typeof used === 'number'
                  ? `${used} od ${limit}`
                  : `najviše ${limit}`;
            return { key, label: LIMIT_LABELS[key] ?? key, text };
          }),
  };
}

export const licenseResourceKey = () => 'license';

/** Theme colour key for a banner; both are AA text colours on surface/background in both themes. */
export const toneColorKey = (tone: BannerTone): 'warning' | 'error' =>
  tone === 'notice' ? 'warning' : 'error';
