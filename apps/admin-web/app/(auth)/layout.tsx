import type { Metadata } from 'next';
import BackToTop from '@/components/BackToTop';
import { LoginBackground } from '@/components/LoginBackground';

export const metadata: Metadata = {
  title: 'Prijava - Upravljanje lokalom',
};

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative min-h-screen flex flex-col items-center justify-center px-4 overflow-hidden">
      {/* Configured by the deployment (LOGIN_BACKGROUND_URL on cloud-api): one photo or a
          slideshow -- falls back to a fixed default photo when unset. A dark gradient scrim keeps the form/text readable in
          both themes regardless of which mode is active. */}
      <LoginBackground />
      <div
        className="absolute inset-0 -z-10 bg-gradient-to-b from-gray-950/55 via-gray-950/45 to-gray-950/75"
        aria-hidden="true"
      />

      {/* Brand header */}
      <div className="mb-8 text-center">
        <h1 className="text-2xl font-bold text-white drop-shadow-sm">Ugostiteljski POS</h1>
        <p className="text-sm text-white/70 mt-1">Upravljanje lokalom</p>
      </div>

      <div className="w-full max-w-md">{children}</div>

      {/* Solid-ish band: bare text over the photo failed WCAG AA (4.5:1); white on gray-950/85 clears 10:1 even over a bright frame. */}
      <p className="mt-8 rounded-full bg-gray-950/85 px-4 py-1.5 text-xs text-white backdrop-blur-sm">
        &copy; {new Date().getFullYear()} Ugostiteljski POS. Sva prava pridržana.
      </p>
      <BackToTop />
    </div>
  );
}
