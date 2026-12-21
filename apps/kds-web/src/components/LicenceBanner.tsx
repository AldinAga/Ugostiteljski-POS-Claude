import { useKDSStore } from '@/stores/kdsStore';
import { useLicenceStatus } from '@/hooks/useLicenceStatus';
import { LICENCE_LOCK_MESSAGES } from '@/utils/licenceLock';
import styles from '@/routes/Station.module.css';

/**
 * The licence lock, from a 402 or from /licence/status. Always mounted so screen readers announce
 * the text when it appears. `now` is the screen's ticking clock; it paces the status re-read.
 */
export function LicenceBanner({ now }: { now: number }) {
  useLicenceStatus(now);
  const lock = useKDSStore((s) => s.licenceLocked);
  return (
    <div role="alert" className={lock ? styles.warningText : undefined}>
      {lock ? LICENCE_LOCK_MESSAGES[lock] : ''}
    </div>
  );
}
