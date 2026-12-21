import { useCallback, useEffect, useRef } from 'react';
import { licenceApi } from '@/api/endpoints';
import { useKDSStore } from '@/stores/kdsStore';
import { licenceLockFromStatus, LICENCE_STATUS_POLL_INTERVAL_MS } from '@/utils/licenceLock';

/**
 * Reads GET /licence/status on mount and again every LICENCE_STATUS_POLL_INTERVAL_MS, measured on
 * the screen's own clock (`now`, already ticking every second) so the re-read adds no live timer.
 * EXPIRED / NONE lock the screen, VALID / GRACE lift the lock. Anything else (an offline read, a
 * body without a known `state`, the gateway's HTML fallback) says nothing about the licence and
 * changes nothing.
 */
export function useLicenceStatus(now: number): void {
  const setLicenceLocked = useKDSStore((s) => s.setLicenceLocked);
  const lastCheck = useRef<number | null>(null);

  const check = useCallback(async () => {
    try {
      const body: unknown = await licenceApi.status();
      const lock = licenceLockFromStatus((body as { state?: unknown } | null)?.state);
      if (lock !== undefined) setLicenceLocked(lock);
    } catch {
      /* unknown is not expired */
    }
  }, [setLicenceLocked]);

  useEffect(() => {
    if (lastCheck.current !== null && now - lastCheck.current < LICENCE_STATUS_POLL_INTERVAL_MS)
      return;
    lastCheck.current = now;
    void check();
  }, [now, check]);
}
