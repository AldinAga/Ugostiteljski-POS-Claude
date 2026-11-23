'use client';

import type { Ref } from 'react';
import { Bell, Menu, Moon, Search, Sun } from 'lucide-react';
import { useAuthStore } from '@/stores/auth-store';
import { useTheme } from '@/hooks/useTheme';
import { DemoChip } from './DemoChip';

export interface DashboardHeaderProps {
  /** Mobile drawer state, owned by DashboardShell. */
  menuOpen: boolean;
  onMenuClick: () => void;
  menuButtonRef?: Ref<HTMLButtonElement>;
  /** Desktop sidebar is the 64px rail, so the header's left offset shrinks to match. */
  railCollapsed: boolean;
}

export default function DashboardHeader({
  menuOpen,
  onMenuClick,
  menuButtonRef,
  railCollapsed,
}: DashboardHeaderProps) {
  const { user } = useAuthStore();
  // `theme` is null until mount (see useTheme): the button then renders the
  // icon for the action it performs, not for the current theme.
  const { theme, toggleTheme } = useTheme();

  return (
    <header
      className={`glass-panel fixed top-0 right-0 left-0 ${
        railCollapsed ? 'lg:left-16' : 'lg:left-64'
      } h-16 border-b z-30 flex items-center justify-between px-4`}
    >
      <div className="flex items-center gap-4">
        <DemoChip />
        <button
          type="button"
          ref={menuButtonRef}
          onClick={onMenuClick}
          className="lg:hidden p-2 rounded-md hover:bg-gray-100 dark:hover:bg-gray-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600"
          aria-label="Otvori meni"
          aria-expanded={menuOpen}
          aria-controls="dashboard-sidebar"
        >
          <Menu className="w-6 h-6 text-gray-600 dark:text-gray-300" />
        </button>

        {/* Search placeholder */}
        <div className="hidden md:block relative">
          <input
            type="search"
            placeholder="Pretraži..."
            className="w-64 pl-10 pr-4 py-2 bg-white/60 dark:bg-white/5 border border-gray-200 dark:border-gray-700 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-600 dark:focus:ring-primary-500"
            aria-label="Pretraži"
          />
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400" />
        </div>
      </div>

      <div className="flex items-center gap-3">
        {/* Theme toggle */}
        <button
          onClick={toggleTheme}
          className="p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
          aria-label={theme === 'dark' ? 'Svetli režim' : 'Tamni režim'}
        >
          {theme !== 'dark' ? (
            <Moon className="w-5 h-5 text-gray-600 dark:text-gray-300" />
          ) : (
            <Sun className="w-5 h-5 text-yellow-400" />
          )}
        </button>

        {/* Notifications placeholder */}
        <button
          className="relative p-2 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
          aria-label="Obaveštenja"
        >
          <Bell className="w-5 h-5 text-gray-600 dark:text-gray-300" />
        </button>

        {/* User menu */}
        <div className="relative">
          <button
            onClick={() => {}}
            className="flex items-center gap-2 p-1.5 rounded-lg hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
            aria-label="Korisnički meni"
          >
            <div className="icon-chip w-8 h-8 rounded-full">
              <span className="text-sm font-semibold text-on-primary">
                {user?.name?.charAt(0) || 'U'}
              </span>
            </div>
            <span className="hidden md:block text-sm font-medium text-gray-700 dark:text-gray-200">
              {user?.name || 'Korisnik'}
            </span>
          </button>
        </div>
      </div>
    </header>
  );
}
