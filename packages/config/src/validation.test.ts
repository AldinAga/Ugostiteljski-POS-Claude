import { describe, it, expect } from 'vitest';
import { z } from 'zod';
import { validateConfig, validatePartialConfig, ConfigValidationError } from './validation';
import { AppConfigSchema, AuthConfigSchema, FeatureFlagsSchema } from './env';

describe('validateConfig', () => {
  it('returns success with parsed data (defaults applied) for valid input', () => {
    const result = validateConfig(AppConfigSchema, {});
    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      APP_ENV: 'development',
      LOG_LEVEL: 'info',
      SERVICE_NAME: 'pos-system',
    });
    expect(result.errors).toEqual([]);
  });

  it('coerces types declared with z.coerce (booleans/numbers from env strings)', () => {
    const result = validateConfig(FeatureFlagsSchema, { FEATURE_KDS: 'true' });
    expect(result.success).toBe(true);
    expect(result.data?.FEATURE_KDS).toBe(true);
  });

  it('throws a ConfigValidationError (fail-fast, default) when a required field is missing', () => {
    expect(() => validateConfig(AuthConfigSchema, {})).toThrow(ConfigValidationError);
  });

  it('the thrown ConfigValidationError carries the missing field errors', () => {
    try {
      validateConfig(AuthConfigSchema, {});
      expect.unreachable('validateConfig should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigValidationError);
      const configErr = err as ConfigValidationError;
      expect(configErr.errors.some((e) => e.path === 'JWT_SECRET' && e.code === 'missing')).toBe(
        true
      );
      // The human-readable message names the field so a misconfigured deploy is diagnosable.
      expect(configErr.message).toContain('JWT_SECRET');
    }
  });

  it('does not throw when failFast is disabled, returning structured errors instead', () => {
    const result = validateConfig(AuthConfigSchema, {}, { failFast: false });
    expect(result.success).toBe(false);
    expect(result.errors.some((e) => e.path === 'JWT_SECRET')).toBe(true);
  });

  it('reports an "invalid" (not "missing") error for a value that fails a refinement', () => {
    // JWT_SECRET has a minLength(16) constraint - too short is present-but-invalid.
    const result = validateConfig(AuthConfigSchema, { JWT_SECRET: 'short' }, { failFast: false });
    expect(result.success).toBe(false);
    const secretError = result.errors.find((e) => e.path === 'JWT_SECRET');
    expect(secretError?.code).toBe('invalid');
  });

  it('fail-fast only trips on missing fields, not merely-invalid ones', () => {
    // JWT_SECRET present but too short (invalid, not missing) - should NOT throw
    // even though other required behavior treats missing fields as fatal.
    const result = validateConfig(AuthConfigSchema, { JWT_SECRET: 'short' });
    expect(result.success).toBe(false);
  });
});

describe('validatePartialConfig', () => {
  it('keeps only keys that exist in the schema shape', () => {
    const result = validatePartialConfig(AppConfigSchema, {
      APP_ENV: 'production',
      UNKNOWN_FIELD: 'ignored',
    });
    expect(result).toEqual({ APP_ENV: 'production' });
    expect('UNKNOWN_FIELD' in result).toBe(false);
  });

  it("drops keys whose value fails that field's own validation", () => {
    const result = validatePartialConfig(AppConfigSchema, {
      APP_ENV: 'not-a-real-env',
    });
    expect('APP_ENV' in result).toBe(false);
  });

  it('drops explicit undefined values rather than including them', () => {
    const result = validatePartialConfig(AppConfigSchema, {
      APP_ENV: undefined,
    });
    expect('APP_ENV' in result).toBe(false);
  });

  it('returns an empty object for a non-ZodObject schema', () => {
    const result = validatePartialConfig(z.string(), { anything: 'x' });
    expect(result).toEqual({});
  });
});
