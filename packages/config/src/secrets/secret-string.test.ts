import { describe, it, expect } from 'vitest';
import { SecretString } from './secret-string.js';

describe('SecretString', () => {
  it('reveal() returns the real raw value', () => {
    const secret = new SecretString('super-secret-value');
    expect(secret.reveal()).toBe('super-secret-value');
  });

  it('JSON.stringify never contains the raw value', () => {
    const secret = new SecretString('super-secret-value');
    const serialized = JSON.stringify({ secret });
    expect(serialized).not.toContain('super-secret-value');
    expect(serialized).toBe('{"secret":"[REDACTED]"}');
  });

  it('JSON.stringify of an array/nested structure never contains the raw value', () => {
    const secret = new SecretString('another-secret');
    const serialized = JSON.stringify({ nested: { list: [secret] } });
    expect(serialized).not.toContain('another-secret');
  });

  it('toString() is redacted', () => {
    const secret = new SecretString('super-secret-value');
    expect(secret.toString()).toBe('[REDACTED]');
  });

  it('template-literal / implicit string coercion is redacted', () => {
    const secret = new SecretString('super-secret-value');
    const interpolated = `value=${secret}`;
    expect(interpolated).toBe('value=[REDACTED]');
    expect(interpolated).not.toContain('super-secret-value');
  });

  it('String() coercion is redacted', () => {
    const secret = new SecretString('super-secret-value');
    expect(String(secret)).toBe('[REDACTED]');
  });

  it('console.log-style util.inspect coercion is redacted', () => {
    const secret = new SecretString('super-secret-value');
    const inspectSymbol = Symbol.for('nodejs.util.inspect.custom');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const inspected = (secret as any)[inspectSymbol]();
    expect(inspected).not.toContain('super-secret-value');
    expect(inspected).toContain('[REDACTED]');
  });

  it('different instances with different values both redact correctly', () => {
    const a = new SecretString('value-a');
    const b = new SecretString('value-b');
    expect(a.reveal()).toBe('value-a');
    expect(b.reveal()).toBe('value-b');
    expect(a.toString()).toBe('[REDACTED]');
    expect(b.toString()).toBe('[REDACTED]');
  });
});
