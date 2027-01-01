import {
  dayWord,
  daysLeft,
  formatDate,
  isBlocked,
  periodEndLabel,
  warningLevel,
  type Banner,
} from '@/lib/licence';
import { lockedAfterGraceText } from '@/lib/licenceCapabilities';
import { RENEWAL_WARN_DAYS } from '@/lib/licenceScreen';
import type { LicenceStatus } from '@/types/licence';

export type Deadline = {
  /** Lead-in, e.g. "Licenca važi do: ". */
  label: string;
  date: string;
  /** "još 14 dana", "pre 20 dana", "danas"; null when a count would mislead. */
  countdown: string | null;
  tone: Banner['tone'] | 'neutral';
  /** What gets locked once it runs out; only while the end is close or in the grace period. */
  after: string | null;
};

/**
 * The prominent "valid until / days left" block of the licence card. Day counts come from
 * daysLeft (rounded up, so 25 hours left reads "2 dana"). A block and "no licence" carry no
 * dates from the server, so they have no deadline.
 */
export function deadlineFor(status: LicenceStatus, now: Date): Deadline | null {
  if (status.state === 'NONE' || isBlocked(status.state, status.reason)) return null;
  const grace = status.state === 'GRACE';
  const iso = grace ? status.graceUntil : status.currentPeriodEnd;
  const date = formatDate(iso);
  const days = daysLeft(iso, now);
  if (!date || days === null) return null;
  const label = periodEndLabel(status.state, status.trial);
  if (status.state === 'EXPIRED') {
    // Calendar days in Belgrade, the same zone as the printed date: 23 h ago can be yesterday.
    const ago = calendarDaysAgo(iso as string, now);
    // An end still in the future next to an "expired" reason is contradictory data: no count.
    const text = days > 0 ? null : ago > 0 ? `pre ${ago} ${dayWord(ago)}` : 'danas';
    return { label, date, countdown: text, tone: 'danger', after: null };
  }
  const left = days > 0 ? `još ${days} ${dayWord(days)}` : null;
  if (grace) {
    return { label, date, countdown: left, tone: 'warn', after: lockedAfterGraceText() };
  }
  const level = warningLevel(days);
  const tone =
    level === 'd1' ? 'danger' : level === 'd7' ? 'warn' : level === 'd14' ? 'info' : 'neutral';
  return {
    label,
    date,
    countdown: left,
    tone,
    after: days > 0 && days <= RENEWAL_WARN_DAYS ? afterPeriodText(status.graceUntil) : null,
  };
}

/** After the paid period comes the grace period (everything works), and only then the lock. */
function afterPeriodText(graceUntil: string | null | undefined): string {
  const until = formatDate(graceUntil);
  const grace = `Posle isteka sledi prelazni rok${until ? ` do ${until}` : ''}, u kojem sve i dalje radi.`;
  return `${grace} ${lockedAfterGraceText()}`;
}

const BELGRADE_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Belgrade',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const dayIndex = (d: Date) => {
  const [y, m, day] = BELGRADE_DAY.format(d).split('-').map(Number);
  return Date.UTC(y, m - 1, day) / 86_400_000;
};

/** Whole Belgrade calendar days from `iso` to `now`; 0 when the same day or in the future. */
function calendarDaysAgo(iso: string, now: Date): number {
  return Math.max(0, dayIndex(now) - dayIndex(new Date(iso)));
}
