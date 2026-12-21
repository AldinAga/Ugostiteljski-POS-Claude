import { expect, type APIRequestContext, type Page, type Route } from '@playwright/test';

export const SHOTS_DIR = process.env.SHOTS_DIR ?? 'D:/ClaudeData/owner-new-screens/shots';
/** Staging serves the cloud-api behind this prefix (the bundle's extra.apiUrl); a local export uses /api/v1. */
export const API_PREFIX = process.env.E2E_API_PREFIX ?? '/api/backend';

// constants/index.ts theme.colors.background, light and dark.
const BACKGROUND = { light: 'rgb(246, 244, 239)', dark: 'rgb(11, 13, 16)' } as const;

/** Bundle text with \uXXXX escapes decoded, so Serbian literals can be searched as written. */
export async function bundleText(request: APIRequestContext): Promise<string> {
  const html = await (await request.get('/')).text();
  const src = /src="([^"]+\.js)"/.exec(html)?.[1];
  if (!src) throw new Error('no script in index.html');
  const js = await (await request.get(src)).text();
  return js.replace(/\\u([0-9a-fA-F]{4})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
}

/** Bundle edits applied while serving the JS; every one must hit or the run fails loudly. */
function bundlePatches(): Array<[string, string]> {
  const patches: Array<[string, string]> = [];
  // Flag is off on staging; this flips it in the served copy only, never on the server.
  if (process.env.E2E_FORCE_COGS === '1') {
    patches.push(["f=void 0,c='featureCogsMargin'", "f='true',c='featureCogsMargin'"]);
  }
  // Mutation proof: E2E_MUTATE="old=>new" (e.g. "t.margin??'Nepoznato'=>t.margin??'0,00 RSD'").
  if (process.env.E2E_MUTATE) {
    const [from, to] = process.env.E2E_MUTATE.split('=>');
    patches.push([from, to]);
  }
  return patches;
}

export type ApiHandler = (path: string, url: URL) => { status: number; body: unknown } | undefined;

export async function openApp(
  page: Page,
  scheme: 'light' | 'dark',
  handler: ApiHandler
): Promise<string[]> {
  const calls: string[] = [];
  await page.emulateMedia({ colorScheme: scheme });
  await page.addInitScript(() => {
    // Synthetic session, never a real credential.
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

  const patches = bundlePatches();
  if (patches.length > 0) {
    await page.route('**/_expo/static/js/web/*.js', async (route: Route) => {
      const res = await route.fetch();
      let body = await res.text();
      for (const [from, to] of patches) {
        if (!body.includes(from)) throw new Error(`bundle patch did not match: ${from}`);
        body = body.split(from).join(to);
      }
      await route.fulfill({ response: res, body });
    });
  }

  await page.route(`**${API_PREFIX}/**`, (route: Route) => {
    const url = new URL(route.request().url());
    const path = url.pathname.slice(API_PREFIX.length);
    calls.push(`${path}?${url.searchParams.toString()}`);
    const hit = handler(path, url) ?? { status: 404, body: { message: 'not modelled' } };
    return route.fulfill({
      status: hit.status,
      contentType: 'application/json',
      body: JSON.stringify(hit.body),
    });
  });
  return calls;
}

/** The rendered page background must be the theme asked for, or a "dark" test is checking light. */
export async function expectTheme(page: Page, scheme: 'light' | 'dark') {
  const bg = await page.evaluate(() => {
    for (
      let el = document.elementFromPoint(4, 400) as HTMLElement | null;
      el;
      el = el.parentElement
    ) {
      const c = getComputedStyle(el).backgroundColor;
      if (c !== 'rgba(0, 0, 0, 0)' && c !== 'transparent') return c;
    }
    return 'none';
  });
  expect(bg).toBe(BACKGROUND[scheme]);
}

/** Text elements below WCAG AA (4.5:1, 3:1 large) on their nearest opaque background. */
export async function lowContrast(page: Page) {
  return page.evaluate(() => {
    const parse = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
    const lum = ([r, g, b]: number[]) => {
      const f = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
    };
    const bad: string[] = [];
    for (const el of Array.from(document.querySelectorAll<HTMLElement>('body *'))) {
      const own = Array.from(el.childNodes).some(
        (n) => n.nodeType === 3 && (n.textContent ?? '').trim()
      );
      if (!own || !el.getClientRects().length) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
      const fg = parse(cs.color);
      let bg = [255, 255, 255];
      for (let n: HTMLElement | null = el; n; n = n.parentElement) {
        const b = parse(getComputedStyle(n).backgroundColor);
        if (b.length >= 3 && (b[3] ?? 1) >= 0.99) {
          bg = b;
          break;
        }
      }
      const [l1, l2] = [lum(fg), lum(bg)];
      const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
      const px = parseFloat(cs.fontSize);
      const large = px >= 24 || (px >= 18.66 && Number(cs.fontWeight) >= 700);
      if (ratio < (large ? 3 : 4.5)) {
        bad.push(`${(el.textContent ?? '').trim().slice(0, 40)} ${ratio.toFixed(2)}`);
      }
    }
    return bad;
  });
}

/** Minimal /owner/dashboard so Home renders. Nonzero on purpose: the stacked Home stays mounted and a hidden "0,00 RSD" would break the unknown-is-not-zero check. */
export const DASHBOARD = {
  stats: {
    totalRevenue: 5000,
    ordersToday: 10,
    activeTables: { active: 3, total: 8 },
    averageRating: 4.5,
    revenueChange: '0',
    ordersChange: '0',
    ratingChange: '0',
  },
  restaurants: [],
  recentActivity: [],
  byLocation: [],
};
