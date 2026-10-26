import {
  adoptLegacyDeviceCredential,
  type DeviceCredential,
  type LegacyAdoption,
  type LegacyCredentialOwner,
} from '@/utils/deviceCredential';
import { DEVICE_CREDENTIAL_HEADER, DEVICE_ID_HEADER } from '@/utils/deviceRejected';
import { servedByGateway } from '@/utils/gatewayMode';

/**
 * Asking the gateway whose credential the legacy shared keys hold (the rule is documented on
 * adoptLegacyDeviceCredential in utils/deviceCredential.ts). The kitchen screen's half of
 * pos-web's utils/legacyCredential.ts.
 *
 * `GET /api/pairing/self` (site-gateway core/device-self.ts) is device-authenticated and read-only:
 * 200 { device: { id, deviceType } } for a credential it accepts, its uniform 401 for one it does
 * not. Nothing else is treated as an answer.
 */
export const DEVICE_SELF_PATH = '/api/pairing/self';

/** Boot waits for this question, so it may not hang on a gateway that does not answer. */
const IDENTIFY_TIMEOUT_MS = 5000;

interface DeviceSelfResponse {
  device?: { id?: unknown; deviceType?: unknown };
}

export async function identifyLegacyCredential(
  legacy: DeviceCredential
): Promise<LegacyCredentialOwner> {
  // Off the gateway the kitchen screen has an origin of its own (the till is served elsewhere),
  // so whatever the legacy keys hold there, this app wrote.
  if (!servedByGateway()) return 'this-app';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IDENTIFY_TIMEOUT_MS);
  try {
    // Absolute on purpose: the app lives under /kuhinja/ but the gateway's API does not.
    const response = await fetch(DEVICE_SELF_PATH, {
      headers: {
        [DEVICE_ID_HEADER]: legacy.deviceId,
        [DEVICE_CREDENTIAL_HEADER]: legacy.credential,
      },
      cache: 'no-store',
      signal: controller.signal,
    });
    if (response.status === 401) return 'revoked';
    if (!response.ok) return 'unknown';
    const body = (await response.json()) as DeviceSelfResponse;
    // An answer about another device settles nothing.
    if (body.device?.id !== legacy.deviceId) return 'unknown';
    return body.device.deviceType === 'kds' ? 'this-app' : 'other-app';
  } catch {
    return 'unknown';
  } finally {
    clearTimeout(timer);
  }
}

/** Runs once on load, before the app is imported (main.tsx). Never throws. */
export function adoptLegacyCredentialOnLoad(): Promise<LegacyAdoption> {
  return adoptLegacyDeviceCredential(identifyLegacyCredential);
}
