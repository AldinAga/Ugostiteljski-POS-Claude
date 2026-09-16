import { Injectable } from '@nestjs/common';
import {
  DeliveryProvider,
  DeliveryProviderError,
  DeliveryPlatform,
  IncomingDeliveryOrder,
} from '../delivery-provider.interface';

/**
 * Used for a platform with no configured credentials (see config.schema.ts's `delivery`
 * section). Every method is honest about that instead of pretending to work: `isConfigured()`
 * is false, and every other call throws a non-retryable DeliveryProviderError with a clear
 * reason -- never a faked-success response. This is what the webhook controller falls back to
 * before a tenant has actually completed that platform's onboarding, matching
 * NoopNotificationQueueProvider / MockFiscalizationProvider's role in their own modules (the
 * mock provider there fakes a deterministic response for dev/test; THIS one refuses outright,
 * because there is no dev-safe stand-in for "did this webhook really come from Wolt" -- an
 * unverified inbound request must never be treated as accepted).
 */
@Injectable()
export class NoopDeliveryProvider implements DeliveryProvider {
  constructor(public readonly platform: DeliveryPlatform) {}

  isConfigured(): boolean {
    return false;
  }

  verifyWebhook(): boolean {
    return false;
  }

  parseOrder(): IncomingDeliveryOrder {
    throw new DeliveryProviderError(
      `${this.platform} integration is not configured for this tenant (no API key/webhook secret set).`,
      false,
      503
    );
  }
}
