/**
 * The "Nazad na vrh" button shared by every page the gateway renders (setup, chooser, /admin).
 * One source for the markup, the CSS and the script, so the three pages cannot drift apart.
 *
 * The CSS relies on the tokens of GATEWAY_TOKENS_CSS (setup-page.ts), which every page includes.
 * The script is served as /to-top.js because helmet's CSP (script-src 'self') blocks inline
 * scripts. It is embedded in a template literal: no backticks, template placeholders or
 * backslashes in it.
 */

/** The arrow is decorative; the accessible name is the plain Serbian label. */
export const BACK_TO_TOP_HTML =
  '<button id="to-top" class="to-top" type="button" aria-label="Nazad na vrh"><span aria-hidden="true">↑</span> Nazad na vrh</button>' +
  '\n<script src="/to-top.js"></script>';

/**
 * Fixed bottom right, clear of the home indicator and rounded corners via the safe-area insets
 * (the plain 1rem line is the fallback for WebViews without max()/env()). Hidden until
 * /to-top.js adds .show after one screen of scroll. The :hover rule out-ranks the pages'
 * generic `button:hover:not(:disabled)` so the button keeps its own look.
 */
export const BACK_TO_TOP_CSS = `
  .to-top { position: fixed; right: 1rem; bottom: 1rem;
    right: max(1rem, env(safe-area-inset-right)); bottom: max(1rem, env(safe-area-inset-bottom));
    z-index: 30; width: auto; min-width: 48px; min-height: 48px; margin: 0; padding: .6rem 1rem; border-radius: 999px;
    border: 1px solid var(--border-strong); background: var(--raised); color: var(--text); font: inherit; font-weight: 600;
    font-size: .95rem; cursor: pointer; box-shadow: 0 8px 24px -8px rgba(0,0,0,.7);
    opacity: 0; transform: translateY(8px); pointer-events: none; visibility: hidden;
    transition: opacity 160ms var(--ease-out), transform 160ms var(--ease-out), visibility 0s linear 160ms; }
  .to-top.show { opacity: 1; transform: none; pointer-events: auto; visibility: visible; transition-delay: 0s; }
  .to-top:focus-visible { outline: 3px solid var(--ring); outline-offset: 2px; }
  .to-top:active:not(:disabled) { transform: scale(.97); }
  @media (hover: hover) and (pointer: fine) { .to-top:hover:not(:disabled) { background: var(--border); } }
  @media (prefers-reduced-motion: reduce) {
    .to-top, .to-top.show, .to-top:active:not(:disabled) { transition: none; transform: none; }
  }
`;

/** Shows the button once the page is scrolled past one screen; smooth scroll unless reduced motion. */
export const BACK_TO_TOP_JS = `(function () {
  var toTop = document.getElementById('to-top');
  if (!toTop) return;
  var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  function sync() {
    toTop.classList.toggle('show', window.scrollY > window.innerHeight);
  }
  window.addEventListener('scroll', sync, { passive: true });
  window.addEventListener('resize', sync);
  toTop.addEventListener('click', function () {
    window.scrollTo({ top: 0, behavior: reduceMotion.matches ? 'auto' : 'smooth' });
  });
  sync();
})();`;
