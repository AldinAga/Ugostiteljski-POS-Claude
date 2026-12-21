import { useCallback, useEffect } from 'react';
import { licenceApi } from '@/api/endpoints';
import { useKDSStore } from '@/stores/kdsStore';
import { useInterval } from '@/hooks/useInterval';
import { LICENCE_EXPIRED_STATES, LICENCE_STATUS_POLL_INTERVAL_MS } from '@/utils/licenceLock';

/**
 * Reads GET /licence/status and raises `licenceExpired` for EXPIRED / NONE. A failed read says
 * nothing about the licence (offline, or a cloud that has no such route yet), so it changes
 * nothing: the flag is only ever set or cleared by an answer.
 */
export function useLicenceStatus(): void {
  const setLicenceExpired = useKDSStore((s) => s.setLicenceExpired);
  const check = useCallback(async () => {
    try {
      const { state } = await licenceApi.status();
      setLicenceExpired(LICENCE_EXPIRED_STATES.includes(state));
    } catch {
      /* unknown is not expired */
    }
  }, [setLicenceExpired]);

  useEffect(() => {
    void check();
  }, [check]);
  useInterval(() => void check(), LICENCE_STATUS_POLL_INTERVAL_MS);
}
