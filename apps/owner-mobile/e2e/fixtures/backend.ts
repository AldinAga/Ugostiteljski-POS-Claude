/**
 * Network-level stand-in for cloud-api, for the owner-mobile browser tests.
 *
 * The browser runs the real Expo web bundle and the real `apiClient` (axios); only the HTTP
 * answers for /api/v1/* are produced here. No real account is used: the session is a synthetic
 * token pair written to localStorage before the app boots (AuthContext restores it from there).
 *
 * Failures are per location, because the "all locations" report asks the daily endpoint once per
 * location and must tolerate some of them failing:
 *   403      the owner may not read that site (ModuleGuard/permission answer)
 *   500      server error
 *   network  the request never reaches a server (axios ERR_NETWORK, no response)
 */
import { test as base, expect, type Page, type Route } from '@playwright/test';

export type Failure = '403' | '500' | 'network';

export interface DayRow {
  businessDate: string;
  orderCount: number;
  grossRevenueMinor: number;
  taxMinor: number;
  discountMinor: number;
  tipMinor: number;
}

export const LOCATIONS = [
  { id: 'loc-centar', name: 'Centar' },
  { id: 'loc-novi-beograd', name: 'Novi Beograd' },
  { id: 'loc-zemun', name: 'Zemun' },
] as const;

/** Local calendar day, same rule as the app's toBusinessDate(). */
export function businessDate(daysAgo: number): string {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function day(daysAgo: number, orderCount: number, grossRevenueMinor: number): DayRow {
  return {
    businessDate: businessDate(daysAgo),
    orderCount,
    grossRevenueMinor,
    taxMinor: 0,
    discountMinor: 0,
    tipMinor: 0,
  };
}

const HOME_ONLY = ['/owner/dashboard', '/owner/live', '/analytics/sales/by-item'];

export class Backend {
  /** "METHOD /path?locationId" of every request answered, in order. */
  readonly calls: string[] = [];
  /** Requests nobody modelled; the specs assert this stays empty. */
  readonly unhandled: string[] = [];
  readonly series = new Map<string, DayRow[]>();
  readonly failures = new Map<string, Failure>();
  /** Fails every request (locations list included), like a phone with no signal. */
  down = false;

  /** Per-location daily rows requested so far, to prove the screen really asked every site. */
  dailyRequestsFor(locationId: string) {
    return this.calls.filter((c) => c === `GET /analytics/sales/daily ${locationId}`);
  }

  async handle(route: Route) {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname.replace(/^\/api\/v1/, '');
    const locationId = url.searchParams.get('locationId') ?? '';
    const json = (status: number, data: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(data) });

    if (this.down) return route.abort('failed');

    if (path === '/locations') {
      this.calls.push('GET /locations');
      return json(200, LOCATIONS);
    }

    if (path === '/analytics/sales/daily') {
      this.calls.push(`GET ${path} ${locationId}`);
      const failure = this.failures.get(locationId);
      if (failure === 'network') return route.abort('failed');
      if (failure === '403') return json(403, { message: 'Forbidden' });
      if (failure === '500') return json(500, { message: 'Internal server error' });
      return json(200, {
        locationId,
        from: url.searchParams.get('from'),
        to: url.searchParams.get('to'),
        rows: this.series.get(locationId) ?? [],
      });
    }

    // The Home tab (the app opens on it) loads its own widgets; they are not under test, so they
    // answer 404 and the Home screen shows its own error state, which these specs never look at.
    if (HOME_ONLY.includes(path)) return json(404, { message: 'not modelled: Home tab' });

    this.unhandled.push(`${req.method()} ${path}`);
    return json(404, { message: `E2E backend does not model ${req.method()} ${path}` });
  }
}

async function signIn(page: Page) {
  await page.addInitScript(() => {
    // Synthetic session, never a real credential: the app only reads these two keys on boot.
    localStorage.setItem(
      'pos.auth_tokens',
      JSON.stringify({ accessToken: 'e2e-token', expiresAt: 4102444800000 })
    );
    localStorage.setItem(
      'pos.user_data',
      JSON.stringify({
        id: 'user-e2e',
        email: 'owner@e2e.test',
        firstName: 'Test',
        lastName: 'Vlasnik',
        tenantId: 'tenant-e2e',
        role: 'owner',
        restaurants: [],
      })
    );
  });
}

export const test = base.extend<{ backend: Backend }>({
  backend: async ({ page }, use) => {
    const backend = new Backend();
    await signIn(page);
    await page.route('**/api/v1/**', (route) => backend.handle(route));
    await use(backend);
  },
});

export { expect };
