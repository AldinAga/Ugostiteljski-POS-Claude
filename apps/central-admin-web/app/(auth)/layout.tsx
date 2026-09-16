import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Prijava - Central Admin',
};

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="relative min-h-screen flex flex-col items-center justify-center px-4 overflow-hidden">
      {/* Same reasoning as admin-web's own (auth)/layout.tsx: a full-bleed photo
          instead of a flat gray-100 rectangle. Different photo so the two apps stay
          visually distinct -- this is the cross-tenant SaaS-operator panel, so a wider
          "restaurant at night" atmosphere shot reads better than a single-dish
          close-up. Photo: Pexels (royalty-free), id 38390360. */}
      <div
        className="absolute inset-0 -z-10 bg-cover bg-center"
        style={{ backgroundImage: "url('https://images.pexels.com/photos/38390360/pexels-photo-38390360.jpeg?auto=compress&cs=tinysrgb&w=1920')" }}
        aria-hidden="true"
      />
      <div className="absolute inset-0 -z-10 bg-gradient-to-b from-gray-950/55 via-gray-950/45 to-gray-950/75" aria-hidden="true" />

      <div className="mb-8 text-center">
        <h1 className="text-2xl font-bold text-white drop-shadow-sm">Ugostiteljski POS</h1>
        <p className="text-sm text-white/70 mt-1">Centralna administracija</p>
      </div>

      <div className="w-full max-w-md">{children}</div>

      <p className="mt-8 text-xs text-white/50">
        &copy; {new Date().getFullYear()} Ugostiteljski POS. Sva prava pridržana.
      </p>
    </div>
  );
}
