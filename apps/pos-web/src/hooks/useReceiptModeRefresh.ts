import { useEffect } from 'react';
import { readReceiptMode } from '@/services/fiscal';
import { useAuthStore } from '@/stores';
import { useReceiptModeStore } from '@/stores/receiptMode';

const REFRESH_MS = 5 * 60_000;

/**
 * Reads the test-mode state once after sign-in and then every few minutes, into the shared store
 * behind the "TEST REŽIM" mark. Screens never read it themselves, so no render costs a request.
 */
export function useReceiptModeRefresh(): void {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);

  useEffect(() => {
    if (!isAuthenticated) {
      useReceiptModeStore.getState().reset();
      return;
    }
    let alive = true;
    const read = () =>
      void readReceiptMode().then((mode) => {
        if (alive) useReceiptModeStore.getState().apply(mode);
      });
    read();
    const timer = setInterval(read, REFRESH_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [isAuthenticated]);
}
