/**
 * The page an owner meets at the gateway's bare address ("/"): who this gateway belongs to, or
 * a field for the pairing code from "Upravljanje lokalom".
 *
 * Unlinked it also shows the gateway's own claim code (from the status), which the owner types into
 * "Povezivanje restorana"; the typed-code form is folded away under "Imate kod iz Upravljanja lokalom?".
 * It says only three things (plus an honest error when the cloud refuses a code):
 *   unlinked: "Povežite gateway sa lokalom" with the claim code (the 8-character field is folded away)
 *   linked:   "Povezan sa: <restaurant> — <location>"
 *   revoked:  "Odvezan" and the field again
 *   relink:   the stored credential cannot be opened here; asks for a new code, like revoked
 * The wizard opens it as /#kod=XXXXXXXX; the fragment never reaches a server or its logs, it is
 * read once, removed from the address bar and submitted. Everything comes from the public
 * GET /api/setup-status (names only, no ids) and POST /api/cloud-link (the code alone).
 *
 * The script is a separate same-origin file because helmet's CSP (script-src 'self') blocks
 * inline scripts. It is embedded in a template literal: no backticks, template placeholders or
 * backslashes in it.
 */
import { BACK_TO_TOP_CSS, BACK_TO_TOP_HTML } from './back-to-top.js';
import { GATEWAY_FONT_FACE_CSS } from './fonts.js';

/**
 * Design tokens shared by every page the gateway renders (setup, chooser, /admin), the same
 * palette as the till (apps/pos-web/src/styles/index.css). Saffron is the only accent and it is
 * light, so text ON the accent fill is the dark --on-accent (about 9:1), never white; saffron used
 * AS text on a dark surface is --accent-text. Inputs take --border-strong because a control
 * boundary needs 3:1 against its background, while --border is for dividers only.
 * Geist is served by the gateway itself (api/fonts.ts, two exact routes); until it loads, and if
 * it never does, the stack falls back to the system UI fonts.
 */
export const GATEWAY_TOKENS_CSS = `${GATEWAY_FONT_FACE_CSS}
  :root {
    color-scheme: dark;
    --bg: #0b0d10; --surface: #13161b; --raised: #1e232b;
    --text: #f4f1ea; --text-2: #b4bac3; --muted: #8a929d;
    --border: #262b33; --border-strong: #6b737e;
    --accent: #f5a524; --accent-hover: #e8961a; --accent-text: #f7b955; --on-accent: #1a1205;
    --ok: #3dd68c; --warn: #ffb547; --err: #ff6b6b; --info: #6cb4ff;
    --ring: rgba(245,165,36,0.55);
    --font: 'Geist', 'Segoe UI Variable Text', 'Segoe UI', Roboto, system-ui, sans-serif;
    --mono: ui-monospace, 'Cascadia Mono', Consolas, monospace;
    --ease-out: cubic-bezier(0.23, 1, 0.32, 1);
  }
`;

/**
 * Shared by the setup page and the linked start-page chooser so both wear the same tokens.
 * Filled buttons are saffron with dark text (--on-accent on --accent is about 9:1, above WCAG AA's
 * 4.5:1), so no white-on-colour pair is left to check.
 */
const SETUP_CSS = `${GATEWAY_TOKENS_CSS}
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; font-family: var(--font);
    background: var(--bg); color: var(--text); display: grid; place-items: center; padding: 1.5rem 1rem; }
  main { width: 100%; max-width: 440px; }
  .card { background: var(--surface); border: 1px solid var(--border); border-radius: 16px; padding: 2rem 1.5rem;
    box-shadow: 0 24px 48px -16px rgba(0,0,0,.6); text-align: center; animation: in 260ms var(--ease-out); }
  @keyframes in { from { opacity: 0; transform: translateY(6px); } }
  h1 { margin: 0 0 1.25rem; font-size: 1.5rem; line-height: 1.25; overflow-wrap: anywhere; }
  .state-revoked h1 { color: var(--err); }
  .state-linked h1 { color: var(--ok); }
  input { width: 100%; min-height: 48px; font: 700 1.9rem var(--mono); letter-spacing: .18em;
    text-align: center; text-transform: uppercase; padding: .8rem .5rem; border-radius: 12px;
    border: 1px solid var(--border-strong); background: var(--raised); color: var(--text); }
  input:focus-visible, button:focus-visible { outline: 3px solid var(--ring); outline-offset: 2px; }
  button { width: 100%; min-height: 48px; margin-top: 1rem; padding: .9rem; border: 0; border-radius: 12px; font: inherit; font-weight: 700;
    font-size: 1.05rem; color: var(--on-accent); background: var(--accent); cursor: pointer;
    transition: transform 120ms var(--ease-out), background-color 120ms var(--ease-out); }
  @media (hover: hover) and (pointer: fine) { button:hover:not(:disabled) { background: var(--accent-hover); } }
  button:active:not(:disabled) { transform: scale(.97); }
  button:disabled { opacity: .55; cursor: default; }
  .hint { margin: 1rem 0 0; font-size: .9rem; color: var(--text-2); }
  .hint b { font: 700 1.05rem var(--mono); letter-spacing: .12em; color: var(--text); }
  .msg { margin: 1rem 0 0; font-size: .95rem; }
  .msg.err { color: var(--err); }
  .msg.ok { color: var(--ok); }
  .msg:empty, [hidden] { display: none !important; }
  /* The claim code: the gateway shows it, the owner types it into Upravljanje lokalom. It has to be
     readable from 2 m away on a till, so it is huge; the space in "XXXX XXXX" lets it wrap on a phone. */
  .claim-code { margin: 0; font: 800 clamp(3.5rem, 11vw, 4rem)/1.1 ui-monospace, "Cascadia Mono", Consolas, monospace;
    letter-spacing: .08em; color: var(--text); overflow-wrap: anywhere; user-select: all; }
  .claim-code.pending { font-size: 1.6rem; letter-spacing: 0; font-weight: 700; color: var(--muted); animation: pulse 1.6s ease-in-out infinite; }
  @keyframes pulse { 50% { opacity: .45; } }
  .claim-left { margin: .75rem 0 0; font-size: 1.1rem; font-weight: 600; color: var(--accent-text); }
  .claim-how { margin: 1.25rem 0 0; font-size: 1.1rem; line-height: 1.45; color: var(--text); }
  details.manual { margin-top: 1.75rem; padding-top: 1.25rem; border-top: 1px solid var(--border); text-align: center; }
  details.manual summary { display: inline-block; cursor: pointer; padding: .5rem .75rem; border-radius: 10px;
    font-size: .95rem; font-weight: 600; color: var(--text-2); }
  details.manual summary { list-style: none; }
  details.manual summary::-webkit-details-marker { display: none; }
  /* A small chevron so the folded form still reads as something that opens. */
  details.manual summary::after { content: ""; display: inline-block; width: .45em; height: .45em; margin-left: .55em;
    border: solid currentColor; border-width: 0 2px 2px 0; transform: translateY(-.12em) rotate(45deg);
    transition: transform 160ms var(--ease-out); }
  details.manual[open] summary::after { transform: translateY(.08em) rotate(-135deg); }
  details.manual summary:hover { color: var(--text); }
  details.manual summary:focus-visible { outline: 3px solid var(--ring); outline-offset: 2px; }
  details.manual[open] summary { margin-bottom: .75rem; }
  @media (prefers-reduced-motion: reduce) { .card { animation: none; } button:active:not(:disabled) { transform: none; }
    .claim-code.pending { animation: none; } details.manual summary::after { transition: none; } }
${BACK_TO_TOP_CSS}`;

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
    <section id="claim" hidden aria-label="Kod ovog gateway-a">
      <p id="claim-code" class="claim-code pending" aria-live="polite">Pravim kod…</p>
      <p id="claim-left" class="claim-left"></p>
      <p class="claim-how">Na računaru ili telefonu otvorite <b>Upravljanje lokalom → Povezivanje restorana</b> i upišite ovaj kod.</p>
    </section>
    <details id="manual" class="manual" hidden>
      <summary>Imate kod iz Upravljanja lokalom?</summary>
      <form id="form" autocomplete="off">
        <input id="kod" type="text" maxlength="9" inputmode="text" autocomplete="off" autocapitalize="characters"
          spellcheck="false" aria-label="Kod" placeholder="XXXX XXXX" />
        <button id="send" type="submit" disabled>Poveži</button>
      </form>
    </details>
    <p id="fingerprint" class="hint" hidden>Oznaka gateway-a: <b id="fp"></b></p>
    <p id="msg" class="msg" role="status"></p>
  </div>
</main>
${BACK_TO_TOP_HTML}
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
    border-radius: 16px; font-size: 1.6rem; font-weight: 800; text-decoration: none; color: var(--on-accent);
    background: var(--accent); transition: transform 120ms var(--ease-out), background-color 120ms var(--ease-out); }
  @media (hover: hover) and (pointer: fine) { .choice:hover { background: var(--accent-hover); } }
  .choice:active { transform: scale(.97); }
  .choice:focus-visible { outline: 3px solid var(--text); outline-offset: 3px; }
  footer { margin-top: 1.5rem; font-size: .95rem; color: var(--text-2); overflow-wrap: anywhere; }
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
${BACK_TO_TOP_HTML}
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
// The countdown under the claim code. The server's expiry is an ISO time; a missing or unreadable one
// counts as already run out, so the page never promises minutes it does not know.
function minutesLeft(expiresAtIso, nowMs) {
  var at = expiresAtIso ? Date.parse(expiresAtIso) : NaN;
  if (isNaN(at)) return 0;
  var left = Math.ceil((at - nowMs) / 60000);
  return left > 0 ? left : 0;
}
// How often the page asks the status while unlinked, and whether it should ask right now: not once
// linked (the loop is over), and not while a typed code is being sent (that path waits on its own).
var POLL_MS = 5000;
function shouldPoll(lastState, busy) {
  return lastState !== 'linked' && !busy;
}
function describeClaimLeft(expiresAtIso, nowMs) {
  var n = minutesLeft(expiresAtIso, nowMs);
  return n > 0 ? 'Važi još ' + n + ' min' : 'Kod je istekao. Pravim novi…';
}
// The code's deadline on THIS browser's clock: the time left that the gateway reports, counted from
// when the answer arrived. A phone or till whose clock is off the gateway's would otherwise show the
// wrong minutes. An older gateway that sends no remaining time falls back to its absolute time.
function claimDeadline(s, receivedAtMs) {
  var left = s && s.claimExpiresInMs;
  if (typeof left === 'number' && isFinite(left) && left >= 0) {
    return new Date(receivedAtMs + left).toISOString();
  }
  return (s && s.claimExpiresAt) || null;
}
// The heading while not linked. relink: the stored credential cannot be opened on this machine, so
// the gateway is honestly not connected and needs a new code.
function unlinkedTitle(state) {
  if (state === 'revoked') return 'Odvezan';
  if (state === 'relink') return 'Gateway treba ponovo povezati. Unesite novi kod iz Upravljanja lokalom.';
  return 'Povežite gateway sa lokalom';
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
  var card = $('card'), title = $('title'), manual = $('manual'), input = $('kod'), send = $('send');
  var claimBox = $('claim'), claimCode = $('claim-code'), claimLeft = $('claim-left');
  var claimExpiresAt = null, lastState = null;
  var fpBox = $('fingerprint'), fp = $('fp'), msg = $('msg');
  var busy = false;
${SETUP_HELPERS_JS}

  // Writes only when the text changed: title and claim code are aria-live, and a rewrite of the same
  // words every 5 s would make a screen reader read them out again.
  function setText(el, text) { if (el.textContent !== text) el.textContent = text; }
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

  // Shows the gateway's own claim code, or "Pravim kod…" while the first one is still being made.
  function renderClaim(s) {
    var code = s.state !== 'linked' ? clean(s.claimCode) : '';
    claimBox.hidden = s.state === 'linked';
    if (code.length === 8) {
      setText(claimCode, show(clean(s.claimCode)));
      claimCode.className = 'claim-code';
      claimExpiresAt = claimDeadline(s, Date.now());
      setText(claimLeft, describeClaimLeft(claimExpiresAt, Date.now()));
    } else {
      setText(claimCode, 'Pravim kod…');
      claimCode.className = 'claim-code pending';
      claimExpiresAt = null;
      setText(claimLeft, '');
    }
  }

  function render(s) {
    lastState = s.state;
    renderClaim(s);
    card.className = 'card state-' + s.state;
    if (s.state === 'linked') {
      var where = s.restaurantName ? 'Povezan sa: ' + s.restaurantName + (s.locationName ? ' — ' + s.locationName : '') : 'Povezan';
      setText(title, where);
      manual.hidden = true;
    } else {
      setText(title, unlinkedTitle(s.state));
      manual.hidden = false;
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
      loadStatus().catch(function () { manual.hidden = false; manual.open = true; title.textContent = 'Unesite kod'; });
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
        manual.hidden = true;
        claimBox.hidden = true;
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
  $('form').addEventListener('submit', function (e) { e.preventDefault(); submit(); });

  // The wizard opens this page as /#kod=XXXXXXXX. The fragment never reaches a server or a log;
  // it is read once, removed from the address bar, and submitted without a click.
  var fromWizard = (function () {
    var p = new URLSearchParams(location.hash.slice(1));
    var code = clean(p.get('kod'));
    if (location.hash) history.replaceState(null, '', location.pathname);
    return code;
  })();

  // While unlinked the page asks again every 5 s: a code that ran out is replaced, and a claim made
  // from Upravljanje lokalom shows up as "Povezan sa" once the gateway is back from its restart.
  // It stays quiet while a typed code is being sent (that path has its own wait), and a failed ask
  // changes nothing: the gateway is probably restarting.
  // A chained timeout, not an interval: the next ask is scheduled only after the last one has
  // answered, so a slow gateway never gets overlapping asks. The loop ends once the page is linked.
  function pollLater() {
    if (lastState === 'linked') return;
    setTimeout(function () {
      if (lastState === 'linked') return;
      if (!shouldPoll(lastState, busy)) { pollLater(); return; }
      loadStatus().catch(function () {}).then(pollLater);
    }, POLL_MS);
  }
  pollLater();
  // The countdown moves on its own between polls, and stops with the page being linked.
  var countdownTimer = setInterval(function () {
    if (lastState === 'linked') { clearInterval(countdownTimer); return; }
    if (claimExpiresAt) setText(claimLeft, describeClaimLeft(claimExpiresAt, Date.now()));
  }, 15000);

  loadStatus().then(function (s) {
    if (s.state !== 'linked' && fromWizard.length === 8) {
      manual.open = true;
      input.value = show(fromWizard);
      send.disabled = false;
      submit();
    }
  }).catch(function () { title.textContent = 'Gateway nije odgovorio.'; });
})();`;
