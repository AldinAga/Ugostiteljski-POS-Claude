import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { DEFAULT_SETTINGS, STORAGE_KEYS } from '@/utils/constants';
import { servedByGateway } from '@/utils/gatewayMode';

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
  /**
   * Gateway mode: the station this screen shows. Kept on the screen only; the cloud row keeps the
   * station the code was made for, so a choice here never changes it.
   */
  kitchenStationId: string | null;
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
      // Behind the gateway the location and station are who this screen IS, not a preference: a
      // reset to defaults must not turn a paired screen into an unconfigured one.
      reset: () =>
        set((state) => ({
          ...DEFAULT_SETTINGS,
          ...(servedByGateway()
            ? { locationId: state.locationId, kitchenStationId: state.kitchenStationId }
            : {}),
        })),
    }),
    { name: STORAGE_KEYS.KDS_SETTINGS }
  )
);
