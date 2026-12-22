import { useKDSStore } from '@/stores/kdsStore';
import { useLicenceStatus } from '@/hooks/useLicenceStatus';
import { licenceLockMessage } from '@/utils/licenceLock';
import styles from '@/routes/Station.module.css';

/**
 * The licence lock, from a 402 or from /licence/status. Always mounted so screen readers announce
 * the text when it appears; a lasting state, so polite, not an alert. `now` is the screen's ticking
 * clock; it paces the status re-read. `boardLoaded`: the screen's last read succeeded, the only
 * case in which an expired licence may promise reading.
 */
export function LicenceBanner({ now, boardLoaded }: { now: number; boardLoaded: boolean }) {
  useLicenceStatus(now);
  const lock = useKDSStore((s) => s.licenceLocked);
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="licence-banner"
      className={lock ? styles.warningText : undefined}
    >
      {lock ? licenceLockMessage(lock, boardLoaded) : ''}
    </div>
  );
}
