// Diskretan fiksni footer u donjem desnom uglu ekrana - kasa je radni
// (staff) ekran, pa footer ne sme da smeta dodiru/klikovima na dugmad ispod
// njega: sam <footer> ne hvata klikove, samo link unutar njega.
// Sadrzaj je namerno hardkodovan (ne cita se iz baze/env).
export function Footer() {
  return (
    <footer className="app-footer">
      Developed by:{' '}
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
