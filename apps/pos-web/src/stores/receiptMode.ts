import { create } from 'zustand';
import type { ReceiptMode } from '@/services/fiscal';

interface ReceiptModeState {
  /** Test mode is on at this location, as last read from the gateway. false until a read says so. */
  trainingMode: boolean;
  /** Takes a READ result: null (the read failed) changes nothing, so a blip never hides the mark. */
  apply(mode: ReceiptMode | null): void;
  reset(): void;
}

/**
 * The last known test-mode state, shared by every screen that shows the "TEST REŽIM" mark, so no
 * screen reads the gateway for it on its own render. One hook (useReceiptModeRefresh) keeps it
 * fresh; the test-mode screen updates it the moment the owner switches.
 */
export const useReceiptModeStore = create<ReceiptModeState>((set) => ({
  trainingMode: false,
  apply: (mode) => {
    if (mode) set({ trainingMode: mode.trainingMode === true });
  },
  reset: () => set({ trainingMode: false }),
}));
