'use client';

import { useAuthStore } from '@/stores/auth-store';
import DashboardSidebar from '@/components/DashboardSidebar';
import DashboardHeader from '@/components/DashboardHeader';
import { MockModeBanner } from '@/components/DataState';
import { usePathname } from 'next/navigation';

export default function DashboardLayout({ children }: { children: React.ReactNode }) {
  const { isAuthenticated } = useAuthStore();
  const pathname = usePathname();
  const isAuthRoute = pathname.startsWith('/login');

  if (!isAuthenticated && !isAuthRoute) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50 dark:bg-gray-900">
        <p className="text-gray-500 dark:text-gray-400">Preusmjeravanje...</p>
      </div>
    );
  }

  if (isAuthRoute) {
    return <>{children}</>;
  }

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900">
      <DashboardSidebar />
      <DashboardHeader />
      <main className="lg:pl-64 pt-16 min-h-[calc(100vh-4rem)]">
        <div className="p-6 lg:p-8">
          <MockModeBanner />
          {children}
        </div>
      </main>
    </div>
  );
}
