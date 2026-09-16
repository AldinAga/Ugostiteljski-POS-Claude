import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DeliveryProvider,
  DeliveryProviderError,
  DeliveryPlatform,
  IncomingDeliveryOrder,
} from '../delivery-provider.interface';

/**
 * Wolt's own restaurant order-integration webhook (developer.wolt.com/docs/orderrestaurantguide).
 * Field names below are shaped from Wolt's published documentation, not from a live payload
 * this codebase has actually received -- there is no Wolt partner account/sandbox access in
 * this environment. Treat `parseOrder`'s field mapping as a strong starting skeleton, the same
 * "dev-safe, not production-certified" caveat apps/site-gateway's own fiscal integration
 * carries (see FiscalizationProvider's own class doc) -- verify every field name against a real
 * sandbox delivery once WOLT_API_KEY/WOLT_WEBHOOK_SECRET are set and a test order can actually
 * be triggered from Wolt's own merchant test tools.
 *
 * Auth model: Wolt issues an OAuth 2.0 bearer token (self-service or Wolt-led onboarding flow,
 * see developer.wolt.com/docs/getting-started/restaurant); the inbound webhook itself is
 * authenticated by comparing the configured secret against a bearer/shared value Wolt sends,
 * not by re-deriving an HMAC over the body the way this project's OWN outbound webhooks do
 * (notification_webhook_endpoints) -- do not conflate the two schemes when implementing this.
 */
@Injectable()
export class WoltDeliveryProvider implements DeliveryProvider {
  readonly platform: DeliveryPlatform = 'wolt';

  constructor(private readonly configService: ConfigService) {}

  private get apiKey(): string | undefined {
    return this.configService.get<string>('delivery.woltApiKey');
  }

  private get webhookSecret(): string | undefined {
    return this.configService.get<string>('delivery.woltWebhookSecret');
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey && this.webhookSecret);
  }

  verifyWebhook(headers: Record<string, string | string[] | undefined>): boolean {
    if (!this.isConfigured()) return false;
    // TODO(wolt-integration): replace with Wolt's actual documented verification once a
    // sandbox delivery has been inspected -- this is deliberately a strict equality check
    // against a single configured value, not a guessed HMAC scheme, so it fails closed
    // (rejects everything) rather than failing open by "verifying" against an invented
    // algorithm that happens to always pass.
    const provided = headers['authorization'];
    const bearer = Array.isArray(provided) ? provided[0] : provided;
    return bearer === `Bearer ${this.webhookSecret}`;
  }

  parseOrder(payload: unknown): IncomingDeliveryOrder {
    if (!this.isConfigured()) {
      throw new DeliveryProviderError('Wolt integration is not configured.', false, 503);
    }
    if (typeof payload !== 'object' || payload === null) {
      throw new DeliveryProviderError('Wolt webhook payload was not an object.', false);
    }
    const body = payload as Record<string, any>;
    // Per Wolt's restaurant order guide: an order webhook carries an `order` object with an
    // `id`, a `venue.id`, and an `items` array of `{ id, name, count, price: { amount } }` (or
    // similarly-shaped modifiers). Adjust these accessors against the real payload once one is
    // available -- this is the one function in this file most likely to need a follow-up patch.
    const order = body.order ?? body;
    const externalOrderId = String(order?.id ?? '');
    const externalVenueId = String(order?.venue?.id ?? '');
    if (!externalOrderId || !externalVenueId) {
      throw new DeliveryProviderError(
        'Wolt webhook payload was missing order.id or order.venue.id.',
        false
      );
    }
    const items = Array.isArray(order?.items)
      ? order.items.map((item: any) => ({
          externalProductId: String(item?.id ?? ''),
          name: String(item?.name ?? 'Wolt artikal'),
          quantity: Number(item?.count ?? 1),
          unitPriceMinor: Number(item?.price?.amount ?? 0),
        }))
      : [];

    return {
      platform: 'wolt',
      externalOrderId,
      externalVenueId,
      items,
      customerNote: order?.consumer_comment ? String(order.consumer_comment) : undefined,
      reportedTotalMinor:
        typeof order?.price?.amount === 'number' ? order.price.amount : undefined,
    };
  }
}
