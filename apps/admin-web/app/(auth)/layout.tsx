import type { Metadata } from 'next';

export const metadata: Metadata = {
  title: 'Prijava - Ugostiteljski POS Admin',
};

export default function AuthLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-gray-100 dark:bg-gray-900 px-4">
      {/* Brand header */}
      <div className="mb-8 text-center">
        <h1 className="text-2xl font-bold text-gray-900 dark:text-white">
          Ugostiteljski POS
        </h1>
        <p className="text-sm text-gray-600 dark:text-gray-400 mt-1">
          Administracija sustava
        </p>
      </div>

      <div className="w-full max-w-md">
        {children}
      </div>

      <p className="mt-8 text-xs text-gray-500 dark:text-gray-500">
        &copy; {new Date().getFullYear()} Ugostiteljski POS. Sva prava pridržana.
      </p>
    </div>
  );
}
