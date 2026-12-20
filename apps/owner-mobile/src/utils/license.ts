/**
 * Pure helpers for the read-only "Licenca i pretplata" screen. Dates are compared as UTC
 * calendar days so the warning does not shift with the phone's time zone.
 */

export type LicenseState = 'VALID' | 'GRACE' | 'EXPIRED' | 'NONE';

export interface LicenseSummary {
  state: LicenseState;
  /** End of the paid period, ISO-8601 UTC (tenant_licence_state.current_period_end). */
  periodEnd: string | null;
  modules: Array<{ key: string; name: string }>;
  /** `limit: null` means unlimited. */
  limits: Array<{ key: string; label: string; limit: number | null; used: number | null }>;
}

export type WarningLevel = 'none' | 'notice' | 'urgent' | 'critical' | 'expired';

const DAY_MS = 86_400_000;
const utcDay = (ms: number) => Math.floor(ms / DAY_MS);

/** Whole UTC calendar days from `now` to `expiresAt` (0 = expires today); null if unparsable. */
export function daysUntilExpiry(expiresAt: string | null, now: Date): number | null {
  if (!expiresAt) return null;
  const end = Date.parse(expiresAt);
  if (Number.isNaN(end)) return null;
  return utcDay(end) - utcDay(now.getTime());
}

/** 14 -> notice, 7 -> urgent, 1 (and today) -> critical, before today -> expired. */
export function warningLevel(days: number): WarningLevel {
  if (days < 0) return 'expired';
  if (days <= 1) return 'critical';
  if (days <= 7) return 'urgent';
  if (days <= 14) return 'notice';
  return 'none';
}

export interface LicenseBanner {
  level: Exclude<WarningLevel, 'none'>;
  title: string;
  message: string;
}

export interface LicenseView {
  statusLabel: string;
  active: boolean;
  expiryText: string;
  banner: LicenseBanner | null;
  modules: string[];
  limits: Array<{ key: string; text: string }>;
}

function dayWord(n: number): string {
  // shortcut: only 1 vs the rest; warnings use 2-14 where "dana" is always right.
  return n === 1 ? 'dan' : 'dana';
}

function bannerFor(days: number): LicenseBanner | null {
  const level = warningLevel(days);
  switch (level) {
    case 'expired':
      return {
        level,
        title: 'Licenca je istekla',
        message: 'Licenca je istekla. Kontaktirajte podršku da biste je obnovili.',
      };
    case 'critical':
      return {
        level,
        title: days === 0 ? 'Licenca ističe danas' : 'Licenca ističe sutra',
        message: 'Obnovite pretplatu odmah da rad restorana ne bi bio prekinut.',
      };
    case 'urgent':
      return {
        level,
        title: `Licenca ističe za ${days} ${dayWord(days)}`,
        message: 'Obnovite pretplatu ove sedmice.',
      };
    case 'notice':
      return {
        level,
        title: `Licenca ističe za ${days} ${dayWord(days)}`,
        message: 'Planirajte obnovu pretplate.',
      };
    default:
      return null;
  }
}

function formatDay(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}.`;
}

export function buildLicenseView(s: LicenseSummary, now: Date): LicenseView {
  const days = daysUntilExpiry(s.periodEnd, now);
  const lapsed = s.state === 'EXPIRED' || s.state === 'NONE';
  // A lapsed server state wins over a future date: it is never shown as active.
  const banner = lapsed ? bannerFor(-1) : days === null ? null : bannerFor(days);
  const expired = banner?.level === 'expired';
  const active = !lapsed && !expired;
  return {
    statusLabel:
      s.state === 'NONE'
        ? 'Nema licence'
        : expired
          ? 'Istekla'
          : s.state === 'GRACE'
            ? 'Prekoračen rok plaćanja'
            : 'Aktivna',
    active,
    expiryText:
      s.periodEnd && days !== null
        ? `Važi do ${formatDay(s.periodEnd)}`
        : 'Datum isteka nije poznat',
    banner,
    modules: active ? s.modules.map((m) => m.name) : [],
    limits: s.limits.map((l) => ({
      key: l.key,
      text: `${l.label}: ${l.used ?? '–'} / ${l.limit === null ? 'bez ograničenja' : l.limit}`,
    })),
  };
}

export const licenseResourceKey = () => 'license';
