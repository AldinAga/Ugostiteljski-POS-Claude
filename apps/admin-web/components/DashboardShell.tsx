'use client';

import { useCallback, useRef, useState } from 'react';
import DashboardSidebar from './DashboardSidebar';
import DashboardHeader from './DashboardHeader';
import BackToTop from './BackToTop';
import LicenceBanner from './licence/LicenceBanner';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useLicenceReadBlocked } from '@/hooks/useLicenceLocked';
import { useLicenceStatus } from '@/hooks/useLicenceStatus';
import { lockNotice } from '@/lib/licence';

/**
 * Owns the two sidebar states the header, the sidebar and the main padding must
 * agree on: `mobileOpen` (off-canvas drawer below lg, closed by default) and
 * `collapsed` (64px icon rail at lg+). Previously the collapsed flag lived inside
 * the sidebar, so the header offset and main padding stayed at 256px.
 */
export default function DashboardShell({ children }: { children: React.ReactNode }) {
  const readBlocked = useLicenceReadBlocked();
  const notice = lockNotice(useLicenceStatus().data);
  const pathname = usePathname();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const closeMobile = useCallback(() => setMobileOpen(false), []);
  const toggleMobile = useCallback(() => setMobileOpen((open) => !open), []);
  const toggleCollapsed = useCallback(() => setCollapsed((c) => !c), []);

  return (
    <div className="min-h-screen relative">
      <div className="mesh-bg" aria-hidden="true" />
      <DashboardSidebar
        mobileOpen={mobileOpen}
        onMobileClose={closeMobile}
        collapsed={collapsed}
        onToggleCollapsed={toggleCollapsed}
        returnFocusRef={menuButtonRef}
      />
      <div>
        <DashboardHeader
          menuOpen={mobileOpen}
          onMenuClick={toggleMobile}
          menuButtonRef={menuButtonRef}
          railCollapsed={collapsed}
        />
        <main
          tabIndex={-1}
          className={`relative z-10 ${collapsed ? 'lg:pl-16' : 'lg:pl-64'} pt-16 min-h-[calc(100vh-4rem)]`}
        >
          <LicenceBanner />
          <div className="p-6 lg:p-8 page-enter">
            {readBlocked && pathname !== '/pretplata' ? (
              <div role="alert" className="admin-card p-5">
                <h1 className="text-lg font-bold admin-heading">{notice.label}</h1>
                <p className="mt-2 text-sm text-gray-700 dark:text-gray-300">{notice.text}</p>
                <Link
                  href="/pretplata"
                  className="btn-primary mt-4 inline-flex min-h-11 items-center px-4 text-sm"
                >
                  Licenca
                </Link>
              </div>
            ) : (
              children
            )}
          </div>
        </main>
        <BackToTop />
      </div>
    </div>
  );
}
