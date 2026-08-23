import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { EntitlementController } from './entitlement.controller';

describe('EntitlementController — POST /entitlements/webhooks/subscription', () => {
  let entitlementService: any;
  let webhookSignature: any;
  let controller: EntitlementController;

  const rawBody = Buffer.from(JSON.stringify({ event: 'subscription.updated' }));
  const fakeRequest = { rawBody } as any;

  beforeEach(() => {
    entitlementService = {
      getActiveSnapshotForTenant: jest.fn(),
      listActivePublicKeys: jest.fn(),
      verifySnapshot: jest.fn(),
      revokeSnapshot: jest.fn(),
    };
    webhookSignature = { verify: jest.fn() };
    controller = new EntitlementController(entitlementService, webhookSignature);
  });

  it('accepts the webhook and delegates verification to SubscriptionWebhookSignatureService with the raw body + headers, BEFORE returning success', async () => {
    const result = await controller.webhook(fakeRequest, 'valid-sig', '1700000000', {
      event: 'subscription.updated',
    });

    expect(webhookSignature.verify).toHaveBeenCalledWith(rawBody, 'valid-sig', '1700000000');
    expect(result).toEqual({ received: true });
  });

  it('rejects (propagates 401) when the signature is invalid, and never reaches a success response', async () => {
    webhookSignature.verify.mockImplementation(() => {
      throw new UnauthorizedException('Invalid webhook signature');
    });

    await expect(
      controller.webhook(fakeRequest, 'bad-sig', '1700000000', { event: 'subscription.updated' })
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects (propagates 401) when the signature header is missing entirely', async () => {
    webhookSignature.verify.mockImplementation(() => {
      throw new UnauthorizedException('Missing webhook signature header');
    });

    await expect(
      controller.webhook(fakeRequest, undefined, '1700000000', { event: 'subscription.updated' })
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(webhookSignature.verify).toHaveBeenCalledWith(rawBody, undefined, '1700000000');
  });

  it('rejects (propagates 401) when the timestamp is stale (replay protection)', async () => {
    webhookSignature.verify.mockImplementation(() => {
      throw new UnauthorizedException(
        'Webhook timestamp outside allowed tolerance (possible replay)'
      );
    });

    await expect(
      controller.webhook(fakeRequest, 'valid-sig', '1000000000', { event: 'subscription.updated' })
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('rejects (propagates 503) when no webhook secret is configured at all', async () => {
    webhookSignature.verify.mockImplementation(() => {
      throw new ServiceUnavailableException('Subscription webhook receiver is not configured.');
    });

    await expect(
      controller.webhook(fakeRequest, 'valid-sig', '1700000000', { event: 'subscription.updated' })
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});
