import type { NavigateFunction } from 'react-router-dom';
import { useAuthStore } from '@/stores/authStore';
import { readDeviceCredential } from '@/utils/deviceCredential';
import { buildHandbackUrl, goToStartPage } from '@/utils/startPage';

// Set once the screen is on its way to the cloud start page, so the pairing screen's "already
// paired" redirect does not start a navigation that would race the full one.
let handingBack = false;

/** Whether the screen has just been sent to the cloud start page (see routes/Pairing.tsx). */
export function isHandingBackToStartPage(): boolean {
  return handingBack;
}

/**
 * What a kitchen screen does once it holds a credential, however it got it (a redeemed code,
 * the owner's approval, another tab's approval): the start page learns this gateway when there
 * is one to tell, and sends the screen back; only without one (a dev host, no start page
 * configured) does it go straight on to its board. The till has the same step
 * (apps/pos-web/src/features/pairing/afterPaired.ts).
 */
export function afterPaired(navigate: NavigateFunction): void {
  const handback = buildHandbackUrl(readDeviceCredential()?.locatorToken);
  if (handback) {
    handingBack = true;
    goToStartPage(handback);
    return;
  }
  useAuthStore.getState().markPaired();
  navigate('/dashboard', { replace: true });
}
