import { useState } from 'react';
import { apiClient } from '@/api/client';
import { gatewayClient } from '@/api/gatewayClient';
import { useLicenceLockStore } from '@/stores/licenceLock';
import { licenceLockMessage } from '@/utils/licenceLock';
import { TouchButton } from './TouchButton';

/**
 * Says why new bills and new items are closed while the licence is locked, and lets the cashier
 * re-check after the owner renewed it. Renders nothing while nothing has been refused.
 *
 * The re-check asks the side that refused. A cloud 402 asks GET /licence/status, which cloud-api
 * answers even when locked, and only VALID or GRACE clears it. A gateway 423 asks the gateway to
 * evaluate again (POST /api/hard-lock/refresh) and only `isLocked: false` clears it. Any other
 * answer, or none, leaves the lock in place.
 */
export function LicenceLockBanner() {
  const lock = useLicenceLockStore((s) => s.lock);
  const clear = useLicenceLockStore((s) => s.clear);
  const [checking, setChecking] = useState(false);

  if (!lock) return null;

  async function recheck() {
    setChecking(true);
    try {
      if (lock?.source === 'gateway') {
        // The gateway's hard lock is its own verdict on its own licence copy; the cloud saying
        // VALID does not lift it. Ask the gateway to evaluate again (allowed while locked).
        const state = await gatewayClient.post<{ isLocked?: boolean }>('/api/hard-lock/refresh');
        if (state.isLocked === false) clear();
      } else {
        const status = await apiClient.get<{ state?: string }>('/licence/status');
        if (status.state === 'VALID' || status.state === 'GRACE') clear();
      }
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
