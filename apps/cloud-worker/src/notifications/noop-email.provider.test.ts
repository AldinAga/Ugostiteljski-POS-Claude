import { describe, expect, it } from 'vitest';
import { EMAIL_NOT_CONFIGURED_ERROR, NoopEmailProvider } from './noop-email.provider.js';
import type { EmailMessage } from './email.types.js';

const MESSAGE: EmailMessage = {
  to: 'owner@example.com',
  subject: 'Low stock',
  body: 'Kava < 2kg',
};

describe('NoopEmailProvider', () => {
  it('always reports failed, never sent', async () => {
    const result = await new NoopEmailProvider().send(MESSAGE);

    expect(result.status).toBe('failed');
    expect(result.status).not.toBe('sent');
    expect(result.error).toBe(EMAIL_NOT_CONFIGURED_ERROR);
    expect(result.providerMessageId).toBeUndefined();
    // Deterministic and permanent: retrying can never conjure credentials.
    expect(result.retryable).toBe(false);
  });
});
