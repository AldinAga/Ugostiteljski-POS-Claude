import { errorMessage } from '../../common/errors';
import * as crypto from 'node:crypto';
import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { SubscriptionWebhookSignatureService } from './subscription-webhook-signature.service';

function sign(secret: string, timestamp: string, body: string): string {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
}

function fakeConfigService(value: { secret: string; toleranceSeconds: number } | undefined) {
  return { get: jest.fn().mockReturnValue(value) } as any;
}

describe('SubscriptionWebhookSignatureService', () => {
  const SECRET = 'test-webhook-secret';
  const BODY = JSON.stringify({ event: 'subscription.updated', tenantId: 'tenant-1' });

  describe('when SUBSCRIPTION_WEBHOOK_SECRET is not configured', () => {
    it('rejects every webhook with 503, never silently accepting an unsigned request', () => {
      const service = new SubscriptionWebhookSignatureService(fakeConfigService(undefined));
      const nowSeconds = String(Math.floor(Date.now() / 1000));
      const signature = sign('irrelevant-because-unconfigured', nowSeconds, BODY);

      expect(() => service.verify(Buffer.from(BODY), signature, nowSeconds)).toThrow(
        ServiceUnavailableException
      );
      expect(service.isConfigured()).toBe(false);
    });
  });

  describe('when configured', () => {
    let service: SubscriptionWebhookSignatureService;

    beforeEach(() => {
      service = new SubscriptionWebhookSignatureService(
        fakeConfigService({ secret: SECRET, toleranceSeconds: 300 })
      );
    });

    it('accepts a valid signature computed over the exact raw body and timestamp', () => {
      const nowSeconds = String(Math.floor(Date.now() / 1000));
      const signature = sign(SECRET, nowSeconds, BODY);

      expect(() => service.verify(Buffer.from(BODY), signature, nowSeconds)).not.toThrow();
    });

    it('rejects a signature computed with the wrong secret', () => {
      const nowSeconds = String(Math.floor(Date.now() / 1000));
      const signature = sign('wrong-secret', nowSeconds, BODY);

      expect(() => service.verify(Buffer.from(BODY), signature, nowSeconds)).toThrow(
        UnauthorizedException
      );
    });

    it('rejects a signature computed over a tampered body (payload was mutated in transit)', () => {
      const nowSeconds = String(Math.floor(Date.now() / 1000));
      const signature = sign(SECRET, nowSeconds, BODY);
      const tamperedBody = JSON.stringify({
        event: 'subscription.updated',
        tenantId: 'tenant-EVIL',
      });

      expect(() => service.verify(Buffer.from(tamperedBody), signature, nowSeconds)).toThrow(
        UnauthorizedException
      );
    });

    it('rejects a request with no signature header at all', () => {
      const nowSeconds = String(Math.floor(Date.now() / 1000));

      expect(() => service.verify(Buffer.from(BODY), undefined, nowSeconds)).toThrow(
        UnauthorizedException
      );
    });

    it('rejects a request with no timestamp header at all', () => {
      const signature = sign(SECRET, '1234567890', BODY);

      expect(() => service.verify(Buffer.from(BODY), signature, undefined)).toThrow(
        UnauthorizedException
      );
    });

    it('rejects a non-numeric timestamp header', () => {
      const signature = sign(SECRET, 'not-a-number', BODY);

      expect(() => service.verify(Buffer.from(BODY), signature, 'not-a-number')).toThrow(
        UnauthorizedException
      );
    });

    it('rejects a stale timestamp outside the tolerance window (replay of an old, otherwise-valid signature)', () => {
      const staleTimestamp = String(Math.floor(Date.now() / 1000) - 3600); // 1 hour old, tolerance is 300s
      const signature = sign(SECRET, staleTimestamp, BODY);

      expect(() => service.verify(Buffer.from(BODY), signature, staleTimestamp)).toThrow(
        UnauthorizedException
      );
    });

    it('rejects a timestamp too far in the future (clock-skew abuse), not just too old', () => {
      const futureTimestamp = String(Math.floor(Date.now() / 1000) + 3600);
      const signature = sign(SECRET, futureTimestamp, BODY);

      expect(() => service.verify(Buffer.from(BODY), signature, futureTimestamp)).toThrow(
        UnauthorizedException
      );
    });

    it('accepts a timestamp right at the edge of the tolerance window', () => {
      const edgeTimestamp = String(Math.floor(Date.now() / 1000) - 299);
      const signature = sign(SECRET, edgeTimestamp, BODY);

      expect(() => service.verify(Buffer.from(BODY), signature, edgeTimestamp)).not.toThrow();
    });

    it('treats a missing raw body as an empty buffer rather than throwing a TypeError', () => {
      const nowSeconds = String(Math.floor(Date.now() / 1000));
      const signature = sign(SECRET, nowSeconds, '');

      expect(() => service.verify(undefined, signature, nowSeconds)).not.toThrow();
    });

    it('never throws the secret itself in any error message', () => {
      const nowSeconds = String(Math.floor(Date.now() / 1000));
      try {
        service.verify(Buffer.from(BODY), 'garbage-signature', nowSeconds);
        fail('expected verify() to throw');
      } catch (err) {
        // errorMessage(), not err.message: if verify() ever threw a bare
        // string containing the secret, `err.message` would be undefined and
        // this assertion would pass vacuously. Stringifying covers that too.
        expect(errorMessage(err)).not.toContain(SECRET);
      }
    });
  });
});
