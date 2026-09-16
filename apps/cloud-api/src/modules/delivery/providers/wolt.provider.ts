import { Injectable } from '@nestjs/common';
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
 * sandbox delivery once a restaurant owner has entered real Wolt credentials through admin-web
 * and a test order can actually be triggered from Wolt's own merchant test tools.
 *
 * Auth model: Wolt issues an OAuth 2.0 bearer token (self-service or Wolt-led onboarding flow,
 * see developer.wolt.com/docs/getting-started/restaurant); the inbound webhook itself is
 * authenticated by comparing the configured secret against a bearer/shared value Wolt sends,
 * not by re-deriving an HMAC over the body the way this project's OWN outbound webhooks do
 * (notification_webhook_endpoints) -- do not conflate the two schemes when implementing this.
 *
 * Stateless by design: unlike the earlier version of this class, it holds no credentials of its
 * own (no ConfigService) -- every restaurant has its own Wolt contract, so the secret to verify
 * against is passed in per call by DeliveryService, resolved from that specific location's row.
 */
@Injectable()
export class WoltDeliveryProvider implements DeliveryProvider {
  readonly platform: DeliveryPlatform = 'wolt';

  verifyWebhook(
    headers: Record<string, string | string[] | undefined>,
    _rawBody: Buffer,
    webhookSecret: string
  ): boolean {
    // TODO(wolt-integration): replace with Wolt's actual documented verification once a
    // sandbox delivery has been inspected -- this is deliberately a strict equality check
    // against the configured secret, not a guessed HMAC scheme, so it fails closed (rejects
    // everything) rather than failing open by "verifying" against an invented algorithm that
    // happens to always pass.
    const provided = headers['authorization'];
    const bearer = Array.isArray(provided) ? provided[0] : provided;
    return bearer === `Bearer ${webhookSecret}`;
  }

  parseOrder(payload: unknown): IncomingDeliveryOrder {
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
