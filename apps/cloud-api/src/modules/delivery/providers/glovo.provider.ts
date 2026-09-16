import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  DeliveryProvider,
  DeliveryProviderError,
  DeliveryPlatform,
  IncomingDeliveryOrder,
} from '../delivery-provider.interface';

/**
 * Glovo's Partner API webhook (qcommerce-integrations.glovoapp.com). Same caveat as
 * wolt.provider.ts: field names below follow Glovo's published integration-portal
 * documentation, not a live payload this codebase has received -- there is no Glovo partner
 * account/sandbox access in this environment. Verify every field name against a real test
 * order once GLOVO_API_KEY/GLOVO_WEBHOOK_SECRET are set and Glovo's own portal can trigger one.
 *
 * Auth model: Glovo issues a static Authorization header value per store through their
 * integration portal (not a per-request signature) -- the Store ID that identifies which of
 * our locations a webhook is for is provided by us during activation and is the same value
 * stored in delivery_platform_configs.externalVenueId.
 */
@Injectable()
export class GlovoDeliveryProvider implements DeliveryProvider {
  readonly platform: DeliveryPlatform = 'glovo';

  constructor(private readonly configService: ConfigService) {}

  private get apiKey(): string | undefined {
    return this.configService.get<string>('delivery.glovoApiKey');
  }

  private get webhookSecret(): string | undefined {
    return this.configService.get<string>('delivery.glovoWebhookSecret');
  }

  isConfigured(): boolean {
    return Boolean(this.apiKey && this.webhookSecret);
  }

  verifyWebhook(headers: Record<string, string | string[] | undefined>): boolean {
    if (!this.isConfigured()) return false;
    // TODO(glovo-integration): replace with Glovo's actual documented header name/format once
    // a sandbox delivery has been inspected. Deliberately a strict equality check against a
    // single configured value (fails closed), not a guessed scheme.
    const provided = headers['authorization'];
    const value = Array.isArray(provided) ? provided[0] : provided;
    return value === this.webhookSecret;
  }

  parseOrder(payload: unknown): IncomingDeliveryOrder {
    if (!this.isConfigured()) {
      throw new DeliveryProviderError('Glovo integration is not configured.', false, 503);
    }
    if (typeof payload !== 'object' || payload === null) {
      throw new DeliveryProviderError('Glovo webhook payload was not an object.', false);
    }
    const body = payload as Record<string, any>;
    // Per Glovo's Partner API: an order webhook carries `order_id`, `store_id`, and
    // `products: [{ id, name, quantity, price }]` (price in the platform's currency's minor
    // unit, per their own convention). Adjust against the real payload once available.
    const externalOrderId = String(body.order_id ?? '');
    const externalVenueId = String(body.store_id ?? '');
    if (!externalOrderId || !externalVenueId) {
      throw new DeliveryProviderError(
        'Glovo webhook payload was missing order_id or store_id.',
        false
      );
    }
    const items = Array.isArray(body.products)
      ? body.products.map((item: any) => ({
          externalProductId: String(item?.id ?? ''),
          name: String(item?.name ?? 'Glovo artikal'),
          quantity: Number(item?.quantity ?? 1),
          unitPriceMinor: Number(item?.price ?? 0),
        }))
      : [];

    return {
      platform: 'glovo',
      externalOrderId,
      externalVenueId,
      items,
      customerNote: body.courier_instructions ? String(body.courier_instructions) : undefined,
      reportedTotalMinor: typeof body.total_price === 'number' ? body.total_price : undefined,
    };
  }
}
