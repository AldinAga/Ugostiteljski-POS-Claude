import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Prijava - Ugostiteljski POS Admin',
};

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative min-h-screen flex flex-col items-center justify-center px-4 overflow-hidden">
      {/* Full-bleed food photography, not a flat colour — the login screen is the very
          first thing a restaurant owner sees, so it carries the same "premium, not
          generic admin panel" language as the redesigned dashboard rather than a bare
          gray-100 rectangle. A dark gradient scrim keeps the form/text readable in
          both themes without needing a separate light/dark image. Photo: Pexels
          (royalty-free), id 30682986 -- moody close-up food styling. */}
      <div
        className="absolute inset-0 -z-10 bg-cover bg-center"
        style={{ backgroundImage: "url('https://images.pexels.com/photos/30682986/pexels-photo-30682986.jpeg?auto=compress&cs=tinysrgb&w=1920')" }}
        aria-hidden="true"
      />
      <div className="absolute inset-0 -z-10 bg-gradient-to-b from-gray-950/55 via-gray-950/45 to-gray-950/75" aria-hidden="true" />

      {/* Brand header */}
      <div className="mb-8 text-center">
        <h1 className="text-2xl font-bold text-white drop-shadow-sm">Ugostiteljski POS</h1>
        <p className="text-sm text-white/70 mt-1">Administracija sistema</p>
      </div>

      <div className="w-full max-w-md">{children}</div>

      <p className="mt-8 text-xs text-white/50">
        &copy; {new Date().getFullYear()} Ugostiteljski POS. Sva prava pridržana.
      </p>
    </div>
  );
}
