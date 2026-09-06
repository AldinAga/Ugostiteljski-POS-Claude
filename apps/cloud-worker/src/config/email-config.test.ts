import { describe, expect, it } from 'vitest';
import { envSchema } from './index.js';

/**
 * Minimal env this worker needs to boot, independent of the email fields
 * under test — keeps each case below focused on EMAIL_PROVIDER validation.
 */
const BASE_ENV = { NODE_ENV: 'development' } as const;

describe('envSchema EMAIL_PROVIDER validation', () => {
  it('defaults EMAIL_PROVIDER to noop and allows EMAIL_API_URL/EMAIL_FROM to be absent', () => {
    const result = envSchema.safeParse(BASE_ENV);

    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.EMAIL_PROVIDER).toBe('noop');
      expect(result.data.EMAIL_API_URL).toBeUndefined();
      expect(result.data.EMAIL_FROM).toBeUndefined();
    }
  });

  it('rejects EMAIL_PROVIDER=http when EMAIL_API_URL and EMAIL_FROM are both missing', () => {
    const result = envSchema.safeParse({ ...BASE_ENV, EMAIL_PROVIDER: 'http' });

    expect(result.success).toBe(false);
    if (!result.success) {
      const paths = result.error.issues.map((i) => i.path.join('.'));
      expect(paths).toContain('EMAIL_API_URL');
      expect(paths).toContain('EMAIL_FROM');
    }
  });

  it('rejects EMAIL_PROVIDER=http when only EMAIL_FROM is missing', () => {
    const result = envSchema.safeParse({
      ...BASE_ENV,
      EMAIL_PROVIDER: 'http',
      EMAIL_API_URL: 'https://email.example.com/send',
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      const paths = result.error.issues.map((i) => i.path.join('.'));
      expect(paths).toEqual(['EMAIL_FROM']);
    }
  });

  it('accepts EMAIL_PROVIDER=http when EMAIL_API_URL and EMAIL_FROM are both set', () => {
    const result = envSchema.safeParse({
      ...BASE_ENV,
      EMAIL_PROVIDER: 'http',
      EMAIL_API_URL: 'https://email.example.com/send',
      EMAIL_FROM: 'noreply@ugostiteljski-pos.example',
    });

    expect(result.success).toBe(true);
  });
});
