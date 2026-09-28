'use client';

import { useState } from 'react';
import { usePathname } from 'next/navigation';
import {
  Building2,
  ClipboardList,
  FileText,
  HeartPulse,
  LayoutDashboard,
  LogOut,
  Bell,
  Bug,
  ChevronLeft,
  ChevronRight,
  Headphones,
  Monitor,
  Puzzle,
  Repeat,
  ScrollText,
  Settings,
  Sparkles,
  Store,
  type LucideIcon,
} from 'lucide-react';
import { useAuthStore } from '@/stores/auth-store';
import { cn } from '@/lib/utils';

interface NavItem {
  name: string;
  href: string;
  icon: LucideIcon;
}

const navigation: NavItem[] = [
  { name: 'Nadzorna ploča', href: '/dashboard', icon: LayoutDashboard },
  { name: 'Klijenti', href: '/tenants', icon: Building2 },
  { name: 'Lokacije', href: '/locations', icon: Store },
  { name: 'Demo restorani', href: '/demo-tenants', icon: Sparkles },
  { name: 'Planovi', href: '/plans', icon: ClipboardList },
  { name: 'Pretplate', href: '/subscriptions', icon: Repeat },
  { name: 'Moduli', href: '/modules', icon: Puzzle },
  { name: 'Licence', href: '/entitlements', icon: FileText },
  { name: 'Uređaji', href: '/devices', icon: Monitor },
  { name: 'Stanje sistema', href: '/health', icon: HeartPulse },
  // No `GET /central/notifications` exists — the screen is demo fixtures only, and
  // the nav says so rather than presenting it as another live platform view.
  { name: 'Obavijesti (mock)', href: '/notifications', icon: Bell },
  { name: 'Podrška', href: '/support', icon: Headphones },
  { name: 'Izvještaji o padovima', href: '/crash-reports', icon: Bug },
  { name: 'Dnevnik aktivnosti', href: '/audit', icon: ScrollText },
  { name: 'Postavke', href: '/settings', icon: Settings },
];

export default function DashboardSidebar() {
  const pathname = usePathname();
  const [collapsed, setCollapsed] = useState(false);
  const { user, logout } = useAuthStore();

  return (
    <aside
      className={cn(
        'glass-panel fixed left-0 top-0 h-full border-r transition-all duration-200 z-40',
        collapsed ? 'w-16' : 'w-64'
      )}
      aria-label="Glavno navigacijsko meni"
    >
      <div className="flex flex-col h-full">
        {/* Brand */}
        <div className="flex items-center justify-between h-16 px-4 border-b border-white/60 dark:border-white/10">
          {!collapsed && (
            <a href="/dashboard" className="flex items-center gap-2.5">
              <span className="icon-chip h-9 w-9">
                <Building2 className="h-5 w-5" strokeWidth={2.25} />
              </span>
              <span className="font-bold text-lg admin-heading">Central Admin</span>
            </a>
          )}
          <button
            onClick={() => setCollapsed(!collapsed)}
            className="p-1.5 rounded-md hover:bg-white/60 dark:hover:bg-white/10 transition-colors"
            aria-label={collapsed ? 'Proširi meni' : 'Svedi meni'}
          >
            {collapsed ? (
              <ChevronRight className="w-5 h-5 text-gray-600 dark:text-gray-300" />
            ) : (
              <ChevronLeft className="w-5 h-5 text-gray-600 dark:text-gray-300" />
            )}
          </button>
        </div>

        {/* Navigation */}
        <nav className="flex-1 py-4 px-2 overflow-y-auto" aria-label="Glavna navigacija">
          <ul className="space-y-1" role="list">
            {navigation.map((item) => {
              const isActive = pathname === item.href || pathname.startsWith(item.href + '/');
              const Icon = item.icon;
              return (
                <li key={item.name}>
                  <a
                    href={item.href}
                    className={cn(
                      'flex items-center gap-3 px-3 py-2.5 rounded-lg transition-colors',
                      isActive
                        ? 'bg-gradient-to-r from-primary-500 to-fuchsia-600 text-white shadow-md shadow-primary-900/20'
                        : 'text-gray-600 dark:text-gray-300 hover:bg-white/60 dark:hover:bg-white/10'
                    )}
                    aria-current={isActive ? 'page' : undefined}
                  >
                    <Icon className="w-[18px] h-[18px] flex-shrink-0" strokeWidth={2} />
                    {!collapsed && <span className="font-medium text-sm">{item.name}</span>}
                  </a>
                </li>
              );
            })}
          </ul>
        </nav>

        {/* User section */}
        <div className="p-4 border-t border-white/60 dark:border-white/10">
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
              'flex items-center gap-2 w-full px-3 py-2 text-gray-600 dark:text-gray-300 hover:bg-white/60 dark:hover:bg-white/10 rounded-lg transition-colors',
              collapsed ? 'justify-center' : ''
            )}
          >
            <LogOut className="w-[18px] h-[18px] flex-shrink-0" strokeWidth={2} />
            {!collapsed && <span className="text-sm">Odjava</span>}
          </button>
        </div>
      </div>
    </aside>
  );
}
