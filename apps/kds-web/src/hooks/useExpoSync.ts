import { useCallback, useEffect, useRef, useState } from 'react';
import { expoApi } from '@/api/endpoints';
import { useInterval } from '@/hooks/useInterval';
import { useKDSStore } from '@/stores/kdsStore';
import {
  cloudFailureMessage,
  isConnectionOutage,
  isDevicePendingBody,
  DEVICE_PENDING_MESSAGE,
} from '@/utils/deviceRejected';
import { boardCacheKey, loadBoardCache, saveBoardCache } from '@/utils/boardCache';
import {
  isGatewayLock,
  isHardLock,
  licenceLockOf,
  LICENCE_LOCK_POLL_INTERVAL_MS,
} from '@/utils/licenceLock';
import { logger } from '@/utils/logger';
import { ExpoOrder } from '@/types/kds';

export const EXPO_POLL_INTERVAL_MS = 3000;

/**
 * Read-only expo feed.
 * shortcut: polling at 3 s is enough for a read-only view; upgrade to the
 * `board:changed` push if load matters.
 */
export function useExpoSync(locationId: string | null) {
  const [orders, setOrders] = useState<ExpoOrder[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
  /** The last read was refused by the licence lock (the banner explains it, not `error`). */
  const [refused, setRefused] = useState(false);
  /** The last read failed because the link is gone (not a 401/500/pending): only then the alarm. */
  const [outage, setOutage] = useState(false);
  /** Orders on screen are the saved snapshot from this time, not live. */
  const [cachedAt, setCachedAt] = useState<number | null>(null);
  /** The gateway answered from its own copy: not live. since is the time of the copy it had. */
  const [localCopy, setLocalCopy] = useState<{ since: string | null; empty: boolean } | null>(null);

  // Holds the locationId the latest fetch belongs to; cleared on unmount, so a
  // response for a previous location (or after unmount) is dropped.
  const currentLocation = useRef<string | null>(null);
  const loadedLive = useRef(false);

  // Polls must not overlap: a slow response would otherwise be raced by the next tick.
  const inFlight = useRef(false);

  const fetchExpo = useCallback(async () => {
    const lid = currentLocation.current;
    if (!lid || inFlight.current) return;
    inFlight.current = true;
    try {
      const res = await expoApi.get(lid);
      if (currentLocation.current !== lid) return;
      // The gateway served again, so its own lock goes (first: a hard one would hide this answer).
      // A cloud lock stays for the status read.
      useKDSStore.getState().liftGatewayLock();
      if (isHardLock(useKDSStore.getState().licenceLocked)) {
        // Served anyway: the cloud answers, so no lock poll and no error; but nothing is shown or
        // saved until the status re-read this asks for lifts the lock.
        setRefused(false);
        setOutage(false);
        setError(null);
        useKDSStore.getState().recheckLicenceIfLocked();
        return;
      }
      loadedLive.current = true;
      setOrders(res.orders);
      setError(null);
      setRefused(false);
      setOutage(false);
      setCachedAt(null);
      setLastUpdatedAt(Date.now());
      if (res.source === 'local') {
        setLocalCopy({ since: res.lastSyncedAt ?? null, empty: res.mirrorEmpty === true });
        // Not saved: a local answer is already a copy, and an empty unknown must not replace a snapshot.
      } else {
        setLocalCopy(null);
        saveBoardCache(boardCacheKey(lid, 'expo'), res.orders);
      }
      useKDSStore.getState().recheckLicenceIfLocked();
    } catch (err) {
      if (currentLocation.current !== lid) return;
      const lock = licenceLockOf(err);
      // Locked first: a hard lock has already dropped the saved copy read below. Only a hard gateway
      // lock is the gateway's own (the next served read lifts it); a soft one (the generic 423 says
      // "expired" for a cancelled licence too) is left to the status read, which may block.
      if (lock) useKDSStore.getState().lockLicence(lock, isGatewayLock(err) && isHardLock(lock));
      // A hard lock (from this read or an earlier one) shows no snapshot either.
      if (!loadedLive.current && !isHardLock(useKDSStore.getState().licenceLocked)) {
        const cached = loadBoardCache<ExpoOrder[]>(boardCacheKey(lid, 'expo'));
        if (cached && Array.isArray(cached.data)) {
          setOrders(cached.data);
          setCachedAt(cached.savedAt);
        }
      }
      if (lock) {
        // The cloud is up and refusing; "Nema veze" would send someone to check the network.
        setRefused(true);
        setOutage(false);
        setError(null);
        return;
      }
      // A real failure after a refusal: the lock no longer explains the screen.
      setRefused(false);
      logger.warn('Učitavanje expo pregleda nije uspjelo', err);
      // A real outage after a lock: the chip and the normal poll come back.
      setRefused(false);
      const down = isConnectionOutage(err);
      setOutage(down);
      const pending = isDevicePendingBody(
        (err as { response?: { data?: unknown } })?.response?.data
      );
      setError(
        cloudFailureMessage(err) ??
          (pending
            ? DEVICE_PENDING_MESSAGE
            : down
              ? 'Nema veze sa serverom.'
              : 'Server je vratio grešku. Pokušavamo ponovo…')
      );
    } finally {
      // A superseded request must not clear the flag of the new location's request.
      if (currentLocation.current === lid) {
        inFlight.current = false;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    currentLocation.current = locationId;
    inFlight.current = false;
    loadedLive.current = false;
    setOrders([]);
    setError(null);
    setRefused(false);
    setOutage(false);
    setCachedAt(null);
    setLocalCopy(null);
    setLastUpdatedAt(null);
    setLoading(!!locationId);
    void fetchExpo();
    return () => {
      currentLocation.current = null;
    };
  }, [locationId, fetchExpo]);

  // A hard lock (from this screen's read or a Station bump) takes the orders off the screen.
  // Lifting it reads at once instead of waiting out the slow lock poll.
  const blocked = useKDSStore((s) => isHardLock(s.licenceLocked));
  const wasBlocked = useRef(blocked);
  useEffect(() => {
    const lifted = wasBlocked.current && !blocked;
    wasBlocked.current = blocked;
    if (lifted) void fetchExpo();
    if (!blocked) return;
    loadedLive.current = false;
    setOrders([]);
    setCachedAt(null);
    setLocalCopy(null);
    setLastUpdatedAt(null);
  }, [blocked, fetchExpo]);

  useInterval(
    () => void fetchExpo(),
    !locationId ? null : refused ? LICENCE_LOCK_POLL_INTERVAL_MS : EXPO_POLL_INTERVAL_MS
  );

  return { orders, error, loading, lastUpdatedAt, refused, cachedAt, outage, localCopy };
}
