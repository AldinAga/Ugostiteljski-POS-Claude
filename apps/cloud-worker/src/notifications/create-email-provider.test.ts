import { describe, expect, it } from 'vitest';
import { createEmailProvider } from './email-provider.factory.js';
import { HttpEmailProvider } from './http-email.provider.js';
import { NoopEmailProvider } from './noop-email.provider.js';

describe('createEmailProvider', () => {
  it('selects NoopEmailProvider when EMAIL_PROVIDER=noop', () => {
    const provider = createEmailProvider({
      provider: 'noop',
      apiUrl: undefined,
      apiToken: undefined,
      from: undefined,
      timeoutMs: 15000,
    });

    expect(provider).toBeInstanceOf(NoopEmailProvider);
  });

  it('selects HttpEmailProvider when EMAIL_PROVIDER=http and apiUrl/from are set', () => {
    const provider = createEmailProvider({
      provider: 'http',
      apiUrl: 'https://email.example.com/send',
      apiToken: 'secret',
      from: 'noreply@ugostiteljski-pos.example',
      timeoutMs: 15000,
    });

    expect(provider).toBeInstanceOf(HttpEmailProvider);
  });

  it('falls back to NoopEmailProvider when EMAIL_PROVIDER=http but apiUrl/from are missing', () => {
    // envSchema.superRefine (src/config/index.ts) should make this
    // unreachable via real env vars, but createEmailProvider() accepts an
    // arbitrary config object, so this defensive branch must hold too.
    const provider = createEmailProvider({
      provider: 'http',
      apiUrl: undefined,
      apiToken: undefined,
      from: undefined,
      timeoutMs: 15000,
    });

    expect(provider).toBeInstanceOf(NoopEmailProvider);
  });
});
