'use client';

import { useEffect, useRef, type RefObject } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  Armchair,
  BarChart3,
  Boxes,
  ChevronLeft,
  ChevronRight,
  GitCompareArrows,
  KeyRound,
  LayoutDashboard,
  LogOut,
  Package,
  PlugZap,
  Scale,
  Settings,
  ShoppingCart,
  Store,
  UtensilsCrossed,
  X,
  BookOpen,
  CreditCard,
  Users,
  Warehouse,
  type LucideIcon,
} from 'lucide-react';
import { useAuthStore } from '@/stores/auth-store';
import { PERMISSIONS, hasAnyPermission } from '@/lib/permissions';
import { useTenant } from '@/hooks';

/**
 * Every item lists the real key(s) the server enforces on its page's primary
 * read. Since the fail-closed round every cloud-api route names a permission,
 * so only the dashboard (whose widgets gate themselves) is ungated;
 * DashboardSidebar.nav.test.ts pins that.
 *
 * Hrefs are the actual App Router paths: `(dashboard)` is a route *group*, so
 * it contributes no URL segment — these pages live at `/`, `/locations`, … not
 * under a `/dashboard` prefix.
 */
export interface NavItem {
  name: string;
  href: string;
  icon: LucideIcon;
  anyOf?: readonly string[];
}

// Every inventory/procurement page opens with GET /inventory/* reads, which need
// inventory.stock.read (cloud-api migration 0032); their write buttons gate on
// the finer keys inside each page.
const STOCK = PERMISSIONS.INVENTORY_STOCK_READ;

export const navigation: readonly NavItem[] = [
  { name: 'Nadzorna ploča', href: '/', icon: LayoutDashboard },
  { name: 'Lokacije', href: '/locations', icon: Store, anyOf: [PERMISSIONS.VENUE_VIEW] },
  // Vidljivo samo uz owner.dashboard.view — sam ekran dodatno prikazuje
  // prazno stanje "Samo jedna lokacija" kad tenant ima manje od dvije, jer
  // broj lokacija dolazi iz podataka (server-side), a ovaj filter je samo
  // po permisiji.
  {
    name: 'Poređenje lokacija',
    href: '/locations/compare',
    icon: GitCompareArrows,
    anyOf: [PERMISSIONS.OWNER_DASHBOARD_VIEW],
  },
  // Gateway <-> cloud pairing mints a code with POST /devices/pairing-codes,
  // which is settings.manage.
  {
    name: 'Povezivanje restorana',
    href: '/locations/connect',
    icon: PlugZap,
    anyOf: [PERMISSIONS.SETTINGS_MANAGE],
  },
  { name: 'Katalog', href: '/catalog', icon: BookOpen, anyOf: [PERMISSIONS.CATALOG_VIEW] },
  { name: 'Artikli', href: '/items', icon: Package, anyOf: [STOCK] },
  { name: 'Jedinice mere', href: '/units-of-measure', icon: Scale, anyOf: [STOCK] },
  { name: 'Lager', href: '/inventory', icon: Warehouse, anyOf: [STOCK] },
  { name: 'Magacin', href: '/magacin', icon: Boxes, anyOf: [STOCK] },
  { name: 'Raspored stolova', href: '/tables', icon: Armchair, anyOf: [PERMISSIONS.VENUE_VIEW] },
  { name: 'Nabava', href: '/procurement', icon: ShoppingCart, anyOf: [STOCK] },
  { name: 'Zaposleni', href: '/staff', icon: Users, anyOf: [PERMISSIONS.TENANCY_USERS_MANAGE] },
  {
    name: 'Izveštaji',
    href: '/reports',
    icon: BarChart3,
    anyOf: [PERMISSIONS.ANALYTICS_REPORTS_VIEW],
  },
  {
    name: 'Postavke',
    href: '/settings',
    icon: Settings,
    anyOf: [PERMISSIONS.SETTINGS_MANAGE, PERMISSIONS.TENANCY_MODULES_MANAGE],
  },
  // /mcp-keys is owner only server-side and carries tenancy.roles.manage; the client has no role name.
  {
    name: 'MCP ključevi',
    href: '/mcp-kljucevi',
    icon: KeyRound,
    anyOf: [PERMISSIONS.TENANCY_ROLES_MANAGE],
  },
  {
    name: 'Licenca',
    href: '/pretplata',
    icon: CreditCard,
    anyOf: [PERMISSIONS.TENANCY_MODULES_MANAGE],
  },
];

/** Pure, testable nav filter: an item survives only if the caller holds one of its keys. */
export function visibleNavigation(
  permissions: readonly string[] | null | undefined,
  items: readonly NavItem[] = navigation
): NavItem[] {
  return items.filter((item) => hasAnyPermission(permissions, item.anyOf ?? []));
}

/**
 * The one nav item to highlight: the longest href the path falls under, so
 * `/locations/connect` marks "Povezivanje restorana" and not also "Lokacije".
 */
export function activeHref(pathname: string, items: readonly NavItem[]): string | undefined {
  let best: string | undefined;
  for (const { href } of items) {
    const matches =
      href === '/' ? pathname === '/' : pathname === href || pathname.startsWith(href + '/');
    if (matches && (!best || href.length > best.length)) best = href;
  }
  return best;
}

export interface DashboardSidebarProps {
  /** Below lg the sidebar is an off-canvas drawer; this is its open state. */
  mobileOpen: boolean;
  onMobileClose: () => void;
  /** At lg+ the sidebar collapses to a 64px icon rail. */
  collapsed: boolean;
  onToggleCollapsed: () => void;
  /** Focus goes back here when the drawer closes (the hamburger in the header). */
  returnFocusRef?: RefObject<HTMLElement | null>;
}

export default function DashboardSidebar({
  mobileOpen,
  onMobileClose,
  collapsed,
  onToggleCollapsed,
  returnFocusRef,
}: DashboardSidebarProps) {
  const pathname = usePathname();
  const { user, logout } = useAuthStore();
  const items = visibleNavigation(user?.permissions);
  const tenantId = user?.tenantId ?? '';
  const tenantQuery = useTenant(tenantId, { enabled: Boolean(tenantId) });
  const logoUrl = tenantQuery.data?.branding?.logoUrl as string | undefined;
  const closeRef = useRef<HTMLButtonElement>(null);
  const asideRef = useRef<HTMLElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  // Labels hide only in the desktop rail; the mobile drawer is always full width.
  const railHide = collapsed ? 'lg:hidden' : '';

  // Drawer behaviour: Escape closes, Tab stays inside, the page behind is inert,
  // body does not scroll behind it, focus moves in on open and back to the
  // hamburger on close. Crossing to lg closes it so the scroll lock cannot leak.
  useEffect(() => {
    if (!mobileOpen) return;
    const returnTo = returnFocusRef?.current;
    const aside = asideRef.current;
    const shell = aside?.parentElement;
    const mq =
      typeof window.matchMedia === 'function' ? window.matchMedia('(min-width: 1024px)') : null;
    if (mq?.matches) {
      onMobileClose();
      return;
    }
    // The drawer is still `visibility: hidden` in the frame it opens (its visibility transition
    // starts at 0%), and a hidden element refuses focus, so wait one frame.
    const focusFrame = requestAnimationFrame(() => closeRef.current?.focus());

    // Everything in the shell except the drawer and its backdrop is unreachable.
    // `inert` is the real mechanism; aria-hidden is the screen-reader fallback
    // for browsers without it, and the Tab handler below is the keyboard one.
    const behind = [...Array.from(shell?.children ?? []), document.getElementById('global-footer')]
      .filter((el): el is Element => el !== null && el !== aside && el !== backdropRef.current)
      .map((el) => ({
        el,
        inert: el.getAttribute('inert'),
        hidden: el.getAttribute('aria-hidden'),
      }));
    behind.forEach(({ el }) => {
      el.setAttribute('inert', '');
      el.setAttribute('aria-hidden', 'true');
    });

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') return onMobileClose();
      if (e.key !== 'Tab' || !aside) return;
      // Skip the controls Tailwind hides at this width (e.g. the desktop collapse toggle).
      const focusable = Array.from(
        aside.querySelectorAll<HTMLElement>('a[href], button:not([disabled])')
      ).filter((el) => {
        const style = getComputedStyle(el);
        return el.tabIndex >= 0 && style.display !== 'none' && style.visibility === 'visible';
      });
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (!aside.contains(active)) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    let crossedToDesktop = false;
    const onBreakpoint = (e: MediaQueryListEvent) => {
      if (!e.matches) return;
      crossedToDesktop = true;
      onMobileClose();
    };
    mq?.addEventListener('change', onBreakpoint);

    return () => {
      cancelAnimationFrame(focusFrame);
      document.removeEventListener('keydown', onKey);
      mq?.removeEventListener('change', onBreakpoint);
      document.body.style.overflow = prevOverflow;
      behind.forEach(({ el, inert, hidden }) => {
        if (inert === null) el.removeAttribute('inert');
        else el.setAttribute('inert', inert);
        if (hidden === null) el.removeAttribute('aria-hidden');
        else el.setAttribute('aria-hidden', hidden);
      });
      const focusTarget = crossedToDesktop ? shell?.querySelector('main') : returnTo;
      focusTarget?.focus({ preventScroll: true });
    };
  }, [mobileOpen, onMobileClose, returnFocusRef]);

  // Navigating (also back/forward) always closes the drawer.
  useEffect(() => {
    onMobileClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname]);

  return (
    <>
      {mobileOpen && (
        <div
          ref={backdropRef}
          data-testid="sidebar-backdrop"
          className="fixed inset-0 z-[45] bg-black/50 lg:hidden"
          aria-hidden="true"
          onClick={onMobileClose}
        />
      )}
      <aside
        ref={asideRef}
        id="dashboard-sidebar"
        role={mobileOpen ? 'dialog' : undefined}
        aria-modal={mobileOpen || undefined}
        aria-label="Glavni meni"
        className={`glass-panel fixed left-0 top-0 h-full w-64 border-r z-50 lg:z-40 transition-[transform,visibility,width] duration-200 motion-reduce:transition-none ${
          collapsed ? 'lg:w-16' : ''
        } ${mobileOpen ? 'translate-x-0' : '-translate-x-full max-lg:invisible'} lg:translate-x-0`}
      >
        <div className="flex flex-col h-full">
          {/* Brand */}
          <div className="flex items-center justify-between h-16 px-4 border-b border-gray-200 dark:border-gray-700">
            <Link
              href="/"
              onClick={onMobileClose}
              className={`flex min-w-0 items-center gap-2.5 ${railHide}`}
            >
              {logoUrl ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={logoUrl}
                  alt="Logo restorana"
                  className="h-9 w-9 flex-shrink-0 rounded-lg object-cover shadow"
                />
              ) : (
                <span className="icon-chip h-9 w-9">
                  <UtensilsCrossed className="h-5 w-5" strokeWidth={2.25} />
                </span>
              )}
              {/* 15px: at 18px the name needed 167px of the 149px left beside the logo and the toggle. */}
              <span
                className="truncate font-bold text-[15px] admin-heading"
                title="Upravljanje lokalom"
              >
                Upravljanje lokalom
              </span>
            </Link>
            <button
              type="button"
              ref={closeRef}
              onClick={onMobileClose}
              className="lg:hidden shrink-0 p-1.5 rounded-md hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
              aria-label="Zatvori meni"
            >
              <X className="w-5 h-5 text-gray-600 dark:text-gray-300" />
            </button>
            <button
              type="button"
              onClick={onToggleCollapsed}
              className="hidden lg:block shrink-0 p-1.5 rounded-md hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors"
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
              {items.map((item) => {
                const isActive = activeHref(pathname, items) === item.href;
                const Icon = item.icon;
                return (
                  <li key={item.name}>
                    <Link
                      href={item.href}
                      className={`flex items-center gap-3 px-3 py-2.5 rounded-lg transition-colors ${
                        isActive
                          ? 'bg-primary-50 font-semibold text-primary-700 shadow-[inset_3px_0_0_0_#f5a524] dark:bg-primary-500/15 dark:text-primary-400'
                          : 'text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800'
                      }`}
                      aria-current={isActive ? 'page' : undefined}
                      aria-label={collapsed ? item.name : undefined}
                      onClick={onMobileClose}
                    >
                      <Icon className="w-[18px] h-[18px] flex-shrink-0" strokeWidth={2} />
                      <span className={`font-medium text-sm ${railHide}`}>{item.name}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </nav>

          {/* User section */}
          <div className="p-4 border-t border-gray-200 dark:border-gray-700">
            {user && (
              <div className={`mb-4 ${railHide}`}>
                <p className="font-medium text-gray-900 dark:text-white truncate">{user.name}</p>
                <p className="text-xs text-gray-500 dark:text-gray-400 truncate">{user.email}</p>
              </div>
            )}
            <button
              type="button"
              onClick={() => void logout()}
              aria-label="Odjava"
              className={`flex items-center gap-2 w-full px-3 py-2 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-lg transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-600 dark:focus-visible:ring-primary-500 ${
                collapsed ? 'lg:justify-center' : ''
              }`}
            >
              <LogOut className="w-[18px] h-[18px] flex-shrink-0" strokeWidth={2} />
              <span className={`text-sm ${railHide}`}>Odjava</span>
            </button>
          </div>
        </div>
      </aside>
    </>
  );
}
