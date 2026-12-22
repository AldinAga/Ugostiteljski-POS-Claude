/** @author Ald1n <https://ald1n.com> */
import { describe, expect, it } from 'vitest';
import { resolveApiBase } from './client';

describe('resolveApiBase', () => {
  it('keeps the same-origin dev proxy when no base URL is configured', () => {
    expect(resolveApiBase(undefined)).toBe('/api/backend');
    expect(resolveApiBase('')).toBe('/api/backend');
    expect(resolveApiBase('   ')).toBe('/api/backend');
  });

  it('points at the configured API origin over https', () => {
    expect(resolveApiBase('https://api-pos.ald1n.com')).toBe('https://api-pos.ald1n.com/api/v1');
  });

  it('tolerates trailing slashes and surrounding spaces', () => {
    expect(resolveApiBase(' https://api-pos.ald1n.com// ')).toBe(
      'https://api-pos.ald1n.com/api/v1'
    );
  });
});
