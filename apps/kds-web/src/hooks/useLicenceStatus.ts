import { useCallback, useEffect, useRef } from 'react';
import { licenceApi } from '@/api/endpoints';
import { useKDSStore } from '@/stores/kdsStore';
import {
  isHardLock,
  licenceLockFromStatus,
  LICENCE_RECHECK_MIN_INTERVAL_MS,
  LICENCE_STATUS_POLL_INTERVAL_MS,
} from '@/utils/licenceLock';

/**
 * Reads GET /licence/status on mount and again every LICENCE_STATUS_POLL_INTERVAL_MS, measured on
 * the screen's own clock (`now`, already ticking every second) so the re-read adds no live timer.
 * A 402 or a success under the lock (`licenceRecheckSeq`) asks for an early re-read, at most once
 * per LICENCE_RECHECK_MIN_INTERVAL_MS, so a renewal lifts the banner within a minute.
 * EXPIRED / NONE lock the screen, VALID / GRACE lift the lock. Anything else (an offline read, a
 * body without a known `state`, the gateway's HTML fallback) says nothing about the licence and
 * changes nothing.
 */
export function useLicenceStatus(now: number): void {
  const setLicenceLocked = useKDSStore((s) => s.setLicenceLocked);
  const recheckSeq = useKDSStore((s) => s.licenceRecheckSeq);
  const lastCheck = useRef<{ wall: number; mono: number } | null>(null);
  const lastRequest = useRef(0);

  const check = useCallback(async () => {
    const request = ++lastRequest.current;
    const lockSeq = useKDSStore.getState().licenceLockSeq;
    try {
      const body: unknown = await licenceApi.status();
      // Stale: a newer read was sent, or a 402 locked after this one left. A late VALID must not
      // lift a block the cloud has since refused with.
      if (request !== lastRequest.current) return;
      if (useKDSStore.getState().licenceLockSeq !== lockSeq) return;
      const { state, reason } = (body ?? {}) as { state?: unknown; reason?: unknown };
      const lock = licenceLockFromStatus(state, reason);
      if (lock === undefined) return;
      // The gateway's own lock (423, e.g. a clock set back) is not the cloud's to judge: a VALID
      // here would lift it, the next board read would lock again, and so on (useBoardSync lifts it).
      if (useKDSStore.getState().licenceLockFromGateway) return;
      // A cloud older than #341 has no `reason` key and reports a block as EXPIRED/NONE, so there a
      // 402 that said "blocked" or "none" is more precise. With the key (even null) the status is
      // authoritative.
      if (lock !== null && reason === undefined && isHardLock(useKDSStore.getState().licenceLocked))
        return;
      setLicenceLocked(lock);
    } catch {
      /* unknown is not expired */
    }
  }, [setLicenceLocked]);

  useEffect(() => {
    // Due on either clock: `now` is wall-clock, so a clock set back would stall the re-read
    // forever; the monotonic one still counts. A clock jumped forward costs one extra read.
    const mono = performance.now();
    const last = lastCheck.current;
    if (
      last !== null &&
      now - last.wall < LICENCE_STATUS_POLL_INTERVAL_MS &&
      mono - last.mono < LICENCE_STATUS_POLL_INTERVAL_MS
    )
      return;
    lastCheck.current = { wall: now, mono };
    void check();
  }, [now, check]);

  useEffect(() => {
    if (recheckSeq === 0) return;
    const mono = performance.now();
    const last = lastCheck.current;
    if (last !== null && mono - last.mono < LICENCE_RECHECK_MIN_INTERVAL_MS) return;
    lastCheck.current = { wall: Date.now(), mono };
    void check();
  }, [recheckSeq, check]);
}
