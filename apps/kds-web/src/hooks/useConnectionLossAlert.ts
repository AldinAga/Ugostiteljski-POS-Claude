import { useEffect, useState } from 'react';
import { useKDSStore } from '@/stores/kdsStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { playAlertSound } from '@/utils/sound';

/** A link drop shorter than this is a normal reconnect and must not alarm the kitchen. */
export const CONNECTION_LOSS_THRESHOLD_MS = 10_000;

/**
 * True once the live link (wsConnected) has been down for the threshold; false again the moment
 * it returns. Beeps once on the transition, only when the sound switch is on (default off).
 * The "Podaci su zastarjeli" notice already covers the immediate drop; this is the escalation.
 */
export function useConnectionLossAlert(active: boolean, connected?: boolean): boolean {
  const storeConnected = useKDSStore((s) => s.wsConnected);
  // Expo has no socket: it passes whether its last poll worked.
  const wsConnected = connected ?? storeConnected;
  const [lost, setLost] = useState(false);

  useEffect(() => {
    if (!active || wsConnected) {
      setLost(false);
      return;
    }
    const t = setTimeout(() => {
      setLost(true);
      if (useSettingsStore.getState().soundEnabled) playAlertSound();
    }, CONNECTION_LOSS_THRESHOLD_MS);
    return () => clearTimeout(t);
  }, [active, wsConnected]);

  return lost;
}
