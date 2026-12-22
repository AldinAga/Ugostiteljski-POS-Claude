import type { AdvanceDraft } from './AdvanceDialog';

const STORAGE_KEY = 'pos.fiscal.advanceDraft';

interface Stored extends AdvanceDraft {
  locationId: string | null;
}

/**
 * An advance whose outcome is unknown must keep its key even when the cashier leaves the screen
 * or reloads: sending the same key again is answered with the same document, a new key could issue
 * a second advance. sessionStorage (this tab only) is enough: it survives navigation and reload and
 * is gone with the tab, where the list is re-read anyway.
 */
export function readAdvanceDraft(locationId: string | null): AdvanceDraft | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const stored = JSON.parse(raw) as Partial<Stored> | null;
    if (
      !stored ||
      stored.locationId !== locationId ||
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
  try {
    if (!draft) sessionStorage.removeItem(STORAGE_KEY);
    else sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ ...draft, locationId }));
  } catch {
    // Storage unavailable (private mode, quota): the in-memory draft still covers this visit.
  }
}
