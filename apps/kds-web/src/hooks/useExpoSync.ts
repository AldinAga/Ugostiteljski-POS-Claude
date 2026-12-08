import { useCallback, useEffect, useRef, useState } from 'react';
import { expoApi } from '@/api/endpoints';
import { useInterval } from '@/hooks/useInterval';
import { cloudFailureMessage } from '@/utils/deviceRejected';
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

  // Holds the locationId the latest fetch belongs to; cleared on unmount, so a
  // response for a previous location (or after unmount) is dropped.
  const currentLocation = useRef<string | null>(null);

  // Polls must not overlap: a slow response would otherwise be raced by the next tick.
  const inFlight = useRef(false);

  const fetchExpo = useCallback(async () => {
    const lid = currentLocation.current;
    if (!lid || inFlight.current) return;
    inFlight.current = true;
    try {
      const res = await expoApi.get(lid);
      if (currentLocation.current !== lid) return;
      setOrders(res.orders);
      setError(null);
      setLastUpdatedAt(Date.now());
    } catch (err) {
      if (currentLocation.current !== lid) return;
      logger.warn('Učitavanje expo pregleda nije uspjelo', err);
      setError(cloudFailureMessage(err) ?? 'Nema veze sa serverom.');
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
    setOrders([]);
    setError(null);
    setLastUpdatedAt(null);
    setLoading(!!locationId);
    void fetchExpo();
    return () => {
      currentLocation.current = null;
    };
  }, [locationId, fetchExpo]);

  useInterval(() => void fetchExpo(), locationId ? EXPO_POLL_INTERVAL_MS : null);

  return { orders, error, loading, lastUpdatedAt };
}
