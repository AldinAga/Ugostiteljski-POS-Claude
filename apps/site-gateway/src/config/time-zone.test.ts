import { describe, expect, it } from 'vitest';
import { assertValidTimeZone } from './index.js';

describe('LOCATION_TIMEZONE validation at boot', () => {
  it('accepts a real IANA zone', () => {
    expect(() => assertValidTimeZone('Europe/Belgrade')).not.toThrow();
    expect(() => assertValidTimeZone('America/New_York')).not.toThrow();
  });

  it('fails fast with a message naming the setting and the bad value', () => {
    expect(() => assertValidTimeZone('Europe/Beograd')).toThrow(
      /LOCATION_TIMEZONE "Europe\/Beograd" is not a valid IANA time zone/
    );
  });
});
