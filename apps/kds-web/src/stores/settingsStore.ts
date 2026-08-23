import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { DEFAULT_SETTINGS, STORAGE_KEYS } from '@/utils/constants';

export interface KDSSettings {
  /** Uključi automatski fullscreen na ulazak u stanicu. */
  fullscreen: boolean;
  /** Zvučni signal za nove narudžbe. */
  soundEnabled: boolean;
  /** Interval automatskog osvježavanja board-a (ms). */
  autoRefreshInterval: number;
  /** Visok kontrast. */
  highContrast: boolean;
  /** Veliki fontovi. */
  largeFonts: boolean;
  /** ID lokacije kojoj KDS pripada (potreban za API pozive). */
  locationId: string;
}

interface SettingsState extends KDSSettings {
  set: (patch: Partial<KDSSettings>) => void;
  reset: () => void;
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      ...DEFAULT_SETTINGS,
      set: (patch) => set(patch),
      reset: () => set({ ...DEFAULT_SETTINGS }),
    }),
    { name: STORAGE_KEYS.KDS_SETTINGS }
  )
);
