import type { ReceiptKind } from '@/services/fiscal';

// The kind a bill was closed with ('training' | 'non_fiscal') is only in the answer to the closing
// payment. If the terminal is reloaded before the receipt step, that answer is gone, and the screen
// would try to fiscalize a bill the gateway closed without a fiscal document (409) and print an
// unlabelled slip. So the till keeps the kind per order, on this device, for the next visit.
const KEY = 'pos.closedReceiptKinds';
const KEEP = 50;

type Stored = Record<string, 'training' | 'non_fiscal'>;

function load(): Stored {
  try {
    const raw = window.localStorage.getItem(KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    return parsed && typeof parsed === 'object' ? (parsed as Stored) : {};
  } catch {
    return {};
  }
}

export function rememberClosedKind(orderId: string, kind: ReceiptKind | null): void {
  if (kind !== 'training' && kind !== 'non_fiscal') return;
  try {
    const all = load();
    delete all[orderId]; // re-insert last, so the oldest entries are the ones trimmed
    all[orderId] = kind;
    const ids = Object.keys(all);
    for (const id of ids.slice(0, Math.max(0, ids.length - KEEP))) delete all[id];
    window.localStorage.setItem(KEY, JSON.stringify(all));
  } catch {
    // Storage full or blocked: the 409 handling on the issuance call still catches the case.
  }
}

export function readClosedKind(orderId: string): ReceiptKind | null {
  const kind = load()[orderId];
  return kind === 'training' || kind === 'non_fiscal' ? kind : null;
}
