import { useState } from 'react';
import { apiClient } from '@/api/client';
import { useLicenceLockStore } from '@/stores/licenceLock';
import { licenceLockMessage } from '@/utils/licenceLock';
import { TouchButton } from './TouchButton';

/**
 * Says why new bills and new items are closed while the licence is locked, and lets the cashier
 * re-check after the owner renewed it. Renders nothing while nothing has been refused.
 *
 * The re-check asks GET /licence/status, which cloud-api answers even when locked. Only a usable
 * state (VALID or GRACE) clears the lock; any other answer, or none, leaves it in place.
 */
export function LicenceLockBanner() {
  const lock = useLicenceLockStore((s) => s.lock);
  const clear = useLicenceLockStore((s) => s.clear);
  const [checking, setChecking] = useState(false);

  if (!lock) return null;

  async function recheck() {
    setChecking(true);
    try {
      const status = await apiClient.get<{ state?: string }>('/licence/status');
      if (status.state === 'VALID' || status.state === 'GRACE') clear();
    } catch {
      // Still refused or unreachable: the lock stays and the banner keeps saying so.
    } finally {
      setChecking(false);
    }
  }

  return (
    <div className="banner banner--error" role="alert" data-testid="licence-lock-banner">
      {licenceLockMessage(lock)}
      <TouchButton variant="secondary" size="sm" disabled={checking} onClick={() => void recheck()}>
        {checking ? 'Provera…' : 'Proveri ponovo'}
      </TouchButton>
    </div>
  );
}
