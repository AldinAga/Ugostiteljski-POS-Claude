'use client';

import { useCallback, useRef, useState } from 'react';
import DashboardSidebar from './DashboardSidebar';
import DashboardHeader from './DashboardHeader';
import BackToTop from './BackToTop';
import LicenceBanner from './licence/LicenceBanner';

/**
 * Owns the two sidebar states the header, the sidebar and the main padding must
 * agree on: `mobileOpen` (off-canvas drawer below lg, closed by default) and
 * `collapsed` (64px icon rail at lg+). Previously the collapsed flag lived inside
 * the sidebar, so the header offset and main padding stayed at 256px.
 */
export default function DashboardShell({ children }: { children: React.ReactNode }) {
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
          <div className="p-6 lg:p-8 page-enter">{children}</div>
        </main>
        <BackToTop />
      </div>
    </div>
  );
}
