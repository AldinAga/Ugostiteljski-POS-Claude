import type { AdvanceDraft } from './AdvanceDialog';

const KEY_PREFIX = 'pos.fiscal.advanceDraft.';

/**
 * An advance whose outcome is unknown must keep its key even when the cashier leaves the screen,
 * reloads or is signed out: sending the same key again is answered with the same document, a new
 * key could issue a second advance. localStorage, one slot PER LOCATION (a till can be moved and
 * a key must never be sent for another location), and written BEFORE the request leaves, so a
 * reload while it is in flight keeps it too. No location, no draft: both functions are inert then.
 */
export function readAdvanceDraft(locationId: string | null): AdvanceDraft | null {
  if (!locationId) return null;
  try {
    const raw = localStorage.getItem(KEY_PREFIX + locationId);
    if (!raw) return null;
    const stored = JSON.parse(raw) as Partial<AdvanceDraft> | null;
    if (
      !stored ||
      typeof stored.key !== 'string' ||
      typeof stored.amountText !== 'string' ||
      (stored.paymentType !== 'Cash' && stored.paymentType !== 'Card')
    ) {
      return null;
    }
    return { key: stored.key, amountText: stored.amountText, paymentType: stored.paymentType };
  } catch {
    return null;
  }
}

export function writeAdvanceDraft(locationId: string | null, draft: AdvanceDraft | null): void {
  if (!locationId) return;
  try {
    if (!draft) localStorage.removeItem(KEY_PREFIX + locationId);
    else localStorage.setItem(KEY_PREFIX + locationId, JSON.stringify(draft));
  } catch {
    // Storage unavailable (private mode, quota): the in-memory draft still covers this visit.
  }
}
