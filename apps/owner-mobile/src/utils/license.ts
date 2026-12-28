/**
 * Pure helpers for the read-only "Licenca i pretplata" screen. Same contract and same
 * thresholds as admin-web (apps/admin-web/lib/licence.ts, GET /licence/status), so both
 * apps tell the owner the same thing about the same licence.
 */

import {
  NO_LICENCE_TEXT,
  REASON_TEXTS,
  normalizeReason,
  type LicenceReason,
} from '../licence/reasonTexts';

export type LicenseState = 'VALID' | 'GRACE' | 'EXPIRED' | 'NONE';

export interface LicenseStatus {
  /** Typed as the contract, but the wire is not trusted: see isKnownState. */
  state: LicenseState;
  /** ISO-8601 UTC end of the paid period. */
  currentPeriodEnd: string | null;
  graceUntil: string | null;
  /** Why an EXPIRED state is EXPIRED (expired, suspended, revoked, cancelled). Untrusted wire value. */
  reason?: unknown;
  /** Module keys. No names are sent, so the screen shows the key as is. */
  modules: string[];
  /** Free-form keys; `null` = unlimited, an absent key = unknown. */
  limits: Record<string, number | null>;
  usage?: Partial<Record<string, number>>;
  /** GET /licence/status `trial` (cloud-api PR 668). Untrusted wire value: only `=== true` counts, absent means not a trial. */
  trial?: boolean;
}

const isTrial = (s: LicenseStatus): boolean => s.state === 'VALID' && (s.trial as unknown) === true;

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

/** 01:00 UTC on the last Sunday of the month: when EU summer time starts (March) and ends (October). */
function lastSundayAt01Utc(year: number, month: number): number {
  const lastDay = new Date(Date.UTC(year, month + 1, 0));
  return Date.UTC(year, month, lastDay.getUTCDate() - lastDay.getUTCDay(), 1);
}

/**
 * Europe/Belgrade's offset from UTC in ms: +1 h in winter, +2 h from the last Sunday of March to
 * the last Sunday of October. Worked out by hand because Hermes may lack the ICU data for
 * `timeZone` (see freshness.ts); the licence is the shop's, so its dates follow the shop's day.
 */
function belgradeOffsetMs(at: Date): number {
  const t = at.getTime();
  const year = at.getUTCFullYear();
  const summer = t >= lastSundayAt01Utc(year, 2) && t < lastSundayAt01Utc(year, 9);
  return (summer ? 2 : 1) * 3_600_000;
}

/** dd.mm.gggg. in Europe/Belgrade, whatever time zone the phone is set to. */
export function formatDay(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  // Shift to Belgrade wall-clock time, then read it with the UTC getters.
  const local = new Date(d.getTime() + belgradeOffsetMs(d));
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(local.getUTCDate())}.${p(local.getUTCMonth() + 1)}.${local.getUTCFullYear()}.`;
}

export type BannerTone = 'notice' | 'urgent' | 'critical' | 'expired';
export interface LicenseBanner {
  tone: BannerTone;
  title: string;
  message: string;
}

/** Same threshold as admin-web (licence.ts d7): from here the banner names the date. */
const WARN_DATE_DAYS = 7;

/** Belgrade calendar days from now to the end date (0 = same day); null if unparsable. */
function calendarDaysLeft(iso: string | null | undefined, now: Date): number | null {
  const end = iso ? Date.parse(iso) : NaN;
  if (Number.isNaN(end)) return null;
  const dayNo = (ms: number) => Math.floor((ms + belgradeOffsetMs(new Date(ms))) / DAY_MS);
  return dayNo(end) - dayNo(now.getTime());
}

const dayWord = (n: number) => (n === 1 ? 'dan' : 'dana');

const TRIAL_WARN_DAYS = 14;

/** "ističe danas" / "ističe sutra" / "ističe dd.mm.gggg." (7 days or less) / "ističe za N dana", by Belgrade calendar days. */
function trialWhen(cal: number | null, iso: string | null, days: number | null): string {
  if (cal === null) return `ističe za ${days} ${dayWord(days ?? 0)}`;
  if (cal <= 0) return 'ističe danas';
  if (cal === 1) return 'ističe sutra';
  if (cal <= WARN_DATE_DAYS) return `ističe ${formatDay(iso)}`;
  return `ističe za ${cal} ${dayWord(cal)}`;
}

/** Cached answers older than this are not confirmed any more. */
const MAX_CACHE_AGE_MS = 7 * DAY_MS;
/** NTP steps and drift: a phone clock this far behind the fetch time is still plausible. */
const CLOCK_SKEW_MS = 60_000;

export interface LicenseContext {
  /** True when the data on screen comes from the cache, whatever the cause (no connection, 5xx, empty answer). */
  offline?: boolean;
  /** When the data was fetched (ms); a phone clock before it, or too far after it, is not trusted. */
  fetchedAt?: number | null;
}

const reasonOf = (s: LicenseStatus): LicenceReason =>
  s.state === 'EXPIRED' ? normalizeReason(s.reason) : 'unknown';

function bannerFor(
  s: LicenseStatus,
  now: Date,
  days: number | null,
  graceOver: boolean,
  suppressed: boolean,
  unconfirmed: boolean
): LicenseBanner | null {
  if (!isKnownState(s.state) || suppressed) return null;
  const expired: LicenseBanner = {
    tone: 'expired',
    // The server sends EXPIRED for suspended too (docs/owner-mobile-license-backend-needs.md), so no "istekla".
    title: 'Licenca nije aktivna',
    message: 'Rad je ograničen. Obratite se vlasniku licence.',
  };
  if (graceOver) {
    return {
      ...expired,
      title: 'Licenca je istekla',
      message:
        'Prelazni rok je prošao. Rad je ograničen. Obratite se vlasniku licence da je obnovi.',
    };
  }
  if (s.state === 'EXPIRED' || s.state === 'NONE') {
    if (s.state === 'NONE')
      return {
        ...expired,
        title: NO_LICENCE_TEXT.title,
        message: NO_LICENCE_TEXT.body,
      };
    // Only the server's reason names the cause; without one the generic text stays.
    const why = reasonOf(s);
    return why === 'unknown'
      ? expired
      : { ...expired, title: REASON_TEXTS[why].title, message: REASON_TEXTS[why].body };
  }
  if (s.state === 'GRACE') {
    const until = formatDay(s.graceUntil);
    return {
      tone: 'critical',
      title: 'Prelazni rok',
      message: `Licenca je istekla, radite u prelaznom roku${until ? ` do ${until}` : ''}. Obnovite je što pre.`,
    };
  }
  const trial = isTrial(s);
  const baseLevel = warningLevel(days);
  // The server is the source of truth: a VALID state with a past date (phone clock, lag) is not
  // turned into "expired" here. The date only drives the "expires in N days" warning.
  if (baseLevel === 'expired' || baseLevel === 'none' || days === null) return null;
  // Whole Belgrade calendar days, not 24 h steps: the owner reads "today", "tomorrow" or a date.
  const cal = calendarDaysLeft(s.currentPeriodEnd, now);
  const level: WarningLevel =
    cal === null ? baseLevel : cal <= 1 ? 'd1' : cal <= WARN_DATE_DAYS ? 'd7' : 'd14';
  // A cached VALID keeps its warning, marked as unconfirmed data (never green).
  const note = unconfirmed ? ' Podatak nije potvrđen sa servera.' : '';
  if (trial) {
    // A trial names itself and warns from 13 calendar days out (a paid licence from 14).
    if (cal !== null && cal >= TRIAL_WARN_DAYS) return null;
    return {
      tone: level === 'd1' ? 'critical' : level === 'd7' ? 'urgent' : 'notice',
      title: `Probna licenca ${trialWhen(cal, s.currentPeriodEnd, days)}`,
      message: `Za nastavak rada izaberite pretplatu pre isteka probnog perioda.${note}`,
    };
  }
  if (level === 'd1') {
    return {
      tone: 'critical',
      title: cal === 1 ? 'Licenca ističe sutra' : 'Licenca ističe danas',
      message: `Obnovite pretplatu odmah da rad restorana ne bi bio prekinut.${note}`,
    };
  }
  if (level === 'd7') {
    return {
      tone: 'urgent',
      title: `Licenca ističe ${formatDay(s.currentPeriodEnd)}`,
      message: `Obnovite pretplatu ove sedmice.${note}`,
    };
  }
  return {
    tone: 'notice',
    title: `Licenca ističe za ${days} ${dayWord(days)}`,
    message: `Planirajte obnovu pretplate.${note}`,
  };
}

export interface LicenseView {
  statusLabel: string;
  /** False for a state we do not understand: the screen then shows no modules. */
  known: boolean;
  active: boolean;
  /** True when the answer is cached or clock-doubtful: the screen marks the modules as unconfirmed. */
  unconfirmed: boolean;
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
  days: number | null,
  unconfirmed: boolean,
  suppressed: boolean
): string {
  if (!known || suppressed) return '';
  if (s.state === 'VALID') {
    if (!end) return 'Datum isteka nije poznat';
    // Cached: the date is shown as last known data, never as confirmed.
    if (unconfirmed) return days !== null && days <= 0 ? '' : `Važi do ${end} (nepotvrđeno)`;
    // Online and valid but the date is past (phone clock, lag): do not print a past "valid until".
    return days !== null && days <= 0
      ? 'Licenca je aktivna, datum isteka nije potvrđen'
      : `Važi do ${end}`;
  }
  // EXPIRED, NONE, GRACE: never "Važi do"; a date is shown only when it really is in the past.
  if (!end || days === null || days > 0) return '';
  return s.state === 'EXPIRED' ? `Plaćeni period je završen ${end}` : `Istekla ${end}`;
}

export function buildLicenseView(
  s: LicenseStatus,
  now: Date,
  ctx: LicenseContext = {}
): LicenseView {
  const days = daysLeft(s.currentPeriodEnd, now);
  const known = isKnownState(s.state);
  const nowMs = now.getTime();
  const fetched = typeof ctx.fetchedAt === 'number' ? ctx.fetchedAt : null;
  const clockBack = fetched !== null && nowMs < fetched - CLOCK_SKEW_MS;
  const tooOld = fetched !== null && nowMs - fetched > MAX_CACHE_AGE_MS;
  const graceDays = daysLeft(s.graceUntil, now);
  const graceMs = s.graceUntil ? Date.parse(s.graceUntil) : NaN;
  // The server saw the grace window still running (graceUntil after the fetch) and it has ended
  // since. A graceUntil at or before the fetch time contradicts the answer: unconfirmed, not expired.
  const graceSeen = fetched === null || graceMs > fetched;
  const graceOver =
    s.state === 'GRACE' && !clockBack && graceSeen && graceDays !== null && graceDays <= 0;
  const graceContradiction =
    s.state === 'GRACE' && fetched !== null && !Number.isNaN(graceMs) && graceMs <= fetched;
  const modulesOk = Array.isArray(s.modules);
  // Cached or clock-doubtful VALID/GRACE: we cannot say it is still true, so nothing green.
  const unconfirmed =
    known &&
    (s.state === 'VALID' || s.state === 'GRACE') &&
    !graceOver &&
    (clockBack ||
      tooOld ||
      graceContradiction ||
      !modulesOk ||
      // Cached VALID is never green: it cannot be confirmed until the server answers again.
      (s.state === 'VALID' && ctx.offline === true));
  const dateOk = days === null || days > 0;
  const ageDays = fetched === null ? null : Math.max(0, Math.floor((nowMs - fetched) / DAY_MS));
  const cachedAging =
    unconfirmed &&
    s.state === 'VALID' &&
    ctx.offline === true &&
    !clockBack &&
    !tooOld &&
    modulesOk &&
    dateOk &&
    ageDays !== null;
  // Only a VALID answer on a trusted phone clock keeps its date and warning while unconfirmed.
  const suppressed = unconfirmed && !(s.state === 'VALID' && !clockBack);
  const banner = bannerFor(s, now, days, graceOver, suppressed, unconfirmed);
  const lapsed = banner?.tone === 'expired';
  const active = known && !lapsed && !unconfirmed && s.state !== 'GRACE' && s.state !== 'NONE';
  const end = formatDay(s.currentPeriodEnd);
  const usage = s.usage ?? {};
  return {
    known,
    statusLabel: !known
      ? 'Stanje licence trenutno nije poznato'
      : s.state === 'NONE'
        ? NO_LICENCE_TEXT.title
        : unconfirmed
          ? cachedAging
            ? `Licenca je aktivna (poslednja provera ${ageDays === 0 ? 'danas' : `pre ${ageDays} ${dayWord(ageDays!)}`}, nije potvrđeno)`
            : 'Stanje se ne može potvrditi'
          : graceOver
            ? 'Licenca je istekla'
            : lapsed
              ? (banner?.title ?? 'Licenca nije aktivna')
              : s.state === 'GRACE'
                ? 'Prelazni rok'
                : isTrial(s)
                  ? `Probna licenca, ${trialWhen(calendarDaysLeft(s.currentPeriodEnd, now), s.currentPeriodEnd, days)}`
                  : 'Licenca je aktivna',
    active,
    unconfirmed,
    expiryText: expiryTextFor(s, known, end, days, unconfirmed, suppressed),
    banner,
    // Array.isArray: the wire is not trusted, a string would crash the screen's map().
    modules:
      lapsed || !known || !Array.isArray(s.modules)
        ? []
        : s.modules.filter((m): m is string => typeof m === 'string'),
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
