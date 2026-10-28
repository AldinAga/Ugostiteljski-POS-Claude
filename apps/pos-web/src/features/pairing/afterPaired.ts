import type { NavigateFunction } from 'react-router-dom';
import { readDeviceCredential } from '@/utils/deviceCredential';
import { buildHandbackUrl, goToStartPage } from '@/utils/startPage';

// Set once the till is on its way to the cloud start page, so the pairing screen's "already
// paired, go home" redirect does not start a navigation that would race the full one.
let handingBack = false;

/** Whether the till has just been sent to the cloud start page (see PairingPage). */
export function isHandingBackToStartPage(): boolean {
  return handingBack;
}

/**
 * What a till on the gateway origin does once it holds a credential, however it got it (a
 * redeemed code, the owner's approval, another tab's approval): the start page learns this
 * gateway when there is one to tell; with no usable address (a dev host, no start page
 * configured) the till simply goes on to its own login.
 */
export function afterPaired(navigate: NavigateFunction): void {
  const handback = buildHandbackUrl(readDeviceCredential()?.locatorToken);
  if (handback) {
    handingBack = true;
    goToStartPage(handback);
    return;
  }
  navigate('/', { replace: true });
}
