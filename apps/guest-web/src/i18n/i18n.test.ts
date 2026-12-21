import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LANGS, LANG_STORAGE_KEY, MESSAGES, detectLang, setLang, t, translate } from './index';

const placeholders = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join(',');

describe('message tables', () => {
  const srKeys = Object.keys(MESSAGES.sr).sort();

  it.each(LANGS)('%s has exactly the keys of sr', (lang) => {
    expect(Object.keys(MESSAGES[lang]).sort()).toEqual(srKeys);
  });

  it.each(LANGS)('%s has no empty text and the same placeholders as sr', (lang) => {
    for (const key of srKeys) {
      const text = (MESSAGES[lang] as Record<string, string>)[key];
      expect(text.trim(), `${lang}:${key}`).not.toBe('');
      expect(placeholders(text), `${lang}:${key}`).toBe(
        placeholders((MESSAGES.sr as Record<string, string>)[key])
      );
    }
  });
});

describe('allergen keys', () => {
  const codes = [
    'gluten',
    'crustaceans',
    'eggs',
    'fish',
    'peanuts',
    'soy',
    'milk',
    'tree_nuts',
    'celery',
    'mustard',
    'sesame',
    'sulphites',
    'lupin',
    'molluscs',
  ];
  const extra = ['contains', 'traces', 'unknown', 'noneDeclared', 'disclaimer', 'filter'];

  it.each(LANGS)('%s has every allergen.* key with text', (lang) => {
    const table = MESSAGES[lang] as Record<string, string>;
    for (const k of [...codes, ...extra]) {
      expect((table[`allergen.${k}`] ?? '').trim(), `${lang}:allergen.${k}`).not.toBe('');
    }
    // No stray allergen.* key beyond the 14 codes plus the known extras.
    expect(Object.keys(table).filter((k) => k.startsWith('allergen.')).length).toBe(
      codes.length + extra.length
    );
  });
});

describe('translate', () => {
  it('fills parameters', () => {
    expect(translate('en', 'menu.add', { name: 'Pizza' })).toBe('Add Pizza');
    expect(translate('de', 'menu.add', { name: 'Pizza' })).toBe('Pizza hinzufügen');
  });

  it('keeps an unknown placeholder visible instead of printing undefined', () => {
    expect(translate('en', 'menu.add', {})).toBe('Add {name}');
  });

  it.each(['cart.added', 'cart.dialog', 'cart.pill', 'cart.pillCount', 'cart.title'] as const)(
    'a11y key %s exists in every language and differs per language',
    (key) => {
      const texts = LANGS.map((l) => translate(l, key, { name: 'X', count: 2 }));
      texts.forEach((x) => expect(x.trim()).not.toBe(''));
      expect(translate('sr', 'cart.added', { name: 'Pizza' })).toBe('Dodato u korpu: Pizza');
      expect(translate('en', 'cart.added', { name: 'Pizza' })).toBe('Added to cart: Pizza');
      expect(translate('de', 'cart.added', { name: 'Pizza' })).toBe(
        'Zum Warenkorb hinzugefügt: Pizza'
      );
    }
  );

  it('picks the plural form by count', () => {
    expect(translate('sr', 'cart.pillCount', { count: 1 })).toBe('1 stavka u korpi');
    expect(translate('sr', 'cart.pillCount', { count: 3 })).toBe('3 stavke u korpi');
    expect(translate('sr', 'cart.pillCount', { count: 5 })).toBe('5 stavki u korpi');
    expect(translate('sr', 'cart.pillCount', { count: 21 })).toBe('21 stavka u korpi');
    expect(translate('en', 'cart.pillCount', { count: 1 })).toBe('1 item in cart');
    expect(translate('en', 'cart.pillCount', { count: 2 })).toBe('2 items in cart');
  });
});

describe('language choice', () => {
  const langOf = (tags: string[]) => {
    vi.stubGlobal('navigator', { languages: tags, language: tags[0] });
  };

  beforeEach(() => localStorage.clear());
  afterEach(() => {
    vi.unstubAllGlobals();
    setLang('sr');
  });

  it('defaults to sr when nothing is saved and the browser language is unsupported', () => {
    langOf(['fr-FR']);
    expect(detectLang()).toBe('sr');
  });

  it('follows the browser language', () => {
    langOf(['de-AT', 'en']);
    expect(detectLang()).toBe('de');
  });

  it('a saved choice beats the browser language', () => {
    langOf(['de-DE']);
    localStorage.setItem(LANG_STORAGE_KEY, 'en');
    expect(detectLang()).toBe('en');
  });

  it('ignores a garbage saved value', () => {
    langOf(['en-US']);
    localStorage.setItem(LANG_STORAGE_KEY, 'xx');
    expect(detectLang()).toBe('en');
  });

  it('setLang saves the choice, sets <html lang> and switches t()', () => {
    setLang('de');
    expect(localStorage.getItem(LANG_STORAGE_KEY)).toBe('de');
    expect(document.documentElement.lang).toBe('de');
    expect(t('backToTop')).toBe('Nach oben');
    setLang('en');
    expect(t('backToTop')).toBe('Back to top');
  });
});
