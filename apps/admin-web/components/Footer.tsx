// Diskretan fiksni footer, prikazan na svim stranicama (ubacen u root layout,
// van {children}). Sadrzaj je namerno hardkodovan - ne cita se iz baze/env.
export default function Footer() {
  return (
    <footer className="fixed bottom-1 right-2 z-40 pointer-events-none select-none text-xs text-gray-400 dark:text-gray-500">
      <span className="pointer-events-auto">
        Developed by:{' '}
        <a
          href="https://ald1n.com"
          target="_blank"
          rel="noopener noreferrer"
          className="hover:text-primary-500 transition-colors"
        >
          Ald1n
        </a>
      </span>
    </footer>
  );
}
