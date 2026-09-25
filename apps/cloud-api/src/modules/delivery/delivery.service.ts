import { Inject, Injectable } from '@nestjs/common';
import { and, eq, inArray } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';
import { OrderService } from '../orders/order.service';
import { WoltDeliveryProvider } from './providers/wolt.provider';
import { GlovoDeliveryProvider } from './providers/glovo.provider';
import { DeliverySecretEncryptionService } from './delivery-secret-encryption.service';
import {
  DeliveryPlatform,
  DeliveryProvider,
  DeliveryProviderError,
} from './delivery-provider.interface';

/**
 * Orchestrates an inbound Wolt/Glovo webhook end to end. Deliberately does NOT reimplement
 * order creation: once the payload is verified and mapped to our normalized shape, this hands
 * off to the exact same OrderService.create/addItem/sendItemsToKitchen a QR guest or a cashier
 * uses. That's what makes a Wolt order show up on the KDS board the same way any other order
 * does -- there is no separate "delivery order" pipeline to keep in sync with the real one.
 */
@Injectable()
export class DeliveryService {
  constructor(
    @Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>,
    private readonly orderService: OrderService,
    private readonly woltProvider: WoltDeliveryProvider,
    private readonly glovoProvider: GlovoDeliveryProvider,
    private readonly secretEncryption: DeliverySecretEncryptionService
  ) {}

  providerFor(platform: DeliveryPlatform): DeliveryProvider {
    return platform === 'wolt' ? this.woltProvider : this.glovoProvider;
  }

  async handleWebhook(
    platform: DeliveryPlatform,
    headers: Record<string, string | string[] | undefined>,
    rawBody: Buffer | undefined
  ): Promise<{ orderId: string; deduped: boolean }> {
    const provider = this.providerFor(platform);
    if (!rawBody) {
      throw new DeliveryProviderError('Webhook telo nedostaje.', false, 401);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new DeliveryProviderError('Webhook telo nije validan JSON.', false);
    }
    const incoming = provider.parseOrder(payload);

    // Which of OUR locations is this? Resolved from the platform's own venue/store id, set up
    // by that location's owner through admin-web's Settings page
    // (delivery_platform_configs.externalVenueId) -- a webhook naming an id we don't recognise
    // is refused, not guessed at. The webhook signature is verified using THIS location's own
    // secret (below) -- every restaurant has its own Wolt/Glovo contract, so there is no single
    // global secret to check against before knowing which location this is.
    const [config] = await this.db
      .select()
      .from(schema.deliveryPlatformConfigs)
      .where(
        and(
          eq(schema.deliveryPlatformConfigs.platform, platform),
          eq(schema.deliveryPlatformConfigs.externalVenueId, incoming.externalVenueId),
          eq(schema.deliveryPlatformConfigs.enabled, true)
        )
      )
      .limit(1);
    if (!config) {
      throw new DeliveryProviderError(
        `Nepoznat ${platform} venue/store id: ${incoming.externalVenueId}. Podesi ga u Postavke > Dostava.`,
        false,
        404
      );
    }
    if (!config.webhookSecretEncrypted) {
      throw new DeliveryProviderError(
        `${platform} integracija nije podešena za ovu lokaciju (nedostaje webhook secret). Podesi je u Postavke > Dostava.`,
        false,
        503
      );
    }

    const webhookSecret = this.secretEncryption.decrypt(config.webhookSecretEncrypted);
    if (!provider.verifyWebhook(headers, rawBody, webhookSecret)) {
      throw new DeliveryProviderError('Webhook potpis nije validan.', false, 401);
    }

    // Idempotency: both platforms document at-least-once webhook delivery. A redelivered
    // webhook for an order we already created is a no-op, not a duplicate order -- the same
    // guarantee OrderService.sendItemsToKitchen's own idempotency guard gives a retried
    // send-to-kitchen call.
    const [existing] = await this.db
      .select({ id: schema.orders.id })
      .from(schema.orders)
      .where(
        and(
          eq(schema.orders.tenantId, config.tenantId),
          eq(schema.orders.externalPlatform, platform),
          eq(schema.orders.externalRef, incoming.externalOrderId)
        )
      )
      .limit(1);
    if (existing) return { orderId: existing.id, deduped: true };

    // Match the platform's line items to our own catalog by SKU. Deliberately NOT silently
    // dropping an unmatched item and charging for the rest -- a guest who ordered and paid
    // Wolt/Glovo for an item that then vanished from their kitchen ticket is exactly the kind
    // of "fake success" this codebase's own conventions forbid. An unmapped SKU fails the
    // whole webhook (a human then maps it in the catalog and the platform's own retry
    // delivers it again).
    const skus = [...new Set(incoming.items.map((item) => item.externalProductId).filter(Boolean))];
    const products = skus.length
      ? await this.db
          .select()
          .from(schema.products)
          .where(
            and(eq(schema.products.tenantId, config.tenantId), inArray(schema.products.sku, skus))
          )
      : [];
    const productBySku = new Map(products.map((p) => [p.sku, p]));

    const missingSku = incoming.items.find((item) => !productBySku.has(item.externalProductId));
    if (missingSku) {
      throw new DeliveryProviderError(
        `Artikal sa SKU "${missingSku.externalProductId}" (${missingSku.name}) nije mapiran u katalogu za ${platform} narudžbinu ${incoming.externalOrderId}.`,
        false,
        422
      );
    }

    const order = await this.orderService.create({
      tenantId: config.tenantId,
      locationId: config.locationId,
      type: 'delivery',
      note: incoming.customerNote,
      externalPlatform: platform,
      externalRef: incoming.externalOrderId,
    });

    for (const item of incoming.items) {
      const product = productBySku.get(item.externalProductId)!;
      await this.orderService.addItem(
        order.id,
        {
          productId: product.id,
          productName: item.name,
          quantity: item.quantity,
          unitPriceMinor: item.unitPriceMinor,
          note: item.note,
        },
        // The platform price is what the customer actually paid at Wolt/Glovo — it is the
        // authoritative price for this order, not our catalog's.
        { tenantId: config.tenantId, priceSource: 'caller' }
      );
    }

    // Straight to the kitchen -- a marketplace order arrives already confirmed by the guest
    // and paid for through the platform; there is no cashier standing between "order placed"
    // and "kitchen sees it" the way there might be for a dine-in tab.
    await this.orderService.sendItemsToKitchen(order.id, undefined, { tenantId: config.tenantId });

    return { orderId: order.id, deduped: false };
  }
}
