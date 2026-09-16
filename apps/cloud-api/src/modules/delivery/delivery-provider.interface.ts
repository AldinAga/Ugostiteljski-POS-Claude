/**
 * Delivery marketplace provider contract (Wolt, Glovo). Mirrors the pattern this repo already
 * uses for every other third-party integration -- a real interface, a real implementation
 * talking to actual infrastructure, and a safe fallback used when that infrastructure isn't
 * configured (see NotificationQueueProvider in modules/notifications/providers, and
 * FiscalizationProvider in apps/site-gateway/src/components/fiscal/types.ts). Never fake
 * success: `isConfigured()` is checked before any inbound webhook is trusted, and every method
 * either does the real thing or throws DeliveryProviderError -- it does not return a
 * success-shaped value for a request it could not actually verify or act on.
 */

export type DeliveryPlatform = 'wolt' | 'glovo';

/**
 * `retryable = false` means resubmitting the same webhook will never succeed as-is (bad
 * signature, unknown venue) and the platform should not be told to retry. `retryable = true`
 * covers our own transient failures (DB unavailable, etc) -- the platform's own retry/backoff
 * should be allowed to run its course. Mirrors FiscalProviderError's same distinction for the
 * exact same reason: the caller (the webhook controller) needs to pick an HTTP status the
 * platform's retry logic will interpret correctly.
 */
export class DeliveryProviderError extends Error {
  constructor(
    message: string,
    public readonly retryable: boolean,
    public readonly httpStatus: number = 400
  ) {
    super(message);
    this.name = 'DeliveryProviderError';
  }
}

/** One line item as the platform's webhook payload describes it -- already the shape
 *  DeliveryService needs to call OrderService.addItem, not the platform's raw field names. */
export interface IncomingDeliveryOrderItem {
  /** Matched against products.sku/products.externalRef by DeliveryService, never trusted
   *  as one of our own product ids directly -- the platform has no notion of our uuids. */
  externalProductId: string;
  name: string;
  quantity: number;
  unitPriceMinor: number;
  note?: string;
}

/** Normalized shape every provider's parseOrder() must produce, regardless of how different
 *  Wolt's and Glovo's own webhook payloads look on the wire. */
export interface IncomingDeliveryOrder {
  platform: DeliveryPlatform;
  /** The platform's own order id -- becomes orders.externalRef (see schema/index.ts's comment
   *  on orders.externalPlatform for why this reuses that existing column). */
  externalOrderId: string;
  /** The platform's own venue/store id -- resolved by DeliveryService against
   *  delivery_platform_configs.externalVenueId to find which of our locations this is for. */
  externalVenueId: string;
  items: IncomingDeliveryOrderItem[];
  customerNote?: string;
  /** Some platforms (Glovo) send an explicit total; used as a cross-check against our own
   *  computed total, never as the authoritative number OrderService charges. */
  reportedTotalMinor?: number;
}

export interface DeliveryProvider {
  readonly platform: DeliveryPlatform;

  /** True only when real credentials exist for this platform (env var set — see
   *  config.schema.ts's `delivery` section). The webhook controller must refuse the request
   *  (503, not a faked 200) when this is false, rather than let parseOrder/verifySignature run
   *  against undefined secrets. */
  isConfigured(): boolean;

  /**
   * Verifies the inbound webhook actually came from the platform, using whatever scheme that
   * platform documents (Wolt: OAuth bearer token in the Authorization header; Glovo: a static
   * Authorization header value issued per store via their integration portal). Must be checked
   * BEFORE parseOrder touches the body -- an unverified payload must never reach OrderService.
   */
  verifyWebhook(headers: Record<string, string | string[] | undefined>, rawBody: Buffer): boolean;

  /** Maps the platform's own webhook payload into the normalized shape above. Throws
   *  DeliveryProviderError(retryable: false) for a payload shape this provider doesn't
   *  recognise, rather than guessing at missing fields. */
  parseOrder(payload: unknown): IncomingDeliveryOrder;
}
