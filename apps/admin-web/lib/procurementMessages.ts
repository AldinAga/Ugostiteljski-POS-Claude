export const RECEIVABLE_STATUSES = ['submitted', 'partially_received'];

export const RECEIPT_STATUS: Record<string, string> = {
  draft: 'Nacrt',
  received: 'Primljeno',
  posted: 'Proknjiženo',
  cancelled: 'Otkazano',
};

/** Maps an API error to Serbian copy; 409 means the order is no longer in a receivable state. */
export function procurementErrorMessage(err: unknown, fallback: string): string {
  const status = (err as { status?: number } | null)?.status;
  if (status === 409) return 'Narudžbenica više nije u stanju koje dozvoljava prijem.';
  if (status === 404) return 'Narudžbenica nije pronađena.';
  return err instanceof Error && err.message ? err.message : fallback;
}
