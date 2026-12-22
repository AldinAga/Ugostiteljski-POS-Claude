import { daysLeft, isBlocked } from '@/lib/licence';
import type { LicenceStatus } from '@/types/licence';

/** Warn about renewal when this many days or fewer are left. */
export const RENEWAL_WARN_DAYS = 14;

/**
 * "22.12.2026. 14:05" in the browser's local time; null when the query never loaded (0).
 * This is when this browser last got the data, not a server-side licence check.
 */
export function formatRefreshedAt(updatedAtMs: number | null | undefined): string | null {
  if (!updatedAtMs || !Number.isFinite(updatedAtMs)) return null;
  const d = new Date(updatedAtMs);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}. ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Renewal call to action, or null when nothing needs doing. No contacts or prices are invented. */
export function renewalMessage(status: LicenceStatus, now: Date): string | null {
  // A block is already worded by the banner and the card (BLOCKED_TEXT); do not repeat it.
  if (isBlocked(status.state, (status as { reason?: string | null }).reason)) return null;
  switch (status.state) {
    case 'EXPIRED':
      return 'Licenca je istekla. Za obnovu se obratite podršci.';
    case 'GRACE':
      return 'Radite u prelaznom roku. Obnovite licencu pre njegovog isteka; za obnovu se obratite podršci.';
    case 'NONE':
      return 'Licenca nije aktivirana. Za aktivaciju se obratite podršci.';
    case 'VALID': {
      const days = daysLeft(status.currentPeriodEnd, now);
      return days !== null && days <= RENEWAL_WARN_DAYS
        ? 'Licenca uskoro ističe. Za obnovu se obratite podršci.'
        : null;
    }
  }
}
