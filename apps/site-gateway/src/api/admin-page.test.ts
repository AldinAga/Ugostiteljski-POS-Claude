import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { CLOUD_STATUS_JS, COPY_TEXT_JS, registerAdminPage } from './admin-page.js';

/**
 * The operator page's "Veza sa oblakom" card must never read as connected while the licence is
 * locked (never fake success), and must say what to do next. The decision lives in one plain
 * function, shipped to the browser as source text; the tests run that exact text.
 */
type Fact = [string, string];
interface Described {
  badge: { text: string; kind: string };
  message: { text: string; kind: string } | null;
  facts: Fact[];
  details: Fact[];
}
const describeCloudStatus = new Function(CLOUD_STATUS_JS + '; return describeCloudStatus;')() as (
  s: Record<string, unknown>
) => Described;

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const DEVICE = '3f2b6c1e-9a47-4d0e-8a55-1c2d3e4f5a6b';
const LOCATION = '8c1d2e3f-4a5b-4c6d-9e7f-0a1b2c3d4e5f';

const activated = { activated: true, state: 'VALID', reason: null, activationError: null };

function status(over: Record<string, unknown> = {}) {
  return {
    linked: true,
    source: 'admin',
    canLink: false,
    pendingRestart: false,
    deviceId: DEVICE,
    deviceName: 'Gateway kafana',
    locationName: 'Kafana Centar',
    tenantId: '85d9547b-0000-4000-8000-000000000000',
    locationId: LOCATION,
    linkedAt: '2026-10-18T10:00:00.000Z',
    cloudApiUrl: 'http://192.168.1.199:13000',
    licence: activated,
    employeeAssertionKeyConfigured: true,
    ...over,
  };
}
const NEXT_STEP = /Upravljanje lokalom.*Povezivanje restorana.*Otvori gateway/;

describe('cloud status: honest badge and one next step', () => {
  it('linked through the wizard with a valid licence: success badge, no message', () => {
    const d = describeCloudStatus(status());
    expect(d.badge).toEqual({ text: 'Povezan', kind: 'ok' });
    expect(d.message).toBeNull();
  });

  it('hand-set identity whose licence is not activated: NOT "Povezan…", and says what to do', () => {
    const d = describeCloudStatus(
      status({
        source: 'env',
        canLink: true,
        locationName: null,
        licence: { ...activated, activated: false, state: 'INVALID', activationError: null },
      })
    );
    expect(d.badge.text).toBe('Nije povezan sa restoranom');
    expect(d.badge.text).not.toMatch(/Povezan(?! sa)/);
    expect(d.badge.kind).not.toBe('ok');
    expect(d.message?.kind).toBe('err');
    expect(d.message?.text).toMatch(NEXT_STEP);
    expect(d.message?.text).toMatch(/zaključan/i);
  });

  it('an env identity with no licence yet is the same honest state', () => {
    const d = describeCloudStatus(
      status({
        source: 'env',
        canLink: true,
        licence: {
          activated: false,
          state: 'INVALID',
          reason: 'no_licence',
          activationError: null,
        },
      })
    );
    expect(d.badge.text).toBe('Nije povezan sa restoranom');
  });

  it('a link made on this page whose licence activation failed shows the reason and the next step', () => {
    const d = describeCloudStatus(
      status({
        licence: {
          activated: false,
          state: 'INVALID',
          reason: null,
          activationError: 'Kod je istekao.',
        },
      })
    );
    expect(d.badge.kind).toBe('err');
    expect(d.badge.text).not.toBe('Povezan');
    expect(d.message?.text).toContain('Kod je istekao.');
    expect(d.message?.text).toMatch(NEXT_STEP);
  });

  it('an INVALID licence is "Zaključan" with the reason', () => {
    const d = describeCloudStatus(
      status({ licence: { ...activated, state: 'INVALID', reason: 'clock_rollback' } })
    );
    expect(d.badge).toEqual({ text: 'Zaključan', kind: 'err' });
    expect(d.message?.text).toContain('clock_rollback');
    expect(d.message?.text).toMatch(/zaključan/i);
  });

  it('an EXPIRED licence is also "Zaključan", never a success badge', () => {
    const d = describeCloudStatus(status({ licence: { ...activated, state: 'EXPIRED' } }));
    expect(d.badge).toEqual({ text: 'Zaključan', kind: 'err' });
    expect(d.message?.kind).toBe('err');
  });

  it('a licence in its grace period is a warning, not success', () => {
    const d = describeCloudStatus(status({ licence: { ...activated, state: 'GRACE' } }));
    expect(d.badge.kind).toBe('warn');
    expect(d.message?.text).toMatch(/pretplat/i);
  });

  it('pending restart keeps its own honest state, whatever the licence says', () => {
    const d = describeCloudStatus(
      status({
        pendingRestart: true,
        licence: { activated: false, state: 'INVALID', reason: null, activationError: null },
      })
    );
    expect(d.badge).toEqual({ text: 'Čeka restart', kind: 'warn' });
    expect(d.message?.text).toMatch(/Pokrenite ga ponovo/);
  });

  it('a valid hand-set link stays a warning ("Povezan ručno"), not success', () => {
    const d = describeCloudStatus(status({ source: 'env', canLink: true }));
    expect(d.badge).toEqual({ text: 'Povezan ručno', kind: 'warn' });
  });

  it('a missing employee-assertion key is reported while the licence is fine, and is not a clean success', () => {
    const d = describeCloudStatus(status({ employeeAssertionKeyConfigured: false }));
    expect(d.badge.kind).toBe('warn');
    expect(d.message?.text).toMatch(/storniranje/);
    expect(d.message?.kind).toBe('err');
  });

  it('an unknown licence status is not reported as connected', () => {
    const d = describeCloudStatus(status({ licence: null }));
    expect(d.badge.kind).not.toBe('ok');
  });
});

describe('cloud status: facts', () => {
  it('shows the location NAME on the first screen and no UUID anywhere in it', () => {
    const d = describeCloudStatus(status());
    expect(d.facts).toContainEqual(['Lokacija', 'Kafana Centar']);
    expect(JSON.stringify(d.facts)).not.toMatch(UUID_RE);
  });

  it('keeps device id, location id and restaurant id under technical details', () => {
    const d = describeCloudStatus(status());
    const flat = JSON.stringify(d.details);
    expect(flat).toContain(DEVICE);
    expect(flat).toContain(LOCATION);
    expect(flat).toContain('85d9547b');
  });

  it('with no known location name there is no raw id on the first screen', () => {
    const d = describeCloudStatus(status({ locationName: null }));
    expect(JSON.stringify(d.facts)).not.toMatch(UUID_RE);
    expect(JSON.stringify(d.details)).toContain(LOCATION);
  });

  it('a gateway without a location is said to cover all locations', () => {
    const d = describeCloudStatus(status({ locationName: null, locationId: null }));
    expect(d.facts).toContainEqual(['Lokacija', 'sve lokacije']);
  });
});

describe('the served page', () => {
  async function get(path: string) {
    const app = Fastify();
    registerAdminPage(app);
    const res = await app.inject({ method: 'GET', url: path });
    await app.close();
    return res.body;
  }

  it('has a collapsed "Tehnički detalji" section for the ids', async () => {
    const html = await get('/admin');
    expect(html).toMatch(/<details[^>]*id="cloud-details"(?![^>]*\bopen\b)/);
    expect(html).toContain('Tehnički detalji');
  });

  it('keeps form errors next to the form and the lead style for the status sentence only', async () => {
    const html = await get('/admin');
    const statusAt = html.indexOf('id="cloud-msg"');
    const formAt = html.indexOf('id="cloud-form"');
    const formMsgAt = html.indexOf('id="cloud-form-msg"');
    expect(statusAt).toBeGreaterThan(-1);
    expect(formMsgAt).toBeGreaterThan(formAt); // after the form, not above the card
    expect(statusAt).toBeLessThan(formAt); // the status sentence leads
    expect(html).toMatch(/id="cloud-msg" class="msg lead"/);
    expect(html).not.toMatch(/id="cloud-form-msg" class="[^"]*lead/);

    const js = await get('/admin/app.js');
    // Validation and link failures go to the form message...
    expect(js).toMatch(/setFormMsg\('Unesite kod iz Upravljanja lokalom\.', 'err'\)/);
    expect(js).toMatch(/setFormMsg\(err\.message \|\| 'Povezivanje nije uspelo\.', 'err'\)/);
    // ...and the status message is only ever written from the status description.
    expect(js).not.toMatch(/setCloudMsg\('Unesite/);
  });

  it('serves a script that parses', async () => {
    const js = await get('/admin/app.js');
    expect(() => new Function(js)).not.toThrow();
  });

  it('ships the same status function to the browser and uses it', async () => {
    const js = await get('/admin/app.js');
    expect(js).toContain('function describeCloudStatus');
    expect(js).toContain('describeCloudStatus(s)');
    expect(js).not.toContain("fact('ID uređaja'");
  });
});

/**
 * The page copies the pairing code on plain-http LANs, where navigator.clipboard is undefined.
 * The copy logic is shipped as text like the status function, so it runs here against stubbed
 * browser globals.
 */
describe('copyText in the page script', () => {
  function build(opts: { clipboard?: unknown; secure: boolean; execResult?: boolean }) {
    const appended: any[] = [];
    const removed: any[] = [];
    const area: any = {
      style: {},
      attrs: {} as Record<string, string>,
      selected: false,
      range: null as null | [number, number],
      setAttribute(k: string, v: string) {
        this.attrs[k] = v;
      },
      focus() {},
      select() {
        this.selected = true;
      },
      setSelectionRange(a: number, b: number) {
        this.range = [a, b];
      },
    };
    const document = {
      createElement: () => area,
      body: {
        appendChild: (n: unknown) => appended.push(n),
        removeChild: (n: unknown) => removed.push(n),
      },
      activeElement: null,
      execCommand: (cmd: string) => {
        expect(cmd).toBe('copy');
        return opts.execResult ?? true;
      },
    };
    const navigator = { clipboard: opts.clipboard };
    const window = { isSecureContext: opts.secure };
    const api = new Function(
      'navigator',
      'window',
      'document',
      COPY_TEXT_JS + '; return { copyText };'
    )(navigator, window, document) as { copyText: (t: string) => Promise<boolean> };
    return { api, area, appended, removed };
  }

  it('uses the Clipboard API in a secure context', async () => {
    const writeText = async (t: string) => {
      calls.push(t);
    };
    const calls: string[] = [];
    const { api, appended } = build({ clipboard: { writeText }, secure: true });
    expect(await api.copyText('123456')).toBe(true);
    expect(calls).toEqual(['123456']);
    expect(appended).toHaveLength(0);
  });

  it('on plain http falls back to a hidden textarea, selects it fully and cleans up', async () => {
    const { api, area, appended, removed } = build({ secure: false });
    expect(await api.copyText('123456')).toBe(true);
    expect(area.value).toBe('123456');
    expect(area.selected).toBe(true);
    expect(area.range).toEqual([0, 6]);
    expect(appended).toEqual([area]);
    expect(removed).toEqual([area]);
  });

  it('falls back when the Clipboard API rejects', async () => {
    const { api, area } = build({
      clipboard: {
        writeText: async () => {
          throw new Error('denied');
        },
      },
      secure: true,
    });
    expect(await api.copyText('x')).toBe(true);
    expect(area.value).toBe('x');
  });

  it('reports failure when the fallback is refused, so the page never claims success', async () => {
    const { api, removed, area } = build({ secure: false, execResult: false });
    expect(await api.copyText('x')).toBe(false);
    expect(removed).toEqual([area]);
  });

  it('the page only says "Kod je kopiran." after a successful copy and selects the code otherwise', async () => {
    const js = await (async () => {
      const app = Fastify();
      registerAdminPage(app);
      const res = await app.inject({ method: 'GET', url: '/admin/app.js' });
      await app.close();
      return res.body;
    })();
    expect(js).not.toContain('navigator.clipboard.writeText(codeEl');
    expect(js).toMatch(/if \(await copyText\(codeEl\.textContent\)\)/);
    expect(js).toContain('selectNodeText(codeEl)');
    expect(js).toContain('Ctrl+C');
  });
});

describe('the gateway pages', () => {
  async function get(url: string) {
    const app = Fastify();
    registerAdminPage(app);
    const res = await app.inject({ method: 'GET', url });
    await app.close();
    return res;
  }

  it('the gateway pages name no administrator', async () => {
    for (const url of ['/', '/setup.js', '/admin', '/admin/app.js']) {
      const res = await get(url);
      expect(res.statusCode, url).toBe(200);
      expect(res.body, url).not.toMatch(/administrator/i);
    }
  });

  it('the diagnostic page calls its token the service token', async () => {
    const page = (await get('/admin')).body;
    const script = (await get('/admin/app.js')).body;
    expect(page).toContain('Servisni token gateway-a');
    expect(script).toContain('Unesite servisni token.');
    expect(script).toContain('Pogrešan servisni token.');
  });

  it('/ is the setup page, not a redirect to the diagnostic page', async () => {
    const res = await get('/');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('/setup.js');
  });

  it('the setup page says only what the plan lets it say', async () => {
    const script = (await get('/setup.js')).body;
    const html = (await get('/')).body;
    const all = html + script;
    expect(all).toContain('Unesite kod');
    expect(all).toContain('Povezan sa: ');
    expect(all).toContain('Odvezan');
    // The wizard's link carries the code in the fragment, which never reaches a server log.
    expect(script).toContain('#kod=');
    expect(script).toContain('/api/setup-status');
    expect(html).toMatch(/maxlength="9"/);
  });
});
