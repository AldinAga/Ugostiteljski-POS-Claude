/**
 * Serbian texts for the reason the server gives for a licence refusal. One table, one place.
 * The cause is never guessed: only the server's own reason picks a text, anything else is 'unknown'.
 * No contact details are invented, the instruction stays generic.
 */
export type LicenceReason = 'expired' | 'suspended' | 'revoked' | 'cancelled' | 'unknown';

const TAIL = ' Obratite se podršci ili agenciji koja vam održava sistem.';

export const REASON_TEXTS: Record<LicenceReason, { title: string; body: string }> = {
  expired: {
    title: 'Licenca je istekla',
    body:
      'Izmene su zaključane dok se licenca ne obnovi. Izveštaji i računi koje ste već učitali ostaju vidljivi.' +
      TAIL,
  },
  suspended: {
    title: 'Licenca je suspendovana',
    body: 'Sve je zaključano, i izmene i pregled podataka, dok se suspenzija ne ukloni.' + TAIL,
  },
  revoked: {
    title: 'Licenca je opozvana',
    body: 'Sve je zaključano, i izmene i pregled podataka.' + TAIL,
  },
  cancelled: {
    title: 'Pretplata je otkazana',
    body: 'Sve je zaključano, i izmene i pregled podataka, dok se pretplata ne obnovi.' + TAIL,
  },
  unknown: {
    title: 'Licenca nije aktivna, razlog se ne može potvrditi',
    body: 'Izmene su zaključane dok se licenca ne potvrdi.' + TAIL,
  },
};

/** Exact server strings only (case and spaces tolerated); everything else, including non-strings, is unknown. */
export function normalizeReason(raw: unknown): LicenceReason {
  if (typeof raw !== 'string') return 'unknown';
  const r = raw.trim().toLowerCase();
  return r === 'expired' || r === 'suspended' || r === 'revoked' || r === 'cancelled'
    ? r
    : 'unknown';
}
