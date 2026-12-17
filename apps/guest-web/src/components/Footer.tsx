import { useT } from '@/i18n';
import { LanguageSwitcher } from './LanguageSwitcher';

// Diskretan fiksni footer u donjem desnom uglu. Sadrzaj je namerno
// hardkodovan (ne cita se iz baze/env). Pozicioniran iznad .cart-pill
// (koji zauzima celu donju traku, z-index 20) da ga ne prekriva.
export function Footer() {
  const { t } = useT();
  return (
    <footer className="app-footer">
      <LanguageSwitcher />
      {t('footer.developedBy')}{' '}
      <a
        href="https://ald1n.com"
        target="_blank"
        rel="noopener noreferrer"
        className="app-footer-link"
      >
        Ald1n
      </a>
    </footer>
  );
}
