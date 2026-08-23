import {
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'node:crypto';

export interface SubscriptionWebhookConfig {
  secret: string;
  toleranceSeconds: number;
}

/**
 * Verifies inbound subscription/billing-provider webhooks
 * (EntitlementController POST /entitlements/webhooks/subscription).
 *
 * No specific payment/subscription provider is wired into this codebase (see
 * config.schema.ts `subscriptionWebhook` — there is no STRIPE_ / PADDLE_ / etc.
 * config anywhere, and the webhook handler has never parsed a
 * provider-specific payload shape). Rather than invent a fake vendor-specific
 * signature scheme, this implements the near-universal generic pattern:
 *
 *  - A shared secret (`SUBSCRIPTION_WEBHOOK_SECRET`), never logged.
 *  - `X-Webhook-Signature`: hex(HMAC-SHA256(secret, `${timestamp}.${rawBody}`)).
 *  - `X-Webhook-Timestamp`: unix seconds the payload was signed at, checked
 *    against a tolerance window (`toleranceSeconds`, default 300s / 5 min)
 *    to block replay of a captured-but-still-technically-valid signature.
 *
 * IMPORTANT: once a real provider is integrated, this generic verifier
 * should be REPLACED with that provider's actual signing scheme (e.g.
 * Stripe's `Stripe-Signature` header + `stripe` SDK's `constructEvent`,
 * Paddle's `Paddle-Signature`, etc.) — header name and algorithm here are a
 * placeholder-but-real HMAC scheme, not a stand-in for a specific vendor.
 *
 * Mirrors ObjectStorageService's "optional config, real interface, fail
 * honest not fake" pattern: the whole `subscriptionWebhook` config section is
 * optional so cloud-api still boots without it, but every call to verify()
 * while it's unset throws a clear 503 rather than silently accepting an
 * unsigned webhook — accepting unsigned requests would let anyone who knows
 * the URL forge a subscription status change, which is worse than rejecting
 * a misconfigured deployment.
 */
@Injectable()
export class SubscriptionWebhookSignatureService {
  private readonly logger = new Logger(SubscriptionWebhookSignatureService.name);
  private readonly webhookConfig: SubscriptionWebhookConfig | undefined;

  constructor(private readonly configService: ConfigService) {
    this.webhookConfig = this.configService.get<SubscriptionWebhookConfig>('subscriptionWebhook');

    if (!this.webhookConfig) {
      this.logger.warn(
        'Subscription webhook signing secret is not configured (SUBSCRIPTION_WEBHOOK_SECRET unset) — ' +
          'SubscriptionWebhookSignatureService will reject all inbound webhooks with 503 until configured.'
      );
    }
  }

  /** Whether a webhook secret is configured (and verify() can therefore accept a valid request). */
  isConfigured(): boolean {
    return this.webhookConfig !== undefined;
  }

  /**
   * Verify an inbound webhook request. Throws synchronously before any
   * caller can proceed to mutate subscription/entitlement state:
   *
   *  - `ServiceUnavailableException` (503) if no secret is configured at all.
   *  - `UnauthorizedException` (401) for a missing/invalid signature, a
   *    missing/unparseable timestamp, or a timestamp outside the replay
   *    window.
   *
   * Never logs the secret, the computed signature, or the caller-supplied
   * signature/timestamp — even on failure.
   */
  verify(
    rawBody: Buffer | undefined,
    signatureHeader: string | undefined,
    timestampHeader: string | undefined
  ): void {
    if (!this.webhookConfig) {
      throw new ServiceUnavailableException(
        'Subscription webhook receiver is not configured. Set SUBSCRIPTION_WEBHOOK_SECRET.'
      );
    }

    if (!signatureHeader) {
      throw new UnauthorizedException('Missing webhook signature header');
    }
    if (!timestampHeader) {
      throw new UnauthorizedException('Missing webhook timestamp header');
    }

    const timestamp = Number(timestampHeader);
    if (!Number.isFinite(timestamp)) {
      throw new UnauthorizedException('Invalid webhook timestamp header');
    }

    const nowSeconds = Math.floor(Date.now() / 1000);
    if (Math.abs(nowSeconds - timestamp) > this.webhookConfig.toleranceSeconds) {
      throw new UnauthorizedException(
        'Webhook timestamp outside allowed tolerance (possible replay)'
      );
    }

    // Concatenate as raw bytes, not `${timestamp}.${body.toString('utf8')}` — round-tripping
    // rawBody through a UTF-8 string would replace any invalid byte sequence with U+FFFD
    // before re-encoding, silently hashing different bytes than the sender actually signed.
    const body = rawBody ?? Buffer.alloc(0);
    const signedPayload = Buffer.concat([Buffer.from(`${timestampHeader}.`, 'utf8'), body]);
    const expectedHex = crypto
      .createHmac('sha256', this.webhookConfig.secret)
      .update(signedPayload)
      .digest('hex');

    if (!this.timingSafeEqualHex(expectedHex, signatureHeader)) {
      throw new UnauthorizedException('Invalid webhook signature');
    }
  }

  /**
   * Constant-time comparison of two hex strings. `crypto.timingSafeEqual`
   * throws on unequal-length buffers rather than returning false, so length
   * is checked first — that early return is on the (non-secret) length of
   * the caller-supplied header, not on any byte of the secret-derived
   * digest, so it doesn't reopen a timing side channel on the HMAC itself.
   */
  private timingSafeEqualHex(expectedHex: string, providedHex: string): boolean {
    const expected = Buffer.from(expectedHex, 'utf8');
    const provided = Buffer.from(providedHex, 'utf8');
    if (expected.length !== provided.length) {
      return false;
    }
    return crypto.timingSafeEqual(expected, provided);
  }
}
