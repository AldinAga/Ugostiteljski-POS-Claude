import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { CLOUD_STATUS_JS, registerAdminPage } from './admin-page.js';
import { GIVE_UP_TEXT, SETUP_HELPERS_JS } from './setup-page.js';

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

  it('a wrong device clock says so in Serbian with a fix, and does not claim the connection is down', () => {
    const d = describeCloudStatus(
      status({ licence: { ...activated, clockWrong: true, clockSkewSeconds: 600 } })
    );
    expect(d.badge).toEqual({ text: 'Sat uređaja nije tačan', kind: 'warn' });
    expect(d.message?.text).toMatch(/Podesite tačno vreme na uređaju/);
    expect(d.message?.text).not.toMatch(/nije dostupan|nema veze/i);
    expect(d.details).toContainEqual(['Odstupanje sata (uređaj minus Centralni admin)', '10 min']);
  });

  it('clock_rollback with a wrong clock: the clock IS the reason, so the clock message leads', () => {
    const d = describeCloudStatus(
      status({
        licence: {
          ...activated,
          state: 'INVALID',
          reason: 'clock_rollback',
          clockWrong: true,
          clockSkewSeconds: -1800,
        },
      })
    );
    expect(d.badge).toEqual({ text: 'Sat uređaja nije tačan', kind: 'err' });
    expect(d.message?.text).toMatch(/Podesite tačno vreme na uređaju/);
  });

  // The lock reason must not be hidden behind the clock: an expired or revoked licence stays
  // "Zaključan" with its reason, and the clock is added as a second sentence.
  it.each([
    ['expired', { state: 'EXPIRED' }, /Licenca je istekla/],
    [
      'suspended (the card sees it as expired)',
      { state: 'EXPIRED', reason: null },
      /Licenca je istekla/,
    ],
    [
      'revoked',
      { state: 'INVALID', reason: 'installation_revoked' },
      /Licenca nije važeća \(installation_revoked\)/,
    ],
    ['invalid for another reason', { state: 'INVALID', reason: 'bad_signature' }, /bad_signature/],
  ])(
    '%s licence + wrong clock: still "Zaključan" with the reason, plus the clock sentence',
    (_n, lic, reasonText) => {
      const d = describeCloudStatus(
        status({ licence: { ...activated, ...lic, clockWrong: true, clockSkewSeconds: 600 } })
      );
      expect(d.badge).toEqual({ text: 'Zaključan', kind: 'err' });
      expect(d.message?.text).toMatch(reasonText);
      expect(d.message?.text).toMatch(/sat uređaja nije tačan/i);
      expect(d.message?.text).toMatch(/Podesite tačno vreme na uređaju/);
    }
  );

  it('a licence in grace + wrong clock keeps its grace warning and adds the clock sentence', () => {
    const d = describeCloudStatus(
      status({ licence: { ...activated, state: 'GRACE', clockWrong: true, clockSkewSeconds: 600 } })
    );
    expect(d.badge).toEqual({ text: 'Licenca ističe', kind: 'warn' });
    expect(d.message?.text).toMatch(/prelaznom periodu/);
    expect(d.message?.text).toMatch(/Podesite tačno vreme na uređaju/);
  });

  it('without the clock flag the lock messages carry no clock sentence', () => {
    const d = describeCloudStatus(status({ licence: { ...activated, state: 'EXPIRED' } }));
    expect(d.message?.text).not.toMatch(/sat uređaja/i);
  });
  it('without the clock flag the card is unchanged', () => {
    const d = describeCloudStatus(status({ licence: { ...activated, clockWrong: false } }));
    expect(d.badge).toEqual({ text: 'Povezan', kind: 'ok' });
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

  it('shows the allow-list warning only when the status carries one', async () => {
    const html = await get('/admin');
    expect(html).toMatch(/id="cloud-lock-warning"[^>]*\shidden/);
    const js = await get('/admin/app.js');
    expect(js).toContain('s.hardLockAllowlistWarning');
    expect(js).toMatch(/lockWarn\.hidden = !s\.hardLockAllowlistWarning/);
  });

  it('the held list says that a held payment keeps later rows of the same order waiting (#369)', async () => {
    const html = await get('/admin');
    expect(html).toContain(
      'Zadržana uplata (ili porudžbina) zadržava i kasnije događaje iste porudžbine'
    );
    expect(html).toContain('druge porudžbine nisu zaustavljene');
    // The pre-#369 sentence claimed payments of the same order were not stopped.
    expect(html).not.toContain('Uplate iste porudžbine nisu zaustavljene');
  });

  it('serves a script that parses', async () => {
    const js = await get('/admin/app.js');
    expect(() => new Function(js)).not.toThrow();
  });

  it('shows unfinished snapshot requests next to the held list, and the script reads them from /api/outbox/failed', async () => {
    const html = await get('/admin');
    expect(html).toContain('id="snapshot-wrap"');
    expect(html).toContain('id="snapshot-list"');
    expect(html.indexOf('id="held-wrap"')).toBeLessThan(html.indexOf('id="snapshot-wrap"'));
    expect(html).toContain('ovaj gateway se ne može povezati sa drugim restoranom');

    const js = await get('/admin/app.js');
    expect(js).toContain('data.snapshotRequests');
    expect(js).toContain("$('snapshot-wrap').hidden = !(snapshots.count > 0)");
    expect(() => new Function(js)).not.toThrow();
  });

  it('ships the same status function to the browser and uses it', async () => {
    const js = await get('/admin/app.js');
    expect(js).toContain('function describeCloudStatus');
    expect(js).toContain('describeCloudStatus(s)');
    expect(js).not.toContain("fact('ID uređaja'");
  });
});

// Tills and kitchen screens ask to be approved; the operator page no longer makes codes for them,
// and it must not call the retired route or show a code card.
describe('the operator page and device codes', () => {
  async function fetchPage(url: string) {
    const app = Fastify();
    registerAdminPage(app);
    const res = await app.inject({ method: 'GET', url });
    await app.close();
    return res.body;
  }

  it('the script never calls the retired code route and the page has no code card', async () => {
    const js = await fetchPage('/admin/app.js');
    const html = await fetchPage('/admin');
    // The retired code-mint route (spelled in parts so a repo grep for it finds only history).
    expect(js).not.toContain('/api/pairing/' + 'generate');
    expect(html).not.toContain('Generiši kod');
    expect(html).not.toContain('id="result"');
  });

  it('says in plain words how a till or kitchen screen is added now', async () => {
    const html = await fetchPage('/admin');
    expect(html).toContain('Dodavanje kase ili kuhinjskog ekrana');
    expect(html).toContain('zatraži odobrenje');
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

  // What a user can read: text nodes and the few attributes that show text, not the URLs, ids
  // and header names the markup and scripts need.
  function visibleText(html: string): string {
    const attrs = [...html.matchAll(/(?:placeholder|title|aria-label|alt)="([^"]*)"/g)].map(
      (m) => m[1]
    );
    const text = html
      .replace(/<script[\s\S]*?<\/script>/g, ' ')
      .replace(/<style[\s\S]*?<\/style>/g, ' ')
      .replace(/<[^>]*>/g, ' ');
    return [text, ...attrs].join(' ');
  }
  function messagesIn(js: string): string[] {
    return [
      ...js.matchAll(/(?:setMsg|setFormMsg|setSyncMsg|Error|textContent = )\(?\s*'([^']*)'/g),
    ].map((m) => m[1]);
  }

  it('no text a user can read on either page contains "admin"', async () => {
    for (const url of ['/', '/admin']) {
      expect(visibleText((await get(url)).body), url).not.toMatch(/admin/i);
    }
    for (const url of ['/setup.js', '/admin/app.js']) {
      const messages = messagesIn((await get(url)).body);
      expect(messages.length, url).toBeGreaterThan(0);
      for (const m of messages) expect(m, url).not.toMatch(/admin/i);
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

interface SubmitAnswer {
  status: number;
  body: unknown;
  gaveUp?: boolean;
}

const waitHelpers = new Function(
  SETUP_HELPERS_JS +
    '; return { submitUntilPicked, NOT_PICKED_WAIT_TEXT, NOT_PICKED_GIVE_UP_TEXT, NOT_PICKED_DELAY_MS, NOT_PICKED_MAX_TRIES };'
)() as {
  submitUntilPicked: (
    send: () => Promise<SubmitAnswer>,
    delay: () => Promise<void>,
    maxTries: number,
    onWaiting: () => void
  ) => Promise<SubmitAnswer>;
  NOT_PICKED_WAIT_TEXT: string;
  NOT_PICKED_GIVE_UP_TEXT: string;
  NOT_PICKED_DELAY_MS: number;
  NOT_PICKED_MAX_TRIES: number;
};

describe('setup page decisions', () => {
  const helpers = new Function(
    SETUP_HELPERS_JS + '; return { describeLinkFailure, pollUntilLinked };'
  )() as {
    describeLinkFailure: (status: number, body: unknown) => string;
    pollUntilLinked: (
      load: () => Promise<{ state: string } | null>,
      delay: () => Promise<void>,
      max: number
    ) => Promise<{ state: string } | null>;
  };

  it("never relays the auth hook's English 401 text", () => {
    const hook = {
      error: {
        code: 'DEVICE_UNAUTHORIZED',
        message: 'Valid X-Device-ID and X-Device-Credential headers are required',
      },
    };
    const text = helpers.describeLinkFailure(401, hook);
    expect(text).toBe('Gateway je već povezan sa oblakom.');
    expect(text).not.toMatch(/X-Device|Valid|headers/);
    expect(helpers.describeLinkFailure(409, { message: 'Conflict' })).toBe(
      'Gateway je već povezan sa oblakom.'
    );
    expect(helpers.describeLinkFailure(500, 'Internal Server Error')).toBe(
      'Povezivanje nije uspelo.'
    );
    expect(helpers.describeLinkFailure(502, null)).toBe('Povezivanje nije uspelo.');
  });

  it("shows the gateway's own Serbian answers as they are", () => {
    const own = (code: string, message: string) => ({ error: { code, message } });
    expect(
      helpers.describeLinkFailure(
        400,
        own('GATEWAY_MISMATCH', 'Ovaj kod je izabran za drugi gateway.')
      )
    ).toBe('Ovaj kod je izabran za drugi gateway.');
    expect(
      helpers.describeLinkFailure(409, own('LINK_IN_PROGRESS', 'Povezivanje je već u toku.'))
    ).toBe('Povezivanje je već u toku.');
    // An English message under a code that is not one of the gateway's own is not trusted.
    expect(helpers.describeLinkFailure(400, own('SOMETHING', 'Bad Request'))).toBe(
      'Povezivanje nije uspelo.'
    );
  });

  it('gives up after the last try instead of waiting for ever, and says why on the page', async () => {
    let calls = 0;
    const result = await helpers.pollUntilLinked(
      async () => {
        calls++;
        return { state: 'unlinked' };
      },
      async () => {},
      5
    );
    expect(result).toBeNull();
    expect(calls).toBe(5);
    expect(GIVE_UP_TEXT).toBe(
      'Gateway se nije vratio posle povezivanja. Osvežite stranicu ili proverite servis.'
    );
    const app = Fastify();
    registerAdminPage(app);
    const js = (await app.inject({ method: 'GET', url: '/setup.js' })).body;
    await app.close();
    expect(js).toContain(GIVE_UP_TEXT);
    expect(js).toMatch(/if \(linked\) \{ setMsg\('', ''\); return; \}/);
  });

  it('a code sent before the wizard picked this gateway is retried until it is accepted', async () => {
    // The route's answer, as cloud-link-routes.ts sends a CloudLinkError with a kind.
    const notPicked = {
      status: 400,
      body: {
        error: { code: 'GATEWAY_MISMATCH', kind: 'NOT_PICKED', message: 'Gateway nije izabran.' },
      },
    };
    const answers = [notPicked, notPicked, { status: 201, body: { linked: true } }];
    let waited = 0;
    let i = 0;
    const result = await waitHelpers.submitUntilPicked(
      async () => answers[i++]!,
      async () => {},
      waitHelpers.NOT_PICKED_MAX_TRIES,
      () => waited++
    );
    expect(result).toEqual({ status: 201, body: { linked: true } });
    expect(i).toBe(3);
    expect(waited).toBe(2);
    expect(waitHelpers.NOT_PICKED_WAIT_TEXT).toBe('Čeka se potvrda u Upravljanju lokalom…');
  });

  it('waits at most a minute (every 3 s) and then gives up honestly', async () => {
    expect(waitHelpers.NOT_PICKED_DELAY_MS).toBe(3000);
    expect(waitHelpers.NOT_PICKED_MAX_TRIES).toBe(21);
    const notPicked = {
      status: 400,
      body: { error: { code: 'GATEWAY_MISMATCH', kind: 'NOT_PICKED', message: 'x' } },
    };
    let calls = 0;
    const result = await waitHelpers.submitUntilPicked(
      async () => {
        calls++;
        return notPicked;
      },
      async () => {},
      waitHelpers.NOT_PICKED_MAX_TRIES,
      () => {}
    );
    expect(calls).toBe(21);
    expect(result.gaveUp).toBe(true);
    expect(waitHelpers.NOT_PICKED_GIVE_UP_TEXT).toBe(
      'Gateway još nije izabran u Upravljanju lokalom. Izaberite ovaj gateway u čarobnjaku, pa pošaljite kod ponovo.'
    );
  });

  it('a verdict is not retried: another gateway, or any other refusal, is answered at once', async () => {
    for (const answer of [
      {
        status: 400,
        body: { error: { code: 'GATEWAY_MISMATCH', kind: 'OTHER_GATEWAY', message: 'x' } },
      },
      { status: 400, body: { error: { code: 'CLOUD_LINK_FAILED', message: 'x' } } },
      { status: 400, body: { error: { code: 'GATEWAY_MISMATCH', message: 'x' } } },
    ]) {
      let calls = 0;
      const result = await waitHelpers.submitUntilPicked(
        async () => {
          calls++;
          return answer;
        },
        async () => {},
        21,
        () => {}
      );
      expect(calls).toBe(1);
      expect(result).toEqual(answer);
    }
  });

  it('keeps asking through a gateway that is restarting, and stops when it is linked', async () => {
    const answers: Array<'down' | 'unlinked' | 'linked'> = ['down', 'down', 'unlinked', 'linked'];
    let i = 0;
    const result = await helpers.pollUntilLinked(
      async () => {
        const a = answers[i++];
        if (a === 'down') throw new Error('ECONNREFUSED');
        return { state: a };
      },
      async () => {},
      10
    );
    expect(result).toEqual({ state: 'linked' });
    expect(i).toBe(4);
  });
});

describe('GET / when the gateway is linked: the start page chooser', () => {
  async function getLinked(
    names: { restaurantName: string | null; locationName: string | null } | null
  ) {
    const app = Fastify();
    registerAdminPage(app, { isLinked: () => true, linkedNames: () => names });
    const res = await app.inject({ method: 'GET', url: '/' });
    await app.close();
    return res;
  }

  it('offers the till and the kitchen screen, and no code field', async () => {
    const res = await getLinked({ restaurantName: 'Kafana Test', locationName: 'Centar' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('Šta je ovaj uređaj?');
    expect(res.body).toMatch(/<a [^>]*href="\/kasa\/pairing"[^>]*>\s*Kasa\s*<\/a>/);
    expect(res.body).toMatch(/<a [^>]*href="\/kuhinja\/pairing"[^>]*>\s*Kuhinjski ekran\s*<\/a>/);
    expect(res.body).not.toContain('id="kod"');
    expect(res.body).not.toContain('<input');
    // Only the same-origin back-to-top script: the page keeps helmet's script-src 'self' and adds
    // nothing inline.
    expect(res.body).not.toMatch(/<script(?![^>]*\bsrc=)/);
    expect(res.body.match(/<script[^>]*src="([^"]*)"/g)).toEqual(['<script src="/to-top.js"']);
    expect(res.body).toContain('Povezan sa: Kafana Test — Centar');
  });

  it('button text keeps at least 4.5:1 contrast, and the question is not coloured as a state', async () => {
    const res = await getLinked({ restaurantName: 'Kafana Test', locationName: 'Centar' });
    // The old blue/violet palette is gone; saffron fills carry the dark --on-accent (#1a1205,
    // about 9:1 on #f5a524), never white.
    expect(res.body).not.toMatch(/#3b82f6|#2563eb|#1d4ed8|#c026d3/i);
    expect(res.body).toContain('--accent: #f5a524');
    expect(res.body).toContain('--on-accent: #1a1205');
    expect(res.body).toMatch(/\.choice \{[^}]*color: var\(--on-accent\)/);
    expect(res.body).toMatch(/\.choice \{[^}]*background: var\(--accent\)/);
    // The h1 asks a question; the green "linked" colour belongs to the state line, not to it.
    expect(res.body).not.toMatch(/class="[^"]*state-linked/);
    const setup = Fastify();
    registerAdminPage(setup, { isLinked: () => false, linkedNames: () => null });
    const page = await setup.inject({ method: 'GET', url: '/' });
    const admin = await setup.inject({ method: 'GET', url: '/admin' });
    await setup.close();
    expect(page.body).not.toMatch(/#3b82f6/i);
    expect(page.statusCode).toBe(200);
    expect(admin.statusCode).toBe(200);
    expect(admin.body).not.toMatch(/#3b82f6/i);
    expect(admin.body).not.toMatch(/#2563eb|#1d4ed8|#c026d3/i);
  });

  it('setup, chooser and /admin each have the "Nazad na vrh" button and its shared script', async () => {
    const linked = Fastify();
    registerAdminPage(linked, { isLinked: () => true });
    const chooser = await linked.inject({ method: 'GET', url: '/' });
    await linked.close();
    const app = Fastify();
    registerAdminPage(app);
    const pages = {
      setup: await app.inject({ method: 'GET', url: '/' }),
      chooser,
      admin: await app.inject({ method: 'GET', url: '/admin' }),
    };
    const js = await app.inject({ method: 'GET', url: '/to-top.js' });
    await app.close();
    expect(js.statusCode).toBe(200);
    for (const [name, res] of Object.entries(pages)) {
      expect(res.statusCode, name).toBe(200);
      // The arrow is hidden from assistive tech, so the accessible name is just the label.
      expect(res.body, name).toContain(
        '<button id="to-top" class="to-top" type="button" aria-label="Nazad na vrh"><span aria-hidden="true">↑</span> Nazad na vrh</button>'
      );
      expect(res.body, name).toContain('<script src="/to-top.js"></script>');
      expect(res.body, name).toContain('max(1rem, env(safe-area-inset-bottom))');
      expect(res.body, name).toMatch(/bottom: 1rem;\s*right: max/);
      expect(res.body, name).toContain('prefers-reduced-motion');
      expect(res.body, name).toContain('.to-top:focus-visible');
    }
  });

  it('the back-to-top script shows the button after one screen and honours reduced motion', async () => {
    const app = Fastify();
    registerAdminPage(app);
    const js = (await app.inject({ method: 'GET', url: '/to-top.js' })).body;
    await app.close();

    function run(reduced: boolean) {
      const classes = new Set<string>();
      const handlers: Record<string, () => void> = {};
      const toTop = {
        classList: {
          toggle: (c: string, on: boolean) => void (on ? classes.add(c) : classes.delete(c)),
        },
        addEventListener: (type: string, fn: () => void) => void (handlers[type] = fn),
      };
      const scrolls: Array<{ top: number; behavior: string }> = [];
      const win = {
        scrollY: 0,
        innerHeight: 800,
        matchMedia: () => ({ matches: reduced }),
        addEventListener: (type: string, fn: () => void) => void (handlers['win:' + type] = fn),
        scrollTo: (o: { top: number; behavior: string }) => void scrolls.push(o),
      };
      const doc = { getElementById: (id: string) => (id === 'to-top' ? toTop : null) };
      new Function('window', 'document', js)(win, doc);
      return { classes, handlers, scrolls, win };
    }

    const a = run(false);
    expect(a.classes.has('show')).toBe(false);
    a.win.scrollY = 800; // exactly one screen: not yet
    a.handlers['win:scroll']();
    expect(a.classes.has('show')).toBe(false);
    a.win.scrollY = 801;
    a.handlers['win:scroll']();
    expect(a.classes.has('show')).toBe(true);
    a.handlers.click();
    expect(a.scrolls).toEqual([{ top: 0, behavior: 'smooth' }]);

    const b = run(true);
    b.handlers.click();
    expect(b.scrolls).toEqual([{ top: 0, behavior: 'auto' }]);
  });

  it('says just "Povezan" when the names are not known', async () => {
    for (const names of [null, { restaurantName: null, locationName: null }]) {
      const res = await getLinked(names);
      expect(res.body).toMatch(/<footer[^>]*>\s*Povezan\s*<\/footer>/);
      expect(res.body).not.toContain('Povezan sa');
    }
  });

  it('shows the restaurant alone when there is no location name', async () => {
    const res = await getLinked({ restaurantName: 'Kafana Test', locationName: null });
    expect(res.body).toContain('Povezan sa: Kafana Test<');
  });

  it('escapes a restaurant name that contains markup', async () => {
    const res = await getLinked({
      restaurantName: '<script>alert(1)</script>',
      locationName: 'a"b&c',
    });
    expect(res.body).not.toContain('<script>alert(1)');
    expect(res.body).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(res.body).toContain('a&quot;b&amp;c');
  });

  it('an unlinked gateway still gets the code-entry setup page', async () => {
    const app = Fastify();
    registerAdminPage(app, { isLinked: () => false, linkedNames: () => null });
    const res = await app.inject({ method: 'GET', url: '/' });
    await app.close();
    expect(res.body).toContain('id="kod"');
    expect(res.body).toContain('/setup.js');
    expect(res.body).not.toContain('/kasa/pairing');
  });
});

describe('setup page: the claim code', () => {
  const claimHelpers = new Function(
    SETUP_HELPERS_JS +
      '; return { minutesLeft, describeClaimLeft, shouldPoll, POLL_MS, claimDeadline, unlinkedTitle };'
  )() as {
    minutesLeft: (expiresAtIso: string | null, nowMs: number) => number;
    describeClaimLeft: (expiresAtIso: string | null, nowMs: number) => string;
    shouldPoll: (lastState: string | null, busy: boolean) => boolean;
    POLL_MS: number;
    claimDeadline: (status: Record<string, unknown>, receivedAtMs: number) => string | null;
    unlinkedTitle: (state: string) => string;
  };
  const NOW = Date.parse('2026-11-03T10:00:00.000Z');
  const inMs = (ms: number) => new Date(NOW + ms).toISOString();

  async function page() {
    const app = Fastify();
    registerAdminPage(app);
    const html = (await app.inject({ method: 'GET', url: '/' })).body;
    const js = (await app.inject({ method: 'GET', url: '/setup.js' })).body;
    await app.close();
    return { html, js };
  }

  it('has a claim block and shows the code as XXXX XXXX with the instruction', async () => {
    const { html, js } = await page();
    expect(html).toMatch(/id="claim"/);
    expect(html).toMatch(/id="claim-code"/);
    expect(html).toContain(
      'Na računaru ili telefonu otvorite <b>Upravljanje lokalom → Povezivanje restorana</b> i upišite ovaj kod.'
    );
    // Nothing is typed on this screen, so the heading while the code is shown is not "Unesite kod".
    expect(js).toContain('setText(title, unlinkedTitle(s.state))');
    expect(claimHelpers.unlinkedTitle('unlinked')).toBe('Povežite gateway sa lokalom');
    expect(claimHelpers.unlinkedTitle('revoked')).toBe('Odvezan');
    expect(js).toContain('Pravim kod…');
    expect(js).toContain('s.claimCode');
    expect(js).toContain('s.claimExpiresAt');
    // The same XXXX XXXX formatting the typed field uses.
    expect(js).toMatch(/show\(clean\(s\.claimCode\)\)/);
  });

  it('keeps the typed-code form, folded inside a details element', async () => {
    const { html } = await page();
    const details = html.match(/<details[^>]*>([\s\S]*?)<\/details>/);
    expect(details).not.toBeNull();
    expect(details![1]).toMatch(
      /<summary[^>]*>\s*Imate kod iz Upravljanja lokalom\?\s*<\/summary>/
    );
    expect(details![1]).toContain('id="form"');
    expect(details![1]).toContain('maxlength="9"');
  });

  it('sets the code large enough to read from 2 m, in both themes, and honours reduced motion', async () => {
    const { html } = await page();
    const rule = html.match(/\.claim-code\s*\{[^}]*\}/);
    expect(rule).not.toBeNull();
    expect(rule![0]).toMatch(/monospace/);
    expect(rule![0]).toMatch(/letter-spacing/);
    // Smallest value of the clamp (or a plain value) must be at least 56px = 3.5rem.
    const size =
      rule![0].match(/(?:font-size:|font:\s*\d+)\s*clamp\(\s*([\d.]+)rem/) ??
      rule![0].match(/(?:font-size:|font:\s*\d+)\s*([\d.]+)rem/);
    expect(size).not.toBeNull();
    expect(parseFloat(size![1]!)).toBeGreaterThanOrEqual(3.5);
    expect(rule![0]).toContain('var(--text)');
    expect(html).toMatch(/prefers-reduced-motion[\s\S]*claim/);
  });

  it('counts whole minutes up and never below zero', () => {
    expect(claimHelpers.minutesLeft(inMs(15 * 60_000), NOW)).toBe(15);
    expect(claimHelpers.minutesLeft(inMs(14 * 60_000 + 1), NOW)).toBe(15);
    expect(claimHelpers.minutesLeft(inMs(30_000), NOW)).toBe(1);
    expect(claimHelpers.minutesLeft(inMs(-5_000), NOW)).toBe(0);
    expect(claimHelpers.minutesLeft(null, NOW)).toBe(0);
    expect(claimHelpers.minutesLeft('not a date', NOW)).toBe(0);
  });

  it('counts down from the time left by the gateway clock, anchored to the browser receive time', async () => {
    // The browser's clock is 20 minutes off the gateway's: the absolute time would already be past.
    const status = { claimExpiresAt: inMs(-20 * 60_000), claimExpiresInMs: 9 * 60_000 };
    const deadline = claimHelpers.claimDeadline(status, NOW);
    expect(claimHelpers.describeClaimLeft(deadline, NOW)).toBe('Važi još 9 min');
    // An older gateway without the remaining time falls back to its absolute time.
    expect(claimHelpers.claimDeadline({ claimExpiresAt: inMs(60_000) }, NOW)).toBe(inMs(60_000));
    expect(claimHelpers.claimDeadline({}, NOW)).toBeNull();
    const { js } = await page();
    expect(js).toContain('claimExpiresAt = claimDeadline(s, Date.now())');
  });

  it('a credential the gateway cannot open asks honestly for a new link', () => {
    expect(claimHelpers.unlinkedTitle('relink')).toBe(
      'Gateway treba ponovo povezati. Unesite novi kod iz Upravljanja lokalom.'
    );
    // It is not linked, so the page keeps asking and keeps showing the claim code.
    expect(claimHelpers.shouldPoll('relink', false)).toBe(true);
  });

  it('words the countdown, and says so when the code has run out', () => {
    expect(claimHelpers.describeClaimLeft(inMs(7 * 60_000), NOW)).toBe('Važi još 7 min');
    expect(claimHelpers.describeClaimLeft(inMs(-1), NOW)).toBe('Kod je istekao. Pravim novi…');
  });

  it('polls the status while unlinked so a fresh code appears without a reload', async () => {
    const { js } = await page();
    expect(claimHelpers.POLL_MS).toBe(5000);
    expect(js).toMatch(/setTimeout\(function \(\) \{[\s\S]*?\}, POLL_MS\)/);
    // The next ask is chained after the last answer, never a fixed interval that can overlap.
    expect(js).not.toMatch(/setInterval\(poll/);
    expect(js).toContain('.then(pollLater)');
  });

  it('asks the status while unlinked or revoked, not while linked or sending a typed code', () => {
    expect(claimHelpers.shouldPoll('unlinked', false)).toBe(true);
    expect(claimHelpers.shouldPoll('revoked', false)).toBe(true);
    expect(claimHelpers.shouldPoll(null, false)).toBe(true);
    expect(claimHelpers.shouldPoll('linked', false)).toBe(false);
    expect(claimHelpers.shouldPoll('unlinked', true)).toBe(false);
  });

  it('stops its timers once linked and does not rewrite unchanged live-region text', async () => {
    const { js } = await page();
    expect(js).toMatch(
      /if \(lastState === 'linked'\) \{ clearInterval\(countdownTimer\); return; \}/
    );
    expect(js).toContain('function setText(el, text) { if (el.textContent !== text)');
    expect(js).toContain('setText(claimCode, show(clean(s.claimCode)))');
    expect(js).toContain('setText(title,');
  });

  it('keeps a visible chevron on the folded summary, still under reduced motion', async () => {
    const { html } = await page();
    expect(html).toMatch(/details\.manual summary::after\s*\{[^}]*content:/);
    expect(html).toMatch(/details\.manual\[open\] summary::after\s*\{[^}]*rotate/);
    expect(html).toMatch(/prefers-reduced-motion[\s\S]*summary::after \{ transition: none; \}/);
  });
});
