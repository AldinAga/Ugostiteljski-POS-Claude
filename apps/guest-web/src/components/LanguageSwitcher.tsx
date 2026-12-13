import { LANGS, setLang, useT } from '@/i18n';

/** SR / EN / DE toggle. Native <button>s, so keyboard and focus behave without extra code. */
export function LanguageSwitcher() {
  const { lang, t } = useT();
  return (
    <div className="lang-switcher" role="group" aria-label={t('lang.label')}>
      {LANGS.map((code) => (
        <button
          key={code}
          type="button"
          className={`lang-switcher-btn${code === lang ? ' lang-switcher-btn--active' : ''}`}
          aria-pressed={code === lang}
          lang={code}
          aria-label={t(`lang.${code}`)}
          onClick={() => setLang(code)}
        >
          {code.toUpperCase()}
        </button>
      ))}
    </div>
  );
}
