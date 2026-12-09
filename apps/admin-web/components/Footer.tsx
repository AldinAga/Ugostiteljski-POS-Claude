// Docked footer bar, pinned to the bottom-right corner of the VIEWPORT (not the page
// flow) but as its own small chrome pill with a background+border, so it reads as a
// deliberate UI element sitting above content -- not raw text that visually collides
// with cards scrolling underneath it (the old bare-text version did). Sadrzaj je
// namerno hardkodovan - ne cita se iz baze/env.
export default function Footer() {
  return (
    <footer
      id="global-footer"
      className="pointer-events-none fixed bottom-3 right-3 z-40 select-none"
    >
      <span className="pointer-events-auto flex items-center gap-1 rounded-full border border-white/60 bg-white/95 px-3 py-1 text-xs text-gray-600 shadow-sm backdrop-blur-md dark:border-white/10 dark:bg-gray-900/95 dark:text-gray-300">
        Developed by:{' '}
        <a
          href="https://ald1n.com"
          target="_blank"
          rel="noopener noreferrer"
          className="font-semibold text-primary-600 transition-colors hover:text-primary-500 dark:text-primary-400"
        >
          Ald1n
        </a>
      </span>
    </footer>
  );
}
