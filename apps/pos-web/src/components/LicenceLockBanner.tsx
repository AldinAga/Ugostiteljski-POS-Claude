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
 * The re-check asks each side that refused. A cloud 402 asks GET /licence/status, which cloud-api
 * answers even when locked, and only VALID or GRACE clears it. A gateway 423 asks the gateway to
 * evaluate again (POST /api/entitlement/refresh) and only `hardLock.isLocked: false` clears it. Any other
 * answer, or none, leaves that lock in place.
 */
export function LicenceLockBanner() {
  const lock = useLicenceLockStore((s) => s.lock);
  const [checking, setChecking] = useState(false);

  if (!lock) return null;

  async function recheck() {
    setChecking(true);
    const { cloud, gateway, clear } = useLicenceLockStore.getState();
    // Each side that refused is asked on its own; one lifting does not lift the other.
    if (gateway) {
      try {
        // The gateway's hard lock is its own verdict on its own licence copy. Ask it to fetch the
        // licence again and evaluate (exempt from the lock, so reachable while it is on; throttled,
        // so a 429 just leaves the lock in place).
        const state = await gatewayClient.post<{ hardLock?: { isLocked?: boolean } }>(
          '/api/entitlement/refresh'
        );
        if (state.hardLock?.isLocked === false) clear('gateway');
      } catch {
        // Still refused or unreachable: the lock stays and the banner keeps saying so.
      }
    }
    if (cloud) {
      try {
        const status = await apiClient.get<{ state?: string }>('/licence/status');
        if (status.state === 'VALID' || status.state === 'GRACE') clear('cloud');
      } catch {
        // Same: the lock stays.
      }
    }
    setChecking(false);
  }

  return (
    <div className="banner banner--error" role="alert" data-testid="licence-lock-banner">
      <span id="licence-lock-message">{licenceLockMessage(lock)}</span>
      <TouchButton variant="secondary" size="sm" disabled={checking} onClick={() => void recheck()}>
        {checking ? 'Provera…' : 'Proveri ponovo'}
      </TouchButton>
    </div>
  );
}
