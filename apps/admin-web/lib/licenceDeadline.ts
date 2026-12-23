import {
  dayWord,
  daysLeft,
  formatDate,
  isBlocked,
  periodEndLabel,
  warningLevel,
  type Banner,
} from '@/lib/licence';
import { lockedAfterExpiryText } from '@/lib/licenceCapabilities';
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
  const label = periodEndLabel(status.state);
  if (status.state === 'EXPIRED') {
    const ago = days < 0 ? `pre ${-days} ${dayWord(-days)}` : 'danas';
    return { label, date, countdown: ago, tone: 'danger', after: null };
  }
  const left = days > 0 ? `još ${days} ${dayWord(days)}` : null;
  if (grace) {
    return { label, date, countdown: left, tone: 'warn', after: lockedAfterExpiryText() };
  }
  const level = warningLevel(days);
  const tone =
    level === 'd1' ? 'danger' : level === 'd7' ? 'warn' : level === 'd14' ? 'info' : 'neutral';
  return {
    label,
    date,
    countdown: left,
    tone,
    after: days > 0 && days <= RENEWAL_WARN_DAYS ? lockedAfterExpiryText() : null,
  };
}
