import { useEffect } from 'react';
import { useAuthStore } from '@/stores';
import { useCartStore } from '@/stores/cart';
import { announceGuestRequest, useGuestRequestsStore } from '@/stores/guestRequests';
import { installChimeUnlock } from '@/utils/chime';

const REFRESH_MS = 15_000;

/**
 * Safety net under the WS push: re-reads the location's open requests every
 * 15 s, so a dropped socket never loses a guest request. Requests first seen
 * here are announced exactly like pushed ones.
 */
export function useGuestRequestsRefresh(): void {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const resolveLocationId = useCartStore((s) => s.resolveLocationId);

  useEffect(() => {
    // Idempotent; lets the first tap on the till unlock audio for later chimes.
    installChimeUnlock();
    if (!isAuthenticated) {
      useGuestRequestsStore.getState().reset();
      return;
    }
    let stopped = false;
    const tick = async () => {
      try {
        const locationId = await resolveLocationId();
        if (stopped) return;
        const fresh = await useGuestRequestsStore.getState().refresh(locationId);
        if (!stopped) fresh.forEach(announceGuestRequest);
      } catch {
        // Next tick retries; the existing list stays on screen meanwhile.
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), REFRESH_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [isAuthenticated, resolveLocationId]);
}
