'use client';

import { useState } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useAuthStore } from '@/stores/auth-store';
import { PERMISSIONS, hasAnyPermission } from '@/lib/permissions';

/**
 * `anyOf: []` (or omitted) means the route's data is readable by any
 * authenticated employee — the matching cloud-api GET carries no
 * `@RequirePermission`. Everything else lists the real key(s) the server
 * enforces on that route's primary endpoint.
 *
 * Hrefs are the actual App Router paths: `(dashboard)` is a route *group*, so
 * it contributes no URL segment — these pages live at `/`, `/locations`, … not
 * under a `/dashboard` prefix.
 */
export interface NavItem {
  name: string;
  href: string;
  icon: string;
  anyOf?: readonly string[];
}

export const navigation: readonly NavItem[] = [
  { name: 'Nadzorna ploča', href: '/', icon: '📊' },
  { name: 'Lokacije', href: '/locations', icon: '🏪' },
  { name: 'Artikli', href: '/items', icon: '📦' },
  { name: 'Jedinice mjere', href: '/units-of-measure', icon: '⚖️' },
  { name: 'Magacin', href: '/magacin', icon: '🏭' },
  { name: 'Raspored stolova', href: '/tables', icon: '🪑' },
  { name: 'Nabava', href: '/procurement', icon: '🛒' },
  { name: 'Zaposlenici', href: '/staff', icon: '👥', anyOf: [PERMISSIONS.TENANCY_USERS_MANAGE] },
  { name: 'Izvještaji', href: '/reports', icon: '📈', anyOf: [PERMISSIONS.ANALYTICS_REPORTS_VIEW] },
  {
    name: 'Postavke',
    href: '/settings',
    icon: '⚙️',
    anyOf: [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.TENANCY_MODULES_MANAGE],
  },
];

/** Pure, testable nav filter: an item survives only if the caller holds one of its keys. */
export function visibleNavigation(
  permissions: readonly string[] | null | undefined,
  items: readonly NavItem[] = navigation
): NavItem[] {
  return items.filter((item) => hasAnyPermission(permissions, item.anyOf ?? []));
}

export default function DashboardSidebar() {
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  const { user, logout } = useAuthStore();
  const items = visibleNavigation(user?.permissions);

  return (
    <aside
      className={`fixed left-0 top-0 h-full bg-gradient-to-b from-white to-gray-50 dark:from-gray-800 dark:to-gray-900 border-r border-gray-200 dark:border-gray-700 transition-all duration-200 z-40 ${collapsed ? 'w-16' : 'w-64'}`}
      aria-label="Glavno navigacijsko meni"
    >
      <div className="flex flex-col h-full">
        {/* Brand */}
        <div className="flex items-center justify-between h-16 px-4 border-b border-gray-200 dark:border-gray-700">
          {!collapsed && (
            <Link href="/" className="flex items-center gap-2">
              <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-gradient-to-br from-primary-500 to-primary-700 text-lg shadow-sm shadow-primary-900/20">
                🍽️
              </span>
              <span className="font-bold text-lg admin-heading">POS Admin</span>
            </Link>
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
            {items.map((item) => {
              const isActive =
                item.href === '/'
                  ? pathname === '/'
                  : pathname === item.href || pathname.startsWith(item.href + '/');
              return (
                <li key={item.name}>
                  <Link
                    href={item.href}
                    className={`flex items-center gap-3 px-3 py-2.5 rounded-lg transition-colors ${
                      isActive
                        ? 'bg-gradient-to-r from-primary-500 to-primary-700 text-white shadow-sm shadow-primary-900/20'
                        : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700'
                    }`}
                    aria-current={isActive ? 'page' : undefined}
                  >
                    <span className="text-lg flex-shrink-0">{item.icon}</span>
                    {!collapsed && <span className="font-medium">{item.name}</span>}
                  </Link>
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
            </div>
          )}
          <button
            type="button"
            onClick={() => void logout()}
            aria-label="Odjava"
            className={`flex items-center gap-2 w-full px-3 py-2 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-700 rounded-lg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 ${
              collapsed ? 'justify-center' : ''
            }`}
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
