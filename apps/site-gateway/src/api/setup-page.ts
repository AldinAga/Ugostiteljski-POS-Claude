/**
 * The page an owner meets at the gateway's bare address ("/"): who this gateway belongs to, or
 * a field for the pairing code from "Upravljanje lokalom".
 *
 * It says only three things (plus an honest error when the cloud refuses a code):
 *   unlinked: "Unesite kod" and an 8-character field
 *   linked:   "Povezan sa: <restaurant> — <location>"
 *   revoked:  "Odvezan" and the field again
 * The wizard opens it as /#kod=XXXXXXXX; the fragment never reaches a server or its logs, it is
 * read once, removed from the address bar and submitted. Everything comes from the public
 * GET /api/setup-status (names only, no ids) and POST /api/cloud-link (the code alone).
 *
 * The script is a separate same-origin file because helmet's CSP (script-src 'self') blocks
 * inline scripts. It is embedded in a template literal: no backticks, template placeholders or
 * backslashes in it.
 */

/**
 * Shared by the setup page and the linked start-page chooser so both wear the same tokens.
 * Filled buttons start at #2563eb, not #3b82f6: white text on #3b82f6 is 3.7:1, under WCAG AA's
 * 4.5:1 for text; #2563eb is 5.2:1 and #1d4ed8 6.7:1, so every point of the gradient passes.
 */
const SETUP_CSS = `
  :root {
    color-scheme: light dark;
    --bg: #f5f5f7; --card: rgba(255,255,255,0.78); --text: #1a1a1a; --muted: #5c5c68;
    --border: rgba(16,16,32,0.12); --accent: #2563eb; --ok: #166534; --err: #b91c1c;
    --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
  }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #0f0f1a; --card: rgba(26,26,46,0.7); --text: #fff; --muted: #b0b0b0;
      --border: rgba(255,255,255,0.1); --accent: #60a5fa; --ok: #4ade80; --err: #f87171; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: var(--bg); color: var(--text); display: grid; place-items: center; padding: 1.5rem 1rem; }
  main { width: 100%; max-width: 440px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 20px; padding: 2rem 1.5rem;
    -webkit-backdrop-filter: blur(20px) saturate(150%); backdrop-filter: blur(20px) saturate(150%);
    box-shadow: 0 12px 32px rgba(0,0,0,.16); text-align: center; animation: in 260ms var(--ease-out); }
  @keyframes in { from { opacity: 0; transform: translateY(6px); } }
  h1 { margin: 0 0 1.25rem; font-size: 1.5rem; line-height: 1.25; overflow-wrap: anywhere; }
  .state-revoked h1 { color: var(--err); }
  .state-linked h1 { color: var(--ok); }
  input { width: 100%; font: 700 1.9rem ui-monospace, "Cascadia Mono", Consolas, monospace; letter-spacing: .18em;
    text-align: center; text-transform: uppercase; padding: .8rem .5rem; border-radius: 14px;
    border: 1px solid var(--border); background: rgba(127,127,127,.08); color: var(--text); }
  input:focus-visible, button:focus-visible { outline: 3px solid color-mix(in srgb, var(--accent) 55%, transparent); outline-offset: 2px; }
  button { width: 100%; margin-top: 1rem; padding: .9rem; border: 0; border-radius: 12px; font: inherit; font-weight: 700;
    font-size: 1.05rem; color: #fff; background: linear-gradient(180deg, #2563eb, #1d4ed8); cursor: pointer;
    transition: transform 120ms var(--ease-out); }
  button:active:not(:disabled) { transform: scale(.97); }
  button:disabled { opacity: .55; cursor: default; }
  .hint { margin: 1rem 0 0; font-size: .9rem; color: var(--muted); }
  .hint b { font: 700 1.05rem ui-monospace, Consolas, monospace; letter-spacing: .12em; color: var(--text); }
  .msg { margin: 1rem 0 0; font-size: .95rem; }
  .msg.err { color: var(--err); }
  .msg.ok { color: var(--ok); }
  .msg:empty, [hidden] { display: none !important; }
  @media (prefers-reduced-motion: reduce) { .card { animation: none; } button:active:not(:disabled) { transform: none; } }
`;

export const SETUP_HTML = `<!doctype html>
<html lang="sr">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Gateway</title>
<style>
${SETUP_CSS}</style>
</head>
<body>
<main>
  <div id="card" class="card">
    <h1 id="title" aria-live="polite">…</h1>
    <form id="form" hidden autocomplete="off">
      <input id="kod" type="text" maxlength="9" inputmode="text" autocomplete="off" autocapitalize="characters"
        spellcheck="false" aria-label="Kod" placeholder="XXXX XXXX" />
      <button id="send" type="submit" disabled>Poveži</button>
    </form>
    <p id="fingerprint" class="hint" hidden>Oznaka gateway-a: <b id="fp"></b></p>
    <p id="msg" class="msg" role="status"></p>
  </div>
</main>
<script src="/setup.js"></script>
</body>
</html>
`;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * What a linked gateway shows at "/": a brand-new tablet or phone opened this address and has to
 * say whether it is a till or a kitchen screen before it can ask the owner for approval. Plain
 * links, no script: the page keeps helmet's script-src 'self' and needs no status fetch because
 * the names are rendered here, escaped, from the stored link.
 */
export function renderChooserHtml(
  names: { restaurantName?: string | null; locationName?: string | null } | null
): string {
  const restaurant = names?.restaurantName?.trim();
  const location = names?.locationName?.trim();
  const footer = restaurant
    ? `Povezan sa: ${escapeHtml(restaurant)}${location ? ` — ${escapeHtml(location)}` : ''}`
    : 'Povezan';
  return `<!doctype html>
<html lang="sr">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Gateway</title>
<style>${SETUP_CSS}
  main { max-width: 560px; }
  .choices { display: grid; gap: 1rem; margin: 0; }
  /* Large touch targets: a tablet on a counter is tapped with a thumb, not a pointer. */
  .choice { display: flex; align-items: center; justify-content: center; min-height: 7.5rem; padding: 1rem;
    border-radius: 18px; font-size: 1.6rem; font-weight: 800; text-decoration: none; color: #fff;
    background: linear-gradient(180deg, #2563eb, #1d4ed8); transition: transform 120ms var(--ease-out); }
  .choice:active { transform: scale(.97); }
  .choice:focus-visible { outline: 3px solid color-mix(in srgb, var(--accent) 55%, transparent); outline-offset: 3px; }
  footer { margin-top: 1.5rem; font-size: .95rem; color: var(--muted); overflow-wrap: anywhere; }
  @media (min-width: 560px) { .choices { grid-template-columns: 1fr 1fr; } .choice { min-height: 11rem; } }
  @media (prefers-reduced-motion: reduce) { .choice:active { transform: none; } }
</style>
</head>
<body>
<main>
  <div class="card">
    <h1>Šta je ovaj uređaj?</h1>
    <nav class="choices" aria-label="Vrsta uređaja">
      <a class="choice" href="/kasa/pairing">Kasa</a>
      <a class="choice" href="/kuhinja/pairing">Kuhinjski ekran</a>
    </nav>
    <footer>${footer}</footer>
  </div>
</main>
</body>
</html>
`;
}

/**
 * The two decisions of the page that are not DOM plumbing, as plain browser JavaScript so the
 * tests run exactly this text (same approach as CLOUD_STATUS_JS in admin-page.ts).
 *
 * describeLinkFailure: the page shows the server's text only when it is one of the gateway's own
 * Serbian answers (by code). Anything else, notably the auth hook's English 401, becomes Serbian
 * copy here, so a user never reads a header name.
 *
 * pollUntilLinked: asks for the status until it says linked; resolves null when the tries run
 * out, so the page can say so instead of waiting for ever.
 */
export const SETUP_HELPERS_JS = `
var OWN_ERROR_CODES = ['CLOUD_LINK_FAILED', 'GATEWAY_MISMATCH', 'TENANT_MISMATCH', 'ALREADY_LINKED', 'LINK_IN_PROGRESS'];
function describeLinkFailure(status, body) {
  var err = body && body.error ? body.error : null;
  if (err && typeof err.message === 'string' && OWN_ERROR_CODES.indexOf(err.code) >= 0) return err.message;
  if (status === 401 || status === 409) return 'Gateway je već povezan sa oblakom.';
  return 'Povezivanje nije uspelo.';
}
// A code typed here before the owner picked this gateway in the wizard is refused with
// GATEWAY_MISMATCH of kind NOT_PICKED. That is a wait, not a verdict: the page resends it every
// 3 s for up to a minute, then gives up honestly. Any other answer is returned at once.
var NOT_PICKED_WAIT_TEXT = 'Čeka se potvrda u Upravljanju lokalom…';
var NOT_PICKED_GIVE_UP_TEXT = 'Gateway još nije izabran u Upravljanju lokalom. Izaberite ovaj gateway u čarobnjaku, pa pošaljite kod ponovo.';
var NOT_PICKED_DELAY_MS = 3000;
var NOT_PICKED_MAX_TRIES = 21;
function isNotPickedYet(answer) {
  var err = answer && answer.body && answer.body.error ? answer.body.error : null;
  return answer.status === 400 && !!err && err.code === 'GATEWAY_MISMATCH' && err.kind === 'NOT_PICKED';
}
function submitUntilPicked(send, delay, maxTries, onWaiting) {
  var tries = 0;
  function next() {
    tries++;
    return send().then(function (answer) {
      if (!isNotPickedYet(answer)) return answer;
      if (tries >= maxTries) return { status: answer.status, body: answer.body, gaveUp: true };
      onWaiting();
      return delay().then(next);
    });
  }
  return next();
}
function pollUntilLinked(load, delay, maxTries) {
  var tries = 0;
  function next() {
    tries++;
    return load().then(
      function (s) {
        if (s && s.state === 'linked') return s;
        if (tries >= maxTries) return null;
        return delay().then(next);
      },
      function () {
        if (tries >= maxTries) return null;
        return delay().then(next);
      }
    );
  }
  return next();
}
`;

export const GIVE_UP_TEXT =
  'Gateway se nije vratio posle povezivanja. Osvežite stranicu ili proverite servis.';

export const SETUP_JS = `(function () {
  'use strict';
  var ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  function $(id) { return document.getElementById(id); }
  var card = $('card'), title = $('title'), form = $('form'), input = $('kod'), send = $('send');
  var fpBox = $('fingerprint'), fp = $('fp'), msg = $('msg');
  var busy = false;
${SETUP_HELPERS_JS}

  function setMsg(text, kind) { msg.textContent = text || ''; msg.className = 'msg' + (kind ? ' ' + kind : ''); }

  // Keeps only characters a code can contain and shows it as XXXX XXXX.
  function clean(raw) {
    var out = '';
    var up = String(raw || '').toUpperCase();
    for (var i = 0; i < up.length && out.length < 8; i++) {
      if (ALPHABET.indexOf(up.charAt(i)) >= 0) out += up.charAt(i);
    }
    return out;
  }
  function show(code) { return code.length > 4 ? code.slice(0, 4) + ' ' + code.slice(4) : code; }

  function render(s) {
    card.className = 'card state-' + s.state;
    if (s.state === 'linked') {
      var where = s.restaurantName ? 'Povezan sa: ' + s.restaurantName + (s.locationName ? ' — ' + s.locationName : '') : 'Povezan';
      title.textContent = where;
      form.hidden = true;
    } else {
      title.textContent = s.state === 'revoked' ? 'Odvezan' : 'Unesite kod';
      form.hidden = false;
    }
    fpBox.hidden = !(s.state !== 'linked' && s.fingerprint);
    fp.textContent = s.fingerprint || '';
  }

  function loadStatus() {
    return fetch('/api/setup-status', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (s) { render(s); return s; });
  }

  // After a successful link the gateway restarts to load its new identity; wait for it to come
  // back and say it is linked, instead of claiming success on the strength of the 201 alone. If
  // it never does, say so and show whatever the gateway reports now.
  function waitForRestart() {
    pollUntilLinked(
      loadStatus,
      function () { return new Promise(function (r) { setTimeout(r, 1500); }); },
      40
    ).then(function (linked) {
      if (linked) { setMsg('', ''); return; }
      setMsg('${GIVE_UP_TEXT}', 'err');
      loadStatus().catch(function () { form.hidden = false; title.textContent = 'Unesite kod'; });
      busy = false;
    });
  }

  function submit() {
    var code = clean(input.value);
    if (busy || code.length !== 8) return;
    busy = true; send.disabled = true; setMsg('', '');
    function sendOnce() {
      return fetch('/api/cloud-link', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: code })
      }).then(function (res) {
        return res.json().catch(function () { return null; }).then(function (body) {
          return { status: res.status, body: body };
        });
      });
    }
    submitUntilPicked(
      sendOnce,
      function () { return new Promise(function (r) { setTimeout(r, NOT_PICKED_DELAY_MS); }); },
      NOT_PICKED_MAX_TRIES,
      function () { setMsg(NOT_PICKED_WAIT_TEXT, ''); }
    ).then(function (answer) {
      if (answer.status === 201) {
        title.textContent = 'Povezivanje…';
        form.hidden = true;
        setMsg('', '');
        waitForRestart();
        return;
      }
      setMsg(answer.gaveUp ? NOT_PICKED_GIVE_UP_TEXT : describeLinkFailure(answer.status, answer.body), 'err');
      busy = false; send.disabled = clean(input.value).length !== 8;
    }).catch(function () {
      setMsg('Gateway nije odgovorio. Pokušajte ponovo.', 'err');
      busy = false; send.disabled = clean(input.value).length !== 8;
    });
  }

  input.addEventListener('input', function () {
    var code = clean(input.value);
    input.value = show(code);
    send.disabled = busy || code.length !== 8;
  });
  form.addEventListener('submit', function (e) { e.preventDefault(); submit(); });

  // The wizard opens this page as /#kod=XXXXXXXX. The fragment never reaches a server or a log;
  // it is read once, removed from the address bar, and submitted without a click.
  var fromWizard = (function () {
    var p = new URLSearchParams(location.hash.slice(1));
    var code = clean(p.get('kod'));
    if (location.hash) history.replaceState(null, '', location.pathname);
    return code;
  })();

  loadStatus().then(function (s) {
    if (s.state !== 'linked' && fromWizard.length === 8) {
      input.value = show(fromWizard);
      send.disabled = false;
      submit();
    } else if (s.state !== 'linked') {
      input.focus();
    }
  }).catch(function () { title.textContent = 'Gateway nije odgovorio.'; });
})();`;
