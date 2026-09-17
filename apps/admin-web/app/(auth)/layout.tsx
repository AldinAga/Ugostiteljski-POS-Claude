import type { Metadata } from 'next';
import { LoginBackground } from '@/components/LoginBackground';

export const metadata: Metadata = {
  title: 'Prijava - Ugostiteljski POS Admin',
};

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative min-h-screen flex flex-col items-center justify-center px-4 overflow-hidden">
      {/* Configurable in central-admin-web (Postavke > Login pozadina): one photo, a
          slideshow, or an autoplaying YouTube video -- falls back to a fixed default photo
          until an operator sets one. A dark gradient scrim keeps the form/text readable in
          both themes regardless of which mode is active. */}
      <LoginBackground />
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
