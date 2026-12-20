import { afterEach, describe, expect, it, vi } from 'vitest';
import { STAFF_TEXT, staffLang, staffText } from './staffText';

describe('staff text', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('every language has exactly the same keys and no empty text', () => {
    const keys = Object.keys(STAFF_TEXT.sr).sort();
    expect(Object.keys(STAFF_TEXT.en).sort()).toEqual(keys);
    expect(Object.keys(STAFF_TEXT.de).sort()).toEqual(keys);
    for (const lang of Object.values(STAFF_TEXT)) {
      for (const value of Object.values(lang)) expect(value.trim()).not.toBe('');
    }
  });

  it('follows navigator.language and falls back to Serbian', () => {
    vi.stubGlobal('navigator', { language: 'de-AT' });
    expect(staffLang()).toBe('de');
    expect(staffText('done')).toBe('Erledigt');
    vi.stubGlobal('navigator', { language: 'en-US' });
    expect(staffText('done')).toBe('Done');
    vi.stubGlobal('navigator', { language: 'fr-FR' });
    expect(staffText('done')).toBe('Gotovo');
  });
});
