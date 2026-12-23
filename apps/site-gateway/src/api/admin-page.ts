import type { FastifyInstance } from 'fastify';
import { GATEWAY_TOKENS_CSS, SETUP_HTML, SETUP_JS, renderChooserHtml } from './setup-page.js';
import { BACK_TO_TOP_CSS, BACK_TO_TOP_HTML, BACK_TO_TOP_JS } from './back-to-top.js';
import { registerFontRoutes } from './fonts.js';

/**
 * Local service page for linking this gateway to the cloud (the code from admin-web's
 * "Povezivanje restorana" wizard), the list of paired devices, and the cloud-sync dead letters
 * (events the cloud refused, with a requeue button): GET /admin on the gateway.
 *
 * Why here and not in admin-web: this gateway sits behind the restaurant's router in
 * production, so the cloud admin panel cannot reach what the page shows. Tills and kitchen
 * screens are no longer given codes here: they ask to be approved, and the owner approves them
 * in Povezivanje restorana (or a manager on a till while the internet is down).
 *
 * The page itself carries no data and no secret, so it is exempt from device auth (see
 * core/device-auth.ts EXEMPT_ROUTES). Every action it performs goes through the existing,
 * protected API with the operator's GATEWAY_ADMIN_TOKEN, which the operator types once and
 * the browser keeps in localStorage.
 *
 * The script is served as a separate same-origin file because helmet's default CSP
 * (`script-src 'self'`) blocks inline scripts — deliberately left strict.
 */

/**
 * Decides what the "Veza sa oblakom" card says, from GET /api/cloud-link. Kept as plain
 * browser JavaScript text so the page runs exactly the function the tests run (no backticks,
 * template placeholders or backslashes in here: it is embedded in a template literal).
 *
 * The rule it enforces is the repo's never-fake-success one: the badge may only say
 * "Povezan" while the licence is actually usable. A hand-set or failed link shows
 * "Nije povezan sa restoranom", a locked licence shows "Zaključan", and either way one plain
 * sentence says what to do next. Raw ids go to `details` (collapsed in the page).
 */
export const CLOUD_STATUS_JS = `
function describeCloudStatus(s) {
  var NEXT = 'Otvorite Upravljanje lokalom \u2192 Povezivanje restorana i kliknite Otvori gateway.';
  var byHand = !!(s.linked && s.source === 'env' && s.canLink);
  var lic = s.licence || null;
  // A wrong device clock is a diagnosis, not a licence verdict: when the licence is itself locked,
  // expired or in grace, that verdict keeps the headline and the clock becomes a second sentence.
  // Only clock_rollback is the clock's own lock, so there the clock leads.
  var licenceProblem = !!lic && (lic.state === 'EXPIRED' || lic.state === 'GRACE' || (lic.state === 'INVALID' && lic.reason !== 'clock_rollback'));
  var clockNote = lic && lic.clockWrong ? ' Sat uređaja nije tačan, pa Centralni admin odbija zahteve gateway-a. Podesite tačno vreme na uređaju.' : '';
  var badge;
  var message = null;
  if (s.pendingRestart) {
    badge = { text: 'Čeka restart', kind: 'warn' };
    message = { text: 'Veza je sačuvana, ali gateway još radi sa starim podešavanjima. Pokrenite ga ponovo.', kind: 'err' };
  } else if (lic && !lic.activated) {
    badge = { text: byHand ? 'Nije povezan sa restoranom' : 'Licenca nije aktivirana', kind: 'err' };
    message = {
      text: (byHand ? 'Ovaj gateway još nije povezan sa restoranom i zaključan je. ' : 'Licenca nije aktivirana, gateway je zaključan. ') +
        (lic.activationError ? lic.activationError + ' ' : '') + NEXT,
      kind: 'err'
    };
  } else if (lic && lic.clockWrong && !licenceProblem) {
    // Centralni admin answered, so this is not a lost connection: the device clock is the cause.
    badge = { text: 'Sat uređaja nije tačan', kind: lic.state === 'INVALID' || lic.state === 'EXPIRED' ? 'err' : 'warn' };
    message = { text: 'Sat uređaja nije tačan, pa Centralni admin odbija zahteve gateway-a. Podesite tačno vreme na uređaju; gateway nastavlja sam čim se sat podesi.', kind: 'err' };
  } else if (lic && lic.state === 'INVALID') {
    badge = { text: 'Zaključan', kind: 'err' };
    message = { text: 'Licenca nije važeća (' + (lic.reason || 'nepoznato') + '), gateway je zaključan. Proverite pretplatu u Upravljanju lokalom.' + clockNote, kind: 'err' };
  } else if (lic && lic.state === 'EXPIRED') {
    badge = { text: 'Zaključan', kind: 'err' };
    message = { text: 'Licenca je istekla, gateway je zaključan. Proverite pretplatu u Upravljanju lokalom.' + clockNote, kind: 'err' };
  } else if (lic && lic.state === 'GRACE') {
    badge = { text: 'Licenca ističe', kind: 'warn' };
    message = { text: 'Licenca je istekla, ali gateway još radi u prelaznom periodu. Proverite pretplatu u Upravljanju lokalom.' + clockNote, kind: 'err' };
  } else if (!lic) {
    badge = { text: 'Licenca nije proverena', kind: 'warn' };
  } else if (!s.employeeAssertionKeyConfigured) {
    badge = { text: byHand ? 'Povezan ručno' : 'Povezan', kind: 'warn' };
    message = { text: 'Javni ključ za potvrde zaposlenih nije podešen \u2014 storniranje na kasi neće raditi.', kind: 'err' };
  } else {
    badge = byHand ? { text: 'Povezan ručno', kind: 'warn' } : { text: 'Povezan', kind: 'ok' };
  }
  var facts = [];
  if (s.deviceName) facts.push(['Naziv', s.deviceName]);
  facts.push(['Oblak', s.cloudApiUrl || '\u2013']);
  if (s.locationName) facts.push(['Lokacija', s.locationName]);
  else if (!s.locationId) facts.push(['Lokacija', 'sve lokacije']);
  if (s.linkedAt) facts.push(['Povezan', new Date(s.linkedAt).toLocaleString('sr-Latn-RS')]);
  var details = [];
  details.push(['ID uređaja', s.deviceId || '\u2013']);
  if (s.locationId) details.push(['ID lokacije', s.locationId]);
  if (s.tenantId) details.push(['ID restorana', s.tenantId]);
  details.push(['Način povezivanja', s.source === 'env' ? 'ručno (podešavanja servera)' : s.source === 'admin' ? 'čarobnjak' : '\u2013']);
  if (lic) details.push(['Stanje licence', lic.state + (lic.reason ? ' (' + lic.reason + ')' : '')]);
  if (lic && lic.clockWrong && typeof lic.clockSkewSeconds === 'number') {
    details.push(['Odstupanje sata (uređaj minus Centralni admin)', Math.round(lic.clockSkewSeconds / 60) + ' min']);
  }
  return { badge: badge, message: message, facts: facts, details: details };
}
`;

const PAGE_HTML = `<!doctype html>
<html lang="sr">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Gateway — povezivanje uređaja</title>
<style>${GATEWAY_TOKENS_CSS}
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; font-family: var(--font);
    background: var(--bg); color: var(--text); display: grid; place-items: start center; padding: 2.5rem 1rem;
    overflow-x: hidden; }
  main { width: 100%; max-width: 560px; display: grid; gap: 1.25rem; }
  h1 { margin: 0; font-size: 1.6rem; color: var(--text); }
  .sub { margin: .25rem 0 0; color: var(--text-2); }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 16px; padding: 1.5rem;
    box-shadow: 0 24px 48px -16px rgba(0,0,0,.6); }
  label { display: block; font-size: .85rem; color: var(--text-2); margin-bottom: .35rem; }
  input, select { width: 100%; min-height: 48px; font: inherit; padding: .7rem .85rem; border-radius: 12px; border: 1px solid var(--border-strong);
    background: var(--raised); color: var(--text); }
  input:focus-visible, select:focus-visible, button:focus-visible, a:focus-visible, summary:focus-visible { outline: 3px solid var(--ring); outline-offset: 2px; }
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: .75rem; }
  .field { margin-bottom: 1rem; }
  .btn:active { transform: scale(.97); }
  .btn { width: 100%; min-height: 48px; padding: .9rem; border: 0; border-radius: 12px; font: inherit; font-weight: 700; font-size: 1.05rem; color: var(--on-accent);
    background: var(--accent); cursor: pointer; display: inline-flex; gap: .5rem;
    align-items: center; justify-content: center; transition: transform 120ms var(--ease-out), box-shadow 160ms var(--ease-out), background-color 120ms var(--ease-out); }
  .btn:disabled { opacity: .6; cursor: default; }
  @media (hover: hover) and (pointer: fine) { .btn:hover:not(:disabled) { background: var(--accent-hover); transform: translateY(-1px); box-shadow: 0 10px 24px -8px rgba(245,165,36,.5); } }
  .btn-ghost { background: transparent; color: var(--accent-text); border: 1px solid var(--border-strong); font-size: .95rem; padding: .6rem; }
  @media (hover: hover) and (pointer: fine) { .btn-ghost:hover:not(:disabled) { background: var(--raised); } }
  .spinner { width: 1em; height: 1em; border-radius: 50%; border: 2px solid rgba(26,18,5,.35); border-top-color: var(--on-accent); animation: spin 700ms linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .msg { margin: .75rem 0 0; font-size: .9rem; }
  .msg.err { color: var(--err); }
  .msg.ok { color: var(--ok); }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: .5rem; }
  li { display: flex; justify-content: space-between; gap: 1rem; padding: .7rem .85rem; border-radius: 12px; background: var(--raised); font-size: .92rem; }
  li small { color: var(--text-2); }
  .hint { font-size: .85rem; color: var(--text-2); margin: .5rem 0 0; }
  .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: .5rem; margin-bottom: .9rem; }
  .stat { padding: .7rem .8rem; border-radius: 12px; background: var(--raised); }
  .stat b { display: block; font-size: 1.5rem; font-variant-numeric: tabular-nums; line-height: 1.2; }
  .stat span { font-size: .78rem; color: var(--text-2); }
  .stat.alert b { color: var(--err); }
  /* Event rows stack label, reason and action: as a row, the label shrank to one word per line. */
  #failed-list li, #stuck-list li, #held-list li, #snapshot-list li { flex-direction: column; gap: .2rem; }
  #failed-list li > span, #stuck-list li > span, #held-list li > span, #snapshot-list li > span { overflow-wrap: anywhere; }
  #failed-list li code, #stuck-list li code, #held-list li code { font: .78rem var(--mono); color: var(--text-2); overflow-wrap: anywhere; }
  .badge { font-size: .78rem; font-weight: 700; padding: .25rem .6rem; border-radius: 999px; background: var(--border); color: var(--text-2); white-space: nowrap; }
  .badge.ok { background: color-mix(in srgb, var(--ok) 16%, transparent); color: var(--ok); }
  .badge.err { background: color-mix(in srgb, var(--err) 16%, transparent); color: var(--err); }
  .msg:empty { display: none; }
  .msg.lead { font-size: 1rem; font-weight: 600; margin: 0 0 .9rem; }
  .badge.warn { background: color-mix(in srgb, var(--warn) 16%, transparent); color: var(--warn); }
  .banner { display: grid; gap: .2rem; padding: .8rem .95rem; margin-bottom: 1rem; border-radius: 12px;
    background: color-mix(in srgb, var(--accent) 14%, transparent); border: 1px solid color-mix(in srgb, var(--accent) 40%, transparent);
    font-size: .92rem; animation: banner-in 260ms var(--ease-out); }
  @keyframes banner-in { from { opacity: 0; transform: translateY(6px) scale(.98); } }
  .code-input { font: 700 1.35rem var(--mono); letter-spacing: .14em; text-transform: uppercase; }
  [hidden] { display: none !important; }
  @media (prefers-reduced-motion: reduce) {
    .spinner { animation: none; opacity: .7; }
    .banner { animation: none; }
    .btn:hover:not(:disabled), .btn:active { transform: none; }
  }
${BACK_TO_TOP_CSS}</style>
</head>
<body>
<main>
  <header>
    <h1>Povezivanje uređaja</h1>
    <p class="sub">Povežite gateway sa oblakom. Kase i kuhinjski ekrani se zatim dodaju sami: zatraže odobrenje, a vlasnik ih odobri u Upravljanju lokalom → Povezivanje restorana.</p>
  </header>

  <section class="card">
    <label for="token">Servisni token gateway-a</label>
    <input id="token" type="password" autocomplete="off" placeholder="Servisni token" />
    <p class="hint">Pamti se u ovom pregledaču. Nalazi se u pristupnim podacima gateway-a.</p>
  </section>

  <section class="card" aria-labelledby="cloud-title">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:.75rem;margin-bottom:.75rem">
      <h2 id="cloud-title" style="margin:0;font-size:1.05rem">Veza sa oblakom</h2>
      <span id="cloud-badge" class="badge">–</span>
    </div>
    <p id="cloud-msg" class="msg lead" role="status"></p>
    <p id="cloud-lock-warning" class="msg err" role="status" hidden></p>
    <div id="cloud-linked" hidden>
      <ul id="cloud-facts"></ul>
      <details id="cloud-details" style="margin-top:.75rem">
        <summary class="hint" style="cursor:pointer">Tehnički detalji</summary>
        <ul id="cloud-details-list" style="margin-top:.5rem"></ul>
      </details>
      <div id="cloud-env" hidden>
        <p class="hint">Ova veza je upisana ručno u podešavanja servera. Ako ste u Upravljanju lokalom pokrenuli <b>Povezivanje restorana</b>, povežite gateway preko čarobnjaka — nova veza zamenjuje ručnu.</p>
        <button id="cloud-relink" class="btn btn-ghost" type="button" style="margin-top:.75rem">Poveži preko čarobnjaka</button>
      </div>
    </div>
    <form id="cloud-form" hidden>
      <div id="cloud-from-wizard" class="banner" hidden>
        <b>Kod je stigao iz Upravljanja lokalom</b>
        <span id="cloud-wizard-text"></span>
      </div>
      <p id="cloud-manual-hint" class="hint" style="margin:0 0 1rem">U Upravljanju lokalom otvorite <b>Povezivanje restorana</b>, izaberite lokaciju i kliknite <b>Otvori gateway</b> — kod će ovde biti upisan sam. Ili ga prepišite ručno.</p>
      <div class="field">
        <label for="cloud-code">Kod iz Upravljanja lokalom</label>
        <input id="cloud-code" class="code-input" type="text" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="32" placeholder="npr. K7QM4XP2RA" />
      </div>
      <div class="row">
        <div class="field">
          <label for="cloud-url">Adresa oblaka</label>
          <input id="cloud-url" type="url" placeholder="https://pos.example.rs" />
        </div>
        <div class="field">
          <label for="cloud-name">Naziv gateway-a</label>
          <input id="cloud-name" type="text" maxlength="100" value="Gateway" />
        </div>
      </div>
      <button id="cloud-link" class="btn" type="submit">Poveži sa oblakom</button>
      <p id="cloud-form-msg" class="msg" role="status"></p>
    </form>
    <a id="cloud-return" class="btn" hidden style="margin-top:.9rem;text-decoration:none">Nazad u Upravljanje lokalom</a>
  </section>

  <section class="card" aria-labelledby="add-title">
    <h2 id="add-title" style="margin:0 0 .5rem;font-size:1.05rem">Dodavanje kase ili kuhinjskog ekrana</h2>
    <p class="hint" style="margin:0">Na novom uređaju otvorite adresu ovog gateway-a (sa nalepnice). Uređaj prikaže broj i zatraži odobrenje; vlasnik ga odobri u Upravljanju lokalom → Povezivanje restorana. Kada interneta nema, odobrava menadžer na kasi.</p>
  </section>

  <section class="card" aria-labelledby="dev-title">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:.75rem">
      <h2 id="dev-title" style="margin:0;font-size:1.05rem">Povezani uređaji</h2>
      <button id="refresh" class="btn btn-ghost" type="button" style="width:auto;padding:.4rem .8rem">Osveži</button>
    </div>
    <ul id="devices"><li><small>Unesite token da vidite listu.</small></li></ul>
  </section>

  <section class="card" aria-labelledby="sync-title">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:.75rem">
      <h2 id="sync-title" style="margin:0;font-size:1.05rem">Sinhronizacija sa oblakom</h2>
      <button id="sync-refresh" class="btn btn-ghost" type="button" style="width:auto;padding:.4rem .8rem">Osveži</button>
    </div>
    <div class="stats">
      <div class="stat"><b id="stat-pending">–</b><span>Na čekanju</span></div>
      <div class="stat" id="stat-stuck-box"><b id="stat-stuck">–</b><span>Zaglavljeno</span></div>
      <div class="stat" id="stat-failed-box"><b id="stat-failed">–</b><span>Odbijeno</span></div>
      <div class="stat" id="stat-held-box"><b id="stat-held">–</b><span>Čeka licencu</span></div>
      <div class="stat" id="stat-quarantined-box"><b id="stat-quarantined">–</b><span>U karantinu</span></div>
    </div>
    <p class="hint" style="margin:0 0 .75rem">Događaji na čekanju se šalju sami čim veza proradi, redom po porudžbini.</p>
    <div id="held-wrap" hidden>
      <h3 style="margin:.25rem 0 .5rem;font-size:.95rem">Čeka licencu</h3>
      <p class="hint" style="margin:0 0 .5rem">Oblak odbija ove događaje dok licenca nije važeća. Ne gube se i ne računaju se kao greška: šalju se sami čim se licenca obnovi. Zadržana uplata (ili porudžbina) zadržava i kasnije događaje iste porudžbine, koji čekaju iza nje; druge porudžbine nisu zaustavljene.</p>
      <ul id="held-list"></ul>
    </div>
    <div id="snapshot-wrap" hidden>
      <h3 style="margin:.25rem 0 .5rem;font-size:.95rem">Čeka stanje porudžbine</h3>
      <p class="hint" style="margin:0 0 .5rem">Oblak je tražio stanje ovih porudžbina, a ono još nije preuzeto. Zahtev se ne gubi i ostaje na čekanju. Dok traje, ovaj gateway se ne može povezati sa drugim restoranom.</p>
      <ul id="snapshot-list"></ul>
    </div>
    <div id="stuck-wrap" hidden>
      <h3 style="margin:.25rem 0 .5rem;font-size:.95rem">Zaglavljeno</h3>
      <p class="hint" style="margin:0 0 .5rem">Ovaj događaj se ponavlja bez uspeha i zadržava sve kasnije događaje iste porudžbine (i uplate). Preskakanje ga premešta među odbijene — ne briše ga; kasnije ga možete poslati ponovo.</p>
      <ul id="stuck-list"></ul>
    </div>
    <div id="failed-wrap" hidden>
      <h3 style="margin:.75rem 0 .5rem;font-size:.95rem">Odbijeno</h3>
      <p class="hint" style="margin:0 0 .5rem">Oblak ih je vratio kao neispravne: otklonite uzrok, pa ih pošaljite ponovo. Ponovo poslat događaj stiže posle kasnijih događaja iste porudžbine koji su već prošli.</p>
      <ul id="failed-list"></ul>
    </div>
    <button id="requeue" class="btn" type="button" style="margin-top:.75rem" hidden>Ponovo pošalji odbijene</button>
    <p id="sync-msg" class="msg" role="status"></p>
  </section>
</main>
${BACK_TO_TOP_HTML}
<script src="/admin/app.js"></script>
</body>
</html>`;

const PAGE_JS = `(() => {
${CLOUD_STATUS_JS}
  const $ = (id) => document.getElementById(id);
  const tokenInput = $('token');
  const devicesEl = $('devices');

  try { tokenInput.value = localStorage.getItem('gatewayAdminToken') || ''; } catch (e) {}
  tokenInput.addEventListener('change', () => {
    try { localStorage.setItem('gatewayAdminToken', tokenInput.value.trim()); } catch (e) {}
    loadDevices();
  });

  function headers() {
    return { 'content-type': 'application/json', 'x-gateway-admin-token': tokenInput.value.trim() };
  }

  async function loadDevices() {
    if (!tokenInput.value.trim()) return;
    try {
      const res = await fetch('/api/pairing/devices', { headers: headers() });
      if (!res.ok) { devicesEl.innerHTML = '<li><small>Lista nije dostupna (' + res.status + ').</small></li>'; return; }
      const data = await res.json();
      const devices = data.devices || [];
      devicesEl.innerHTML = '';
      if (devices.length === 0) {
        devicesEl.innerHTML = '<li><small>Još nema povezanih uređaja.</small></li>';
        return;
      }
      for (const d of devices) {
        const li = document.createElement('li');
        const name = document.createElement('span');
        name.textContent = d.name || d.id;
        const meta = document.createElement('small');
        meta.textContent = new Date(d.createdAt).toLocaleString('sr-Latn-RS');
        li.append(name, meta);
        devicesEl.append(li);
      }
    } catch (e) {
      devicesEl.innerHTML = '<li><small>Gateway nije dostupan.</small></li>';
    }
  }

  const EVENT_LABELS = {
    'order.created.offline': 'Nova narudžba',
    'order.item_added.offline': 'Dodata stavka',
    'order.sent_to_kitchen.offline': 'Slanje u kuhinju',
    'order.payment_recorded.offline': 'Uplata',
    'order.payment_voided.offline': 'Storno uplate',
    'order.item_voided.offline': 'Storno stavke',
    'kds.item.bumped.offline': 'Kuhinja: stavka gotova',
    'order.status_changed.offline': 'Promena statusa porudžbine',
    'fiscal.document.created': 'Fiskalni račun',
    'fiscal.document.failed': 'Fiskalni račun nije izdat',
  };
  const failedList = $('failed-list');
  const stuckList = $('stuck-list');
  const heldList = $('held-list');

  function label(ev) {
    const when = new Date(ev.createdAt.replace(' ', 'T') +
      (/Z|[+-]\\d\\d:?\\d\\d$/.test(ev.createdAt) ? '' : 'Z')).toLocaleString('sr-Latn-RS');
    return (EVENT_LABELS[ev.eventType] || ev.eventType) + ' · porudžbina ' +
      String(ev.aggregateId).slice(0, 8) + ' · ' + when;
  }

  async function skipEvent(id, btn) {
    btn.disabled = true;
    try {
      const res = await fetch('/api/outbox/skip', { method: 'POST', headers: headers(), body: JSON.stringify({ id }) });
      if (res.status === 401) throw new Error('Pogrešan servisni token.');
      if (res.status === 404) throw new Error('Događaj više nije na čekanju.');
      if (!res.ok) throw new Error('Gateway je odbio zahtev (' + res.status + ').');
      await loadSync();
      setSyncMsg('Događaj je preskočen i nalazi se među odbijenima.', 'ok');
    } catch (err) {
      setSyncMsg(err.message || 'Preskakanje nije uspelo.', 'err');
      btn.disabled = false;
    }
  }
  const requeueBtn = $('requeue');
  const syncMsg = $('sync-msg');

  function setSyncMsg(text, kind) {
    syncMsg.textContent = text || '';
    syncMsg.className = 'msg' + (kind ? ' ' + kind : '');
  }

  async function loadSync() {
    if (!tokenInput.value.trim()) return;
    try {
      const res = await fetch('/api/outbox/failed', { headers: headers() });
      if (res.status === 401) { setSyncMsg('Pogrešan servisni token.', 'err'); return; }
      if (!res.ok) { setSyncMsg('Stanje nije dostupno (' + res.status + ').', 'err'); return; }
      const data = await res.json();
      $('stat-pending').textContent = String(data.status.pending);
      $('stat-stuck').textContent = String(data.status.stuck);
      $('stat-failed').textContent = String(data.status.failed);
      $('stat-stuck-box').classList.toggle('alert', data.status.stuck > 0);
      $('stat-failed-box').classList.toggle('alert', data.status.failed > 0);
      $('stat-held').textContent = String(data.status.held);
      $('stat-quarantined').textContent = String(data.status.quarantined);
      $('stat-quarantined-box').classList.toggle('alert', data.status.quarantined > 0);

      heldList.innerHTML = '';
      for (const ev of data.held || []) {
        const li = document.createElement('li');
        const title = document.createElement('span');
        title.textContent = label(ev);
        const reason = document.createElement('code');
        reason.textContent = ev.lastError || '';
        li.append(title, reason);
        heldList.append(li);
      }
      $('held-wrap').hidden = !(data.held && data.held.length > 0);

      const snapshotList = $('snapshot-list');
      const snapshots = data.snapshotRequests || { count: 0, requests: [] };
      snapshotList.innerHTML = '';
      for (const req of snapshots.requests || []) {
        const li = document.createElement('li');
        const title = document.createElement('span');
        title.textContent = 'porudžbina ' + String(req.orderId).slice(0, 8) + ' · ' +
          (EVENT_LABELS[req.eventType] || req.eventType) + ' · pokušaja: ' + req.attempts;
        li.append(title);
        snapshotList.append(li);
      }
      if (snapshots.count > (snapshots.requests || []).length) {
        const more = document.createElement('li');
        more.textContent = 'i još ' + (snapshots.count - snapshots.requests.length);
        snapshotList.append(more);
      }
      $('snapshot-wrap').hidden = !(snapshots.count > 0);

      stuckList.innerHTML = '';
      for (const ev of data.stuck || []) {
        const li = document.createElement('li');
        const title = document.createElement('span');
        title.textContent = label(ev) + ' · ' + ev.retryCount + ' pokušaja · ' +
          Math.round(ev.ageSeconds / 60) + ' min · čeka iza njega: ' + ev.blockedCount;
        const reason = document.createElement('code');
        reason.textContent = ev.lastError || '';
        const skip = document.createElement('button');
        skip.type = 'button';
        skip.className = 'btn btn-ghost';
        skip.style.marginTop = '.4rem';
        skip.textContent = 'Preskoči (premesti među odbijene)';
        skip.addEventListener('click', () => skipEvent(ev.id, skip));
        li.append(title, reason, skip);
        stuckList.append(li);
      }
      $('stuck-wrap').hidden = !(data.stuck && data.stuck.length > 0);

      failedList.innerHTML = '';
      for (const ev of data.failed || []) {
        const li = document.createElement('li');
        const title = document.createElement('span');
        title.textContent = (ev.quarantined ? 'KARANTIN · ' : '') + label(ev);
        const reason = document.createElement('code');
        reason.textContent = ev.lastError || '';
        li.append(title, reason);
        failedList.append(li);
      }
      $('failed-wrap').hidden = !(data.status.failed > 0);
      requeueBtn.hidden = !(data.status.failed > 0);
      setSyncMsg('');
    } catch (e) {
      setSyncMsg('Gateway nije dostupan.', 'err');
    }
  }

  async function requeue() {
    requeueBtn.disabled = true;
    try {
      const res = await fetch('/api/outbox/requeue', { method: 'POST', headers: headers(), body: '{}' });
      if (res.status === 401) throw new Error('Pogrešan servisni token.');
      if (!res.ok) throw new Error('Gateway je odbio zahtev (' + res.status + ').');
      const data = await res.json();
      setSyncMsg('Ponovo poslato: ' + data.requeued + '.', 'ok');
      await loadSync();
      setSyncMsg('Ponovo poslato: ' + data.requeued + '.', 'ok');
    } catch (err) {
      setSyncMsg(err.message || 'Slanje nije uspelo.', 'err');
    } finally {
      requeueBtn.disabled = false;
    }
  }

  tokenInput.addEventListener('change', loadSync);
  requeueBtn.addEventListener('click', requeue);
  $('sync-refresh').addEventListener('click', loadSync);

  $('refresh').addEventListener('click', loadDevices);
  // The admin-web wizard opens this page as /admin#code=…&location=…&return=…, so the operator
  // never retypes the code. The fragment never reaches the server or its logs; it is read once
  // and removed from the address bar.
  const fromWizard = (() => {
    const p = new URLSearchParams(location.hash.slice(1));
    const code = (p.get('code') || '').trim();
    if (!code) return null;
    history.replaceState(null, '', location.pathname);
    const back = p.get('return') || '';
    return {
      code,
      location: (p.get('location') || '').slice(0, 200),
      returnUrl: /^https?:[/][/]/i.test(back) ? back : '',
    };
  })();
  const cloudForm = $('cloud-form');
  const cloudBtn = $('cloud-link');
  const cloudMsg = $('cloud-msg');
  const cloudBadge = $('cloud-badge');

  const formMsg = $('cloud-form-msg');
  function setFormMsg(text, kind) {
    formMsg.textContent = text || '';
    formMsg.className = 'msg' + (kind ? ' ' + kind : '');
  }

  function setCloudMsg(text, kind) {
    cloudMsg.textContent = text || '';
    cloudMsg.className = 'msg lead' + (kind ? ' ' + kind : '');
  }

  function setBadge(text, kind) {
    cloudBadge.textContent = text;
    cloudBadge.className = 'badge' + (kind ? ' ' + kind : '');
  }

  function fact(label, value) {
    const li = document.createElement('li');
    const k = document.createElement('small');
    k.textContent = label;
    const v = document.createElement('span');
    v.textContent = value;
    v.style.overflowWrap = 'anywhere';
    v.style.textAlign = 'right';
    li.append(k, v);
    return li;
  }

  async function loadCloud() {
    if (!tokenInput.value.trim()) { setBadge('Unesite token'); return; }
    try {
      const res = await fetch('/api/cloud-link', { headers: headers() });
      if (res.status === 401) { setBadge('Pogrešan token'); cloudForm.hidden = true; return; }
      if (!res.ok) { setBadge('Nedostupno'); return; }
      const s = await res.json();
      const lockWarn = $('cloud-lock-warning');
      lockWarn.textContent = s.hardLockAllowlistWarning || '';
      lockWarn.hidden = !s.hardLockAllowlistWarning;
      const byHand = s.linked && s.source === 'env' && s.canLink;
      $('cloud-linked').hidden = !s.linked;
      $('cloud-env').hidden = !byHand;
      // A hand-set link can be replaced: open the form straight away when the wizard sent a code.
      cloudForm.hidden = s.linked && !(byHand && fromWizard);
      if (!cloudForm.hidden) showWizardCode();
      $('cloud-relink').hidden = !cloudForm.hidden;
      const urlInput = $('cloud-url');
      if (!urlInput.value && s.cloudApiUrl) urlInput.value = s.cloudApiUrl;
      if (s.linked) {
        const d = describeCloudStatus(s);
        setBadge(d.badge.text, d.badge.kind);
        const facts = $('cloud-facts');
        facts.innerHTML = '';
        d.facts.forEach((f) => facts.append(fact(f[0], f[1])));
        const details = $('cloud-details-list');
        details.innerHTML = '';
        d.details.forEach((f) => details.append(fact(f[0], f[1])));
        // The next step comes first, in its own line above the facts.
        if (d.message) setCloudMsg(d.message.text, d.message.kind);
        else setCloudMsg('');
      } else {
        setBadge('Nije povezan', 'warn');
        const url = $('cloud-url');
        if (!url.value && s.cloudApiUrl) url.value = s.cloudApiUrl;
      }
    } catch (e) {
      setBadge('Nedostupno');
    }
  }

  function showWizardCode() {
    if (!fromWizard) return;
    $('cloud-code').value = fromWizard.code;
    $('cloud-wizard-text').textContent = fromWizard.location
      ? 'Za restoran „' + fromWizard.location + '”. Kliknite „Poveži sa oblakom”.'
      : 'Kliknite „Poveži sa oblakom”.';
    $('cloud-from-wizard').hidden = false;
    $('cloud-manual-hint').hidden = true;
    (tokenInput.value.trim() ? cloudBtn : tokenInput).focus();
  }

  $('cloud-relink').addEventListener('click', () => {
    cloudForm.hidden = false;
    $('cloud-relink').hidden = true;
    showWizardCode();
    if (!fromWizard) $('cloud-code').focus();
  });

  async function waitForRestart() {
    // The gateway exits right after answering and its supervisor starts it again.
    await new Promise((r) => setTimeout(r, 2500));
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch('/api/cloud-link', { headers: headers() });
        if (res.ok) {
          const s = await res.json();
          if (s.linked && !s.pendingRestart) return true;
        }
      } catch (e) {}
      await new Promise((r) => setTimeout(r, 1500));
    }
    return false;
  }

  cloudForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!tokenInput.value.trim()) { setFormMsg('Unesite servisni token.', 'err'); tokenInput.focus(); return; }
    const code = $('cloud-code').value.trim();
    if (!code) { setFormMsg('Unesite kod iz Upravljanja lokalom.', 'err'); $('cloud-code').focus(); return; }
    cloudBtn.disabled = true;
    cloudBtn.innerHTML = '<span class="spinner" aria-hidden="true"></span> Povezujem…';
    setFormMsg('');
    try {
      const body = { code, name: $('cloud-name').value.trim() || 'Gateway' };
      if (fromWizard && fromWizard.location && code === fromWizard.code) body.locationName = fromWizard.location;
      const url = $('cloud-url').value.trim();
      if (url) body.cloudApiUrl = url;
      const res = await fetch('/api/cloud-link', { method: 'POST', headers: headers(), body: JSON.stringify(body) });
      const data = await res.json().catch(() => ({}));
      if (res.status === 401) throw new Error('Pogrešan servisni token.');
      if (!res.ok) throw new Error((data.error && data.error.message) || ('Gateway je odbio zahtev (' + res.status + ').'));
      setBadge('Ponovo se pokreće…', 'warn');
      setCloudMsg('Povezano! Gateway se ponovo pokreće sa novim podešavanjima…', 'ok');
      const back = await waitForRestart();
      await loadCloud();
      const warn = (data.warnings || []).join(' ');
      if (back) {
        setCloudMsg('Gateway je povezan sa oblakom. Čarobnjak u Upravljanju lokalom će to potvrditi za manje od minute.' + (warn ? ' ' + warn : ''), warn ? 'err' : 'ok');
        $('cloud-from-wizard').hidden = true;
        if (fromWizard && fromWizard.returnUrl) {
          const ret = $('cloud-return');
          ret.href = fromWizard.returnUrl;
          ret.hidden = false;
        }
      }
      else setCloudMsg('Veza je sačuvana, ali se gateway nije sam pokrenuo. Pokrenite ga ponovo (servis ili Docker).', 'err');
    } catch (err) {
      setFormMsg(err.message || 'Povezivanje nije uspelo.', 'err');
    } finally {
      cloudBtn.disabled = false;
      cloudBtn.textContent = 'Poveži sa oblakom';
    }
  });
  tokenInput.addEventListener('change', loadCloud);

  loadCloud();
  loadDevices();
  loadSync();
})();`;

export interface AdminPageOptions {
  /** Same notion of "linked" as the pairing routes (a revoked gateway is not linked). */
  isLinked?: () => boolean;
  /** Names for the chooser's footer; null when unknown. */
  linkedNames?: () => { restaurantName?: string | null; locationName?: string | null } | null;
}

export function registerAdminPage(gateway: FastifyInstance, options: AdminPageOptions = {}): void {
  const isLinked = options.isLinked ?? (() => false);
  // The owner's setup page (api/setup-page.ts), or, once linked, the till / kitchen chooser a new
  // device meets. The diagnostic page below stays at /admin for whoever holds the service token.
  gateway.get('/', async (_request, reply) => {
    const linked = isLinked();
    let names = null;
    if (linked) {
      // The footer is a courtesy: an unreadable link file must not take the chooser away.
      try {
        names = options.linkedNames?.() ?? null;
      } catch {
        names = null;
      }
    }
    return reply
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(linked ? renderChooserHtml(names) : SETUP_HTML);
  });

  gateway.get('/setup.js', async (_request, reply) => {
    return reply
      .type('application/javascript; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(SETUP_JS);
  });

  gateway.get('/admin', async (_request, reply) => {
    return reply
      .type('text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(PAGE_HTML);
  });

  gateway.get('/to-top.js', async (_request, reply) => {
    return reply
      .type('application/javascript; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(BACK_TO_TOP_JS);
  });

  registerFontRoutes(gateway);

  gateway.get('/admin/app.js', async (_request, reply) => {
    return reply
      .type('application/javascript; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(PAGE_JS);
  });
}
