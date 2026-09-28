'use client';

import { useAuthStore } from '@/stores/auth-store';
import DashboardSidebar from '@/components/DashboardSidebar';
import DashboardHeader from '@/components/DashboardHeader';
import SessionErrorScreen from '@/components/SessionErrorScreen';

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);
  const hasBootstrapped = useAuthStore((state) => state.hasBootstrapped);
  const bootstrapError = useAuthStore((state) => state.error);

  if (hasBootstrapped && !isAuthenticated && bootstrapError) {
    return <SessionErrorScreen message={bootstrapError} />;
  }

  if (!hasBootstrapped || !isAuthenticated) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-gray-900">
        <p role="status" className="text-gray-500 dark:text-gray-400">
          Učitavanje...
        </p>
      </div>
    );
  }

  return (
    <div className="min-h-screen relative">
      <div className="mesh-bg" aria-hidden="true" />
      <DashboardSidebar />
      <DashboardHeader />
      <main className="relative z-10 lg:pl-64 pt-16 min-h-[calc(100vh-4rem)]">
        <div className="p-6 lg:p-8 page-enter">{children}</div>
      </main>
    </div>
  );
}
