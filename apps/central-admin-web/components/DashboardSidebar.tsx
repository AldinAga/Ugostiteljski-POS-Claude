'use client';

'use client';

import { useState } from 'react';
import { usePathname } from 'next/navigation';
import { useAuthStore } from '@/stores/auth-store';
import { cn } from '@/lib/utils';

export default function DashboardSidebar() {
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  const { user, logout } = useAuthStore();

  const navigation = [
    { name: 'Dashboard', href: '/dashboard', icon: '📊' },
    { name: 'Tenanti', href: '/dashboard/tenants', icon: '🏢' },
    { name: 'Lokacije', href: '/dashboard/locations', icon: '🏪' },
    { name: 'Planovi', href: '/dashboard/plans', icon: '📋' },
    { name: 'Pretplate', href: '/dashboard/subscriptions', icon: '🔁' },
    { name: 'Moduli', href: '/dashboard/modules', icon: '🧩' },
    { name: 'Entitlements', href: '/dashboard/entitlements', icon: '📄' },
    { name: 'Uređaji', href: '/dashboard/devices', icon: '🖥️' },
    { name: 'Health', href: '/dashboard/health', icon: '💓' },
    // No `GET /central/notifications` exists — the screen is demo fixtures only, and
    // the nav says so rather than presenting it as another live platform view.
    { name: 'Obavijesti (mock)', href: '/dashboard/notifications', icon: '🔔' },
    { name: 'Podrška', href: '/dashboard/support', icon: '🎧' },
    { name: 'Crash izvještaji', href: '/dashboard/crash-reports', icon: '💥' },
    { name: 'Audit', href: '/dashboard/audit', icon: '📜' },
    { name: 'Postavke', href: '/dashboard/settings', icon: '⚙️' },
  ];

  return (
    <aside
      className={cn(
        'fixed left-0 top-0 h-full bg-white dark:bg-gray-800 border-r border-gray-200 dark:border-gray-700 transition-all duration-200 z-40',
        collapsed ? 'w-16' : 'w-64'
      )}
      aria-label="Glavno navigacijsko meni"
    >
      <div className="flex flex-col h-full">
        {/* Brand */}
        <div className="flex items-center justify-between h-16 px-4 border-b border-gray-200 dark:border-gray-700">
          {!collapsed && (
            <a href="/dashboard" className="flex items-center gap-2">
              <span className="text-2xl">🏢</span>
              <span className="font-bold text-lg text-gray-900 dark:text-white">Central Admin</span>
            </a>
          )}
          <button
            onClick={() => setCollapsed(!collapsed)}
            className="p-1.5 rounded-md hover:bg-gray-100 dark:hover:bg-gray-700 transition-colors"
            aria-label={collapsed ? 'Proširi meni' : 'Svedi meni'}
          >
            <svg
              className="w-5 h-5 text-gray-600 dark:text-gray-300"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              {collapsed ? (
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M9 5l7 7-7 7"
                />
              ) : (
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  strokeWidth={2}
                  d="M15 19l-7-7 7-7"
                />
              )}
            </svg>
          </button>
        </div>

        {/* Navigation */}
        <nav className="flex-1 py-4 px-2 overflow-y-auto" aria-label="Glavna navigacija">
          <ul className="space-y-1" role="list">
            {navigation.map((item) => {
              const isActive = pathname === item.href || pathname.startsWith(item.href + '/');
              return (
                <li key={item.name}>
                  <a
                    href={item.href}
                    className={cn(
                      'flex items-center gap-3 px-3 py-2.5 rounded-lg transition-colors',
                      isActive
                        ? 'bg-primary-50 dark:bg-primary-900/30 text-primary-700 dark:text-primary-300'
                        : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'
                    )}
                    aria-current={isActive ? 'page' : undefined}
                  >
                    <span className="text-lg flex-shrink-0">{item.icon}</span>
                    {!collapsed && <span className="font-medium">{item.name}</span>}
                  </a>
                </li>
              );
            })}
          </ul>
        </nav>

        {/* User section */}
        <div className="p-4 border-t border-gray-200 dark:border-gray-700">
          {!collapsed && user && (
            <div className="mb-4">
              <p className="font-medium text-gray-900 dark:text-white truncate">{user.name}</p>
              <p className="text-xs text-gray-500 dark:text-gray-400 truncate">{user.email}</p>
              <p className="text-xs text-primary-600 dark:text-primary-400 mt-1 capitalize">
                {user.role.replace(/_/g, ' ')}
              </p>
            </div>
          )}
          <button
            onClick={() => void logout()}
            className={cn(
              'flex items-center gap-2 w-full px-3 py-2 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors',
              collapsed ? 'justify-center' : ''
            )}
          >
            <svg
              className="w-5 h-5 flex-shrink-0"
              fill="none"
              stroke="currentColor"
              viewBox="0 0 24 24"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1"
              />
            </svg>
            {!collapsed && <span>Odjava</span>}
          </button>
        </div>
      </div>
    </aside>
  );
}
