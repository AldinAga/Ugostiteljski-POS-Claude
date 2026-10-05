import { useLocation } from 'react-router-dom';

// Diskretan fiksni footer u donjem desnom uglu ekrana - kasa je radni
// (staff) ekran, pa footer ne sme da smeta dodiru/klikovima na dugmad ispod
// njega: sam <footer> ne hvata klikove, samo link unutar njega.
// Sadrzaj je namerno hardkodovan (ne cita se iz baze/env).
//
// Not rendered on the payment screen: its primary action (the cash pay button) sits in the same
// bottom-right corner, and at 1440x900 the badge covered it. Must render inside the router.
const HIDDEN_ON = new Set(['/payment']);

export function Footer() {
  const { pathname } = useLocation();
  if (HIDDEN_ON.has(pathname)) return null;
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
