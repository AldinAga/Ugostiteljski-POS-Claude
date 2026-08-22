'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { useAuthStore } from '@/stores/auth-store';
import DashboardSidebar from '@/components/DashboardSidebar';
import DashboardHeader from '@/components/DashboardHeader';

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const router = useRouter();
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);

  // The session lives in localStorage (zustand persist), so it is unavailable
  // during SSR and on the very first client render. Redirecting before
  // rehydration finishes would bounce every signed-in reload to /login.
  const hydrated = useAuthStore((s) => s.hasHydrated);

  useEffect(() => {
    if (hydrated && !isAuthenticated) {
      router.replace('/login');
    }
  }, [hydrated, isAuthenticated, router]);

  if (!hydrated || !isAuthenticated) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-gray-900">
        <p role="status" className="text-gray-500 dark:text-gray-400">
          Učitavanje...
        </p>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900">
      <DashboardSidebar />
      <DashboardHeader />
      <main className="lg:pl-64 pt-16 min-h-[calc(100vh-4rem)]">
        <div className="p-6 lg:p-8">{children}</div>
      </main>
    </div>
  );
}
