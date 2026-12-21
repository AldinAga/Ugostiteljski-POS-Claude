import { useKDSStore } from '@/stores/kdsStore';
import { useLicenceStatus } from '@/hooks/useLicenceStatus';
import { LICENCE_EXPIRED_NOTICE, LICENCE_LOCK_MESSAGE } from '@/utils/licenceLock';
import styles from '@/routes/Station.module.css';

/**
 * Expired licence, as information: orders stay and can be finished. A 402 on an action or a read
 * is the cloud actually refusing, so that one is an alert; the status notice is only a status.
 */
export function LicenceBanner() {
  useLicenceStatus();
  const locked = useKDSStore((s) => s.licenceLocked);
  const expired = useKDSStore((s) => s.licenceExpired);
  if (locked)
    return (
      <div role="alert" className={styles.errorText}>
        {LICENCE_LOCK_MESSAGE}
      </div>
    );
  if (expired)
    return (
      <div role="status" className={styles.errorText}>
        {LICENCE_EXPIRED_NOTICE}
      </div>
    );
  return null;
}
