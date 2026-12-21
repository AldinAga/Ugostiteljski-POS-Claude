import { create } from 'zustand';
import { LANGS, MESSAGES, type Lang, type MessageKey } from './messages';

export { LANGS, MESSAGES } from './messages';
export type { Lang, MessageKey } from './messages';

export const LANG_STORAGE_KEY = 'guest-lang';

function isLang(value: unknown): value is Lang {
  return typeof value === 'string' && (LANGS as readonly string[]).includes(value);
}

/** Saved choice wins, then the browser language, then Serbian (the default). */
export function detectLang(): Lang {
  try {
    const saved = localStorage.getItem(LANG_STORAGE_KEY);
    if (isLang(saved)) return saved;
  } catch {
    // localStorage can throw (private mode, blocked storage); fall through to the browser.
  }
  const nav = typeof navigator === 'undefined' ? [] : (navigator.languages ?? [navigator.language]);
  for (const tag of nav) {
    const base = String(tag).toLowerCase().split('-')[0];
    // Croatian/Bosnian/Montenegrin readers are served by the Serbian text.
    if (base === 'hr' || base === 'bs' || base === 'sh' || base === 'cnr') return 'sr';
    if (isLang(base)) return base;
  }
  return 'sr';
}

/** Sets <html lang>, <title> and the meta description, so nothing in the head stays Serbian. */
function applyHtmlLang(lang: Lang) {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = lang;
  document.title = translate(lang, 'meta.title');
  document
    .querySelector('meta[name="description"]')
    ?.setAttribute('content', translate(lang, 'meta.description'));
}

export const useLangStore = create<{ lang: Lang }>(() => ({ lang: detectLang() }));
applyHtmlLang(useLangStore.getState().lang);

export function setLang(lang: Lang) {
  try {
    localStorage.setItem(LANG_STORAGE_KEY, lang);
  } catch {
    // Not persisted; the choice still holds for this visit.
  }
  applyHtmlLang(lang);
  useLangStore.setState({ lang });
}

export type Params = Record<string, string | number>;

/** Pure translation: `count` in params selects the `_one`/`_few`/`_other` variant when present. */
export function translate(lang: Lang, key: MessageKey, params?: Params): string {
  const table = MESSAGES[lang];
  let template: string = table[key];
  if (params && typeof params.count === 'number') {
    const plural = `${key}_${new Intl.PluralRules(lang).select(params.count)}` as MessageKey;
    template = table[plural] ?? table[`${key}_other` as MessageKey] ?? template;
  }
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (m, name: string) =>
    name in params ? String(params[name]) : m
  );
}

/** Non-hook form for stores; reads the current language at call time. */
export function t(key: MessageKey, params?: Params): string {
  return translate(useLangStore.getState().lang, key, params);
}

/** Hook form: re-renders the component when the language changes. */
export function useT() {
  const lang = useLangStore((s) => s.lang);
  return {
    lang,
    t: (key: MessageKey, params?: Params) => translate(lang, key, params),
  };
}
