import { describe, expect, it } from 'vitest';
import { HttpWebhookProvider } from './http-webhook.provider.js';
import { NoopWebhookProvider, WEBHOOK_NOT_CONFIGURED_ERROR } from './noop-webhook.provider.js';
import { createWebhookProvider } from './webhook-provider.factory.js';

describe('createWebhookProvider', () => {
  it('returns the no-op provider by default, so an unconfigured channel fails visibly', () => {
    expect(createWebhookProvider({ provider: 'noop', timeoutMs: 10000 })).toBeInstanceOf(
      NoopWebhookProvider
    );
  });

  it('returns the HTTP provider when the channel is switched on', () => {
    expect(createWebhookProvider({ provider: 'http', timeoutMs: 10000 })).toBeInstanceOf(
      HttpWebhookProvider
    );
  });
});

describe('NoopWebhookProvider', () => {
  it('fails honestly and permanently rather than reporting a send that did not happen', async () => {
    const result = await new NoopWebhookProvider().send({
      url: 'https://tenant.example/hooks',
      secret: 's',
      payload: {},
    });

    expect(result.status).toBe('failed');
    expect(result.error).toBe(WEBHOOK_NOT_CONFIGURED_ERROR);
    // Permanent: retrying cannot switch the channel on, and burning the retry
    // budget would only delay the honest failure.
    expect(result.retryable).toBe(false);
  });
});
