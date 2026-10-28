import type { FastifyInstance } from 'fastify';
import { SETUP_HTML, SETUP_JS, renderChooserHtml } from './setup-page.js';

/**
 * Local service page for linking this gateway to the cloud (the code from admin-web's
 * "Povezivanje restorana" wizard), minting terminal pairing codes, and the cloud-sync dead
 * letters (events the cloud refused, with a requeue button): GET /admin on the gateway.
 *
 * Why here and not in admin-web: pairing codes are issued by THIS gateway, which in
 * production sits behind the restaurant's router — the cloud admin panel cannot reach it.
 * Whoever sets up a terminal is on the restaurant LAN anyway, so the page lives next to the
 * thing it controls.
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
  } else if (lic && lic.state === 'INVALID') {
    badge = { text: 'Zaključan', kind: 'err' };
    message = { text: 'Licenca nije važeća (' + (lic.reason || 'nepoznato') + '), gateway je zaključan. Proverite pretplatu u Upravljanju lokalom.', kind: 'err' };
  } else if (lic && lic.state === 'EXPIRED') {
    badge = { text: 'Zaključan', kind: 'err' };
    message = { text: 'Licenca je istekla, gateway je zaključan. Proverite pretplatu u Upravljanju lokalom.', kind: 'err' };
  } else if (lic && lic.state === 'GRACE') {
    badge = { text: 'Licenca ističe', kind: 'warn' };
    message = { text: 'Licenca je istekla, ali gateway još radi u prelaznom periodu. Proverite pretplatu u Upravljanju lokalom.', kind: 'err' };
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
  return { badge: badge, message: message, facts: facts, details: details };
}
`;

/**
 * Copying a code to the clipboard from this page. navigator.clipboard exists only in secure
 * contexts, and the gateway page is normally plain http on the restaurant LAN, so the Clipboard
 * API alone fails exactly where it is used. Falls back to a hidden textarea and
 * document.execCommand('copy'), and resolves true only when one path really copied. Plain
 * browser JavaScript text (no backticks or template placeholders), run verbatim by the tests.
 */
export const COPY_TEXT_JS = `
async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* try the fallback */ }
  }
  var area = document.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.setAttribute('aria-hidden', 'true');
  area.style.position = 'fixed';
  area.style.top = '-1000px';
  area.style.opacity = '0';
  var previous = document.activeElement;
  document.body.appendChild(area);
  try {
    area.focus();
    area.select();
    area.setSelectionRange(0, text.length);
    return document.execCommand('copy') === true;
  } catch (e) {
    return false;
  } finally {
    document.body.removeChild(area);
    if (previous && previous.focus) previous.focus();
  }
}
function selectNodeText(node) {
  var selection = window.getSelection();
  if (!node || !selection) return;
  var range = document.createRange();
  range.selectNodeContents(node);
  selection.removeAllRanges();
  selection.addRange(range);
}
`;

const PAGE_HTML = `<!doctype html>
<html lang="sr">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Gateway — povezivanje uređaja</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f5f5f7; --card: rgba(255,255,255,0.72); --text: #1a1a1a; --muted: #5c5c68;
    --border: rgba(16,16,32,0.12); --accent: #2563eb; --accent-2: #c026d3; --ok: #166534; --err: #b91c1c;
    --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #0f0f1a; --card: rgba(26,26,46,0.66); --text: #fff; --muted: #b0b0b0;
      --border: rgba(255,255,255,0.1); --accent: #60a5fa; --ok: #4ade80; --err: #f87171; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg); color: var(--text); display: grid; place-items: start center; padding: 2.5rem 1rem;
    position: relative; overflow-x: hidden; }
  body::before, body::after { content: ""; position: fixed; z-index: -1; width: 50vmax; height: 50vmax;
    border-radius: 50%; filter: blur(90px); pointer-events: none; }
  body::before { top: -20vmax; left: -10vmax; background: radial-gradient(circle, #2563eb 0%, transparent 70%); opacity: .3; }
  body::after { bottom: -24vmax; right: -12vmax; background: radial-gradient(circle, #c026d3 0%, transparent 70%); opacity: .2; }
  main { width: 100%; max-width: 560px; display: grid; gap: 1.25rem; }
  h1 { margin: 0; font-size: 1.6rem; background: linear-gradient(90deg, var(--accent), var(--accent-2));
    -webkit-background-clip: text; background-clip: text; -webkit-text-fill-color: transparent; }
  .sub { margin: .25rem 0 0; color: var(--muted); }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 18px; padding: 1.5rem;
    -webkit-backdrop-filter: blur(20px) saturate(150%); backdrop-filter: blur(20px) saturate(150%);
    box-shadow: 0 12px 32px rgba(0,0,0,.18), inset 0 1px 0 rgba(255,255,255,.08); }
  label { display: block; font-size: .85rem; color: var(--muted); margin-bottom: .35rem; }
  input, select { width: 100%; font: inherit; padding: .7rem .85rem; border-radius: 10px; border: 1px solid var(--border);
    background: rgba(127,127,127,.08); color: var(--text); }
  input:focus-visible, select:focus-visible, button:focus-visible { outline: 3px solid color-mix(in srgb, var(--accent) 55%, transparent); outline-offset: 2px; }
  .row { display: grid; grid-template-columns: 1fr 1fr; gap: .75rem; }
  .field { margin-bottom: 1rem; }
  .seg { display: grid; grid-template-columns: repeat(3, 1fr); gap: .4rem; }
  .seg button { padding: .65rem; border-radius: 10px; border: 1px solid var(--border); background: transparent;
    color: var(--text); font: inherit; font-weight: 600; cursor: pointer; transition: background-color 160ms ease, transform 120ms var(--ease-out); }
  .seg button[aria-pressed="true"] { background: var(--accent); color: #fff; border-color: transparent; }
  .seg button:active, .btn:active { transform: scale(.97); }
  .btn { width: 100%; padding: .9rem; border: 0; border-radius: 12px; font: inherit; font-weight: 700; font-size: 1.05rem; color: #fff;
    background: linear-gradient(180deg, #3b82f6, #1d4ed8); cursor: pointer; display: inline-flex; gap: .5rem;
    align-items: center; justify-content: center; transition: transform 120ms var(--ease-out), box-shadow 160ms var(--ease-out); }
  .btn:disabled { opacity: .6; cursor: default; }
  @media (hover: hover) and (pointer: fine) { .btn:hover:not(:disabled) { transform: translateY(-1px); box-shadow: 0 10px 24px -8px #2563eb; } }
  .btn-ghost { background: transparent; color: var(--accent); border: 1px solid var(--border); font-size: .95rem; padding: .6rem; }
  .spinner { width: 1em; height: 1em; border-radius: 50%; border: 2px solid rgba(255,255,255,.35); border-top-color: #fff; animation: spin 700ms linear infinite; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .code-box { text-align: center; }
  .code { font: 700 clamp(2.6rem, 11vw, 4rem) ui-monospace, "Cascadia Mono", Consolas, monospace; letter-spacing: .18em;
    margin: .25rem 0; font-variant-numeric: tabular-nums; animation: code-in 260ms var(--ease-out); }
  @keyframes code-in { from { opacity: 0; transform: translateY(6px) scale(.98); } }
  .timer { color: var(--muted); font-variant-numeric: tabular-nums; }
  .timer.expired { color: var(--err); font-weight: 600; }
  .bar { height: 4px; border-radius: 999px; background: rgba(127,127,127,.2); overflow: hidden; margin: .75rem 0 1rem; }
  .bar > span { display: block; height: 100%; background: linear-gradient(90deg, var(--accent), var(--accent-2)); transform-origin: left; }
  .actions { display: grid; grid-template-columns: 1fr 1fr; gap: .6rem; }
  .msg { margin: .75rem 0 0; font-size: .9rem; }
  .msg.err { color: var(--err); }
  .msg.ok { color: var(--ok); }
  ul { list-style: none; margin: 0; padding: 0; display: grid; gap: .5rem; }
  li { display: flex; justify-content: space-between; gap: 1rem; padding: .7rem .85rem; border-radius: 10px; background: rgba(127,127,127,.08); font-size: .92rem; }
  li small { color: var(--muted); }
  .hint { font-size: .85rem; color: var(--muted); margin: .5rem 0 0; }
  .stats { display: grid; grid-template-columns: repeat(3, 1fr); gap: .5rem; margin-bottom: .9rem; }
  .stat { padding: .7rem .8rem; border-radius: 12px; background: rgba(127,127,127,.08); }
  .stat b { display: block; font-size: 1.5rem; font-variant-numeric: tabular-nums; line-height: 1.2; }
  .stat span { font-size: .78rem; color: var(--muted); }
  .stat.alert b { color: var(--err); }
  /* Event rows stack label, reason and action: as a row, the label shrank to one word per line. */
  #failed-list li, #stuck-list li { flex-direction: column; gap: .2rem; }
  #failed-list li > span, #stuck-list li > span { overflow-wrap: anywhere; }
  #failed-list li code, #stuck-list li code { font: .78rem ui-monospace, Consolas, monospace; color: var(--muted); overflow-wrap: anywhere; }
  .badge { font-size: .78rem; font-weight: 700; padding: .25rem .6rem; border-radius: 999px; background: rgba(127,127,127,.15); color: var(--muted); white-space: nowrap; }
  .badge.ok { background: color-mix(in srgb, var(--ok) 18%, transparent); color: var(--ok); }
  .badge.err { background: color-mix(in srgb, var(--err) 16%, transparent); color: var(--err); }
  .msg:empty { display: none; }
  .msg.lead { font-size: 1rem; font-weight: 600; margin: 0 0 .9rem; }
  .badge.warn { background: color-mix(in srgb, #d97706 20%, transparent); color: #d97706; }
  .banner { display: grid; gap: .2rem; padding: .8rem .95rem; margin-bottom: 1rem; border-radius: 12px;
    background: color-mix(in srgb, var(--accent) 14%, transparent); border: 1px solid color-mix(in srgb, var(--accent) 40%, transparent);
    font-size: .92rem; animation: code-in 260ms var(--ease-out); }
  .code-input { font: 700 1.35rem ui-monospace, "Cascadia Mono", Consolas, monospace; letter-spacing: .14em; text-transform: uppercase; }
  [hidden] { display: none !important; }
  @media (prefers-reduced-motion: reduce) {
    .code { animation: none; }
    .spinner { animation: none; opacity: .7; }
    .btn:hover:not(:disabled), .btn:active, .seg button:active { transform: none; }
  }
</style>
</head>
<body>
<main>
  <header>
    <h1>Povezivanje uređaja</h1>
    <p class="sub">Prvo povežite gateway sa oblakom, zatim generišite kod za svaku POS kasu ili kuhinjski ekran (KDS).</p>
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

  <section class="card" aria-labelledby="gen-title">
    <h2 id="gen-title" style="margin:0 0 .9rem;font-size:1.05rem">Kod za kasu ili kuhinju</h2>
    <div class="field">
      <span id="type-label" style="display:block;font-size:.85rem;color:var(--muted);margin-bottom:.35rem">Tip uređaja</span>
      <div class="seg" role="group" aria-labelledby="type-label">
        <button type="button" data-type="pos" aria-pressed="true">POS kasa</button>
        <button type="button" data-type="kds" aria-pressed="false">Kuhinja (KDS)</button>
        <button type="button" data-type="mobile" aria-pressed="false">Mobilni</button>
      </div>
    </div>
    <div class="field">
      <label for="name">Naziv uređaja (opciono)</label>
      <input id="name" type="text" maxlength="60" placeholder="npr. Kasa šank" />
    </div>
    <button id="generate" class="btn" type="button">Generiši kod</button>
    <p id="gen-msg" class="msg" role="status"></p>
  </section>

  <section id="result" class="card code-box" hidden aria-live="polite">
    <label>Kod za povezivanje</label>
    <div id="code" class="code"></div>
    <div id="timer" class="timer"></div>
    <div class="bar" aria-hidden="true"><span id="bar"></span></div>
    <div class="actions">
      <button id="copy" class="btn btn-ghost" type="button">Kopiraj</button>
      <button id="again" class="btn btn-ghost" type="button">Novi kod</button>
    </div>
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
    </div>
    <p class="hint" style="margin:0 0 .75rem">Događaji na čekanju se šalju sami čim veza proradi, redom po porudžbini.</p>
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
<script src="/admin/app.js"></script>
</body>
</html>`;

const PAGE_JS = `(() => {
${CLOUD_STATUS_JS}
${COPY_TEXT_JS}
  const $ = (id) => document.getElementById(id);
  const tokenInput = $('token');
  const nameInput = $('name');
  const genBtn = $('generate');
  const genMsg = $('gen-msg');
  const result = $('result');
  const codeEl = $('code');
  const timerEl = $('timer');
  const barEl = $('bar');
  const devicesEl = $('devices');
  let deviceType = 'pos';
  let countdown = null;

  try { tokenInput.value = localStorage.getItem('gatewayAdminToken') || ''; } catch (e) {}
  tokenInput.addEventListener('change', () => {
    try { localStorage.setItem('gatewayAdminToken', tokenInput.value.trim()); } catch (e) {}
    loadDevices();
  });

  document.querySelectorAll('.seg button').forEach((btn) => {
    btn.addEventListener('click', () => {
      deviceType = btn.dataset.type;
      document.querySelectorAll('.seg button').forEach((b) => b.setAttribute('aria-pressed', String(b === btn)));
    });
  });

  function headers() {
    return { 'content-type': 'application/json', 'x-gateway-admin-token': tokenInput.value.trim() };
  }

  function setMsg(text, kind) {
    genMsg.textContent = text || '';
    genMsg.className = 'msg' + (kind ? ' ' + kind : '');
  }

  function startCountdown(expiresAt) {
    clearInterval(countdown);
    const end = new Date(expiresAt).getTime();
    const total = Math.max(1, end - Date.now());
    const tick = () => {
      const left = Math.max(0, end - Date.now());
      const m = Math.floor(left / 60000);
      const s = Math.floor((left % 60000) / 1000);
      barEl.style.transform = 'scaleX(' + (left / total) + ')';
      if (left <= 0) {
        timerEl.textContent = 'Kod je istekao — generišite novi.';
        timerEl.classList.add('expired');
        codeEl.style.opacity = '0.35';
        clearInterval(countdown);
        return;
      }
      timerEl.textContent = 'Važi još ' + m + ':' + String(s).padStart(2, '0');
      timerEl.classList.remove('expired');
    };
    tick();
    countdown = setInterval(tick, 1000);
  }

  async function generate() {
    const token = tokenInput.value.trim();
    if (!token) { setMsg('Unesite servisni token.', 'err'); tokenInput.focus(); return; }
    try { localStorage.setItem('gatewayAdminToken', token); } catch (e) {}
    genBtn.disabled = true;
    genBtn.innerHTML = '<span class="spinner" aria-hidden="true"></span> Generišem…';
    setMsg('');
    try {
      const body = { deviceType };
      const name = nameInput.value.trim();
      if (name) body.name = name;
      const res = await fetch('/api/pairing/generate', { method: 'POST', headers: headers(), body: JSON.stringify(body) });
      if (res.status === 401) throw new Error('Pogrešan servisni token.');
      if (!res.ok) throw new Error('Gateway je odbio zahtev (' + res.status + ').');
      const data = await res.json();
      codeEl.textContent = data.code;
      codeEl.style.opacity = '1';
      // Re-trigger the entrance animation for each new code.
      codeEl.style.animation = 'none'; void codeEl.offsetWidth; codeEl.style.animation = '';
      result.hidden = false;
      startCountdown(data.expiresAt);
      setMsg('Kod je spreman. Unesite ga na uređaju u roku od 5 minuta.', 'ok');
    } catch (err) {
      setMsg(err.message || 'Greška pri generisanju koda.', 'err');
    } finally {
      genBtn.disabled = false;
      genBtn.textContent = 'Generiši kod';
    }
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
    'fiscal.document.created': 'Fiskalni račun',
  };
  const failedList = $('failed-list');
  const stuckList = $('stuck-list');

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
        title.textContent = label(ev);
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

  genBtn.addEventListener('click', generate);
  $('again').addEventListener('click', generate);
  $('refresh').addEventListener('click', loadDevices);
  $('copy').addEventListener('click', async () => {
    if (await copyText(codeEl.textContent)) { setMsg('Kod je kopiran.', 'ok'); return; }
    // Nothing worked: select the code so the operator can finish with Ctrl+C.
    selectNodeText(codeEl);
    setMsg('Kopiranje nije uspelo — kod je izabran, pritisnite Ctrl+C.', 'err');
  });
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

  gateway.get('/admin/app.js', async (_request, reply) => {
    return reply
      .type('application/javascript; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(PAGE_JS);
  });
}
