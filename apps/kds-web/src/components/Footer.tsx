import styles from './Footer.module.css';

// Diskretan fiksni footer u donjem desnom uglu ekrana - KDS je radni
// (kuhinjski) ekran, pa footer ne sme da smeta dodiru na dugmad ispod njega:
// sam <footer> ne hvata klikove, samo link unutar njega.
// Sadrzaj je namerno hardkodovan (ne cita se iz baze/env).
export function Footer() {
  return (
    <footer className={styles.footer}>
      Developed by:{' '}
      <a
        href="https://ald1n.com"
        target="_blank"
        rel="noopener noreferrer"
        className={styles.link}
      >
        Ald1n
      </a>
    </footer>
  );
}
