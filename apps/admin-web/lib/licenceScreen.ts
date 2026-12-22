import { daysLeft } from '@/lib/licence';
import type { LicenceStatus } from '@/types/licence';

/** "22.12.2026. 14:05" in the viewer's local time; null when the query has never succeeded (0). */
export function formatCheckedAt(updatedAtMs: number | null | undefined): string | null {
  if (!updatedAtMs || !Number.isFinite(updatedAtMs)) return null;
  const d = new Date(updatedAtMs);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()}. ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** Renewal call to action, or null when nothing needs doing. No contacts or prices are invented. */
export function renewalMessage(status: LicenceStatus, now: Date): string | null {
  // `reason` is optional on the wire; anything but 'expired' on an EXPIRED row is a block, not a lapse.
  const reason = (status as { reason?: string | null }).reason;
  if (status.state === 'EXPIRED' && reason !== 'expired') {
    return 'Licenca je blokirana. Za odblokiranje se obratite podršci.';
  }
  switch (status.state) {
    case 'EXPIRED':
      return 'Licenca je istekla. Za obnovu se obratite podršci.';
    case 'GRACE':
      return 'Radite u prelaznom roku. Obnovite licencu pre njegovog isteka; za obnovu se obratite podršci.';
    case 'NONE':
      return 'Licenca nije aktivirana. Za aktivaciju se obratite podršci.';
    case 'VALID': {
      const days = daysLeft(status.currentPeriodEnd, now);
      return days !== null && days <= 14
        ? 'Licenca uskoro ističe. Za obnovu se obratite podršci.'
        : null;
    }
  }
}
