import { useEffect } from 'react';
import { useAuthStore } from '@/stores';
import { useCartStore } from '@/stores/cart';
import {
  addGuestRequestToast,
  useGuestRequestsStore,
  type GuestRequest,
} from '@/stores/guestRequests';
import { installChimeUnlock, playChime } from '@/utils/chime';

const REFRESH_MS = 15_000;

/**
 * One chime for the whole batch a refresh tick turns up, not one per request --
 * several tables pinging at once should not sound like a burst of alarms. Each
 * request still gets its own toast. Exported (pure, no effect/timer) so it can
 * be unit-tested without mounting the hook.
 */
export function announceGuestRequestBatch(fresh: GuestRequest[]): void {
  if (fresh.length === 0) return;
  playChime();
  fresh.forEach((request) => addGuestRequestToast(request));
}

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
        if (stopped) return;
        announceGuestRequestBatch(fresh);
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
