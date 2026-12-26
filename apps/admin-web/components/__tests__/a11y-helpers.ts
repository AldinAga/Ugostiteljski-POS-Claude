/** @author Ald1n <https://ald1n.com> */
// Browser-free a11y checks shared by the key-screen tests (jsdom has no layout or computed colours,
// so contrast and target size are covered by e2e/tests/key-screens-a11y.spec.ts).

const text = (el: Element | null) => el?.textContent?.replace(/\s+/g, ' ').trim() ?? '';

/** Simplified accessible name: aria-labelledby, aria-label, label[for] / wrapping label, content, title. */
export function nameOf(el: Element): string {
  const by = el.getAttribute('aria-labelledby');
  if (by) {
    return by
      .split(/\s+/)
      .map((id) => text(el.ownerDocument.getElementById(id)))
      .join(' ')
      .trim();
  }
  const aria = el.getAttribute('aria-label')?.trim();
  if (aria) return aria;
  const id = el.getAttribute('id');
  const forLabel = id
    ? (Array.from(el.ownerDocument.querySelectorAll('label')).find(
        (l) => l.getAttribute('for') === id
      ) ?? null)
    : null;
  const label = forLabel ?? el.closest('label');
  if (label) return text(label);
  if (el.tagName === 'BUTTON' || el.tagName === 'A') return text(el);
  return el.getAttribute('title')?.trim() ?? '';
}

/** Names of the controls (and progressbars) in `root` that have no accessible name. */
export function unnamedControls(root: Element): string[] {
  return Array.from(
    root.querySelectorAll(
      'input:not([type=hidden]), select, textarea, button, a[href], [role=progressbar]'
    )
  )
    .filter((el) => !nameOf(el))
    .map((el) => el.outerHTML.slice(0, 80));
}

export function duplicateIds(root: Element): string[] {
  const seen = new Set<string>();
  const dup = new Set<string>();
  root.querySelectorAll('[id]').forEach((el) => {
    if (seen.has(el.id)) dup.add(el.id);
    seen.add(el.id);
  });
  return [...dup];
}

/** aria-labelledby / aria-describedby ids that point nowhere. */
export function danglingRefs(root: Element): string[] {
  const out: string[] = [];
  root.querySelectorAll('[aria-labelledby], [aria-describedby]').forEach((el) => {
    for (const attr of ['aria-labelledby', 'aria-describedby']) {
      for (const id of (el.getAttribute(attr) ?? '').split(/\s+/).filter(Boolean)) {
        if (!el.ownerDocument.getElementById(id)) out.push(`${attr}=${id}`);
      }
    }
  });
  return out;
}

/** Light-only text colours (gray-400..600 and the status colours) that have no dark: partner. */
export function textWithoutDarkVariant(root: Element): string[] {
  const light = /(^|\s)text-(gray-[4-6]00|red-[5-7]00|amber-[5-7]00|green-[5-7]00)(\s|$)/;
  return Array.from(root.querySelectorAll('[class]'))
    .filter((el) => {
      const cls = el.getAttribute('class') ?? '';
      return light.test(cls) && !/(^|\s)dark:text-/.test(cls);
    })
    .map((el) => `${el.tagName} ${el.getAttribute('class')}`);
}
