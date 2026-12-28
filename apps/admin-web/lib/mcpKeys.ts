import type { McpKey, McpKeyScope } from '@/types/mcpKeys';

export type McpKeyStatus = 'active' | 'expired' | 'revoked';

/** Revoked wins over expired: an owner who revoked a key wants to see that, not "expired". */
export function mcpKeyStatus(
  key: Pick<McpKey, 'revokedAt' | 'expiresAt'>,
  now: Date
): McpKeyStatus {
  if (key.revokedAt) return 'revoked';
  return new Date(key.expiresAt).getTime() <= now.getTime() ? 'expired' : 'active';
}

export const STATUS_LABEL: Record<McpKeyStatus, string> = {
  active: 'Aktivan',
  expired: 'Istekao',
  revoked: 'Opozvan',
};

export const SCOPE_LABEL: Record<McpKeyScope, string> = {
  read: 'Samo čitanje',
  write: 'Čitanje i izmene',
};

/** What each scope allows, shown next to the choice. Kept short on purpose. */
export const SCOPE_COPY: Record<McpKeyScope, string> = {
  read: 'Može da pregleda podatke restorana, bez ikakve izmene.',
  write:
    'Može i da menja: meni, cene, stolove, magacin i raspored, i da šalje porudžbine u kuhinju. Može da deaktivira zaposlene koji nisu vlasnik (briše im PIN, a ključ ga ne može vratiti) i da gasi sporedne module. Biraj samo ako je zaista potrebno.',
};

/** Holds for both scopes (owner decision, enforced by the API since #583): a key never touches money. */
export const KEY_NEVER_COPY =
  'Nijedan ključ ne sme da daje popust, dodaje stavke na otvoren račun, zatvara račun ni da gasi module novca (meni i cene, porudžbine, plaćanja, kasa, računi, pretplata, fiskalizacija i evidencija). To radi samo osoba.';

export const EXPIRY_DAYS_DEFAULT = 90;
export const EXPIRY_DAYS_MAX = 365;

/** Whole days within 1..365, or null when the field is empty or not a valid number. */
export function parseExpiryDays(raw: string): number | null {
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return null;
  const n = Number(text);
  return n >= 1 && n <= EXPIRY_DAYS_MAX ? n : null;
}

const DATE_FORMAT = new Intl.DateTimeFormat('sr-Latn-RS', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

/** "—" for a missing value, the readable date and time otherwise. Never throws on a bad string. */
export function formatKeyDate(value: string | null | undefined): string {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '—' : DATE_FORMAT.format(d);
}
