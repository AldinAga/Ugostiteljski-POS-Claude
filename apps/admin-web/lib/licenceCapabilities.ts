import { isBlocked } from '@/lib/licence';
import type { LicenceStatus } from '@/types/licence';

export interface Capability {
  works: boolean;
  text: string;
}

/*
 * What the server lets through per licence state. Only facts proven in the cloud-api guard:
 * licence.guard.ts:66-76 (NONE), :77-95 (EXPIRED), :96-97 (VALID/GRACE pass through).
 * Every @AllowLapsedLicence route was listed (grep over the controllers): orders list, open
 * bill, finish and close (order.controller.ts:68-70,85-87,166-169,296-298); payments pay, list,
 * open/close/reconcile a cash session, its movements list and summary
 * (payment.controller.ts:51-64,90-92,121-125,137-139,163-166,184-186,221-223,250-252,302-304);
 * kitchen stations, board, expo, items, bump (kds.controller.ts:91-92,128-129,143-144,160-161,
 * 176-177); menu reads (catalog.controller.ts:89-90,107-109,192-194,247-248,330-331, and
 * guest-requests/guest-order-status reads for the QR menu); areas, locations, tables reads
 * (tenant/*.controller.ts). A genuine expiry is the only case where guests may read the menu.
 * Anything else has no marker, so the guard refuses it (licence.guard.ts:77-95): new orders,
 * items, send, void, cancel, discount, tip, recall, edits, reports, analytics, stock, staff.
 * NONE with a parent status the client cannot see is left out on purpose.
 */
const ALL_WORKS: Capability[] = [
  // Modules only: the licence limits are reported by the server but never enforced by it.
  { works: true, text: 'Kasa, kuhinja i administracija rade u okviru modula iz licence.' },
];

// The server route is @AllowLapsedLicence, but the locked gateway refuses to open or close a shift
// (owner decision 2026-12-23), so the user cannot do it and the text must not promise it.
// Same meaning as on the till: without a shift opened earlier, cash is refused and only card works.
const TILL_OPEN =
  'Pregled i naplata već otvorenih računa na kasi (gotovina samo ako je smena već otvorena).';
const SHIFT_LOCKED = 'Otvaranje i zatvaranje smene na kasi.';

const EXPIRED_GENUINE: Capability[] = [
  { works: true, text: TILL_OPEN },
  { works: false, text: SHIFT_LOCKED },
  { works: true, text: 'Prikaz i označavanje stavki u kuhinji.' },
  { works: true, text: 'Pregled jelovnika, stolova i lokacija, uključujući QR meni za goste.' },
  { works: false, text: 'Nove porudžbine i dodavanje stavki.' },
  { works: false, text: 'Izmene jelovnika, cena i podešavanja.' },
  { works: false, text: 'Izveštaji, analitika, magacin i osoblje.' },
];

const BLOCKED: Capability[] = [
  { works: true, text: TILL_OPEN },
  { works: false, text: SHIFT_LOCKED },
  { works: false, text: 'Kuhinja i prikaz porudžbina u kuhinji.' },
  { works: false, text: 'Nove porudžbine i dodavanje stavki.' },
  { works: false, text: 'Izmene jelovnika, cena i podešavanja.' },
  { works: false, text: 'Izveštaji, analitika, magacin i osoblje.' },
];

// shortcut: NONE may be a cancelled subscription (till open) or never licensed (all locked);
// the client cannot tell them apart, so only what is locked in both cases is listed.
const NONE: Capability[] = [
  { works: false, text: 'Nove porudžbine i dodavanje stavki.' },
  { works: false, text: 'Izmene jelovnika, cena i podešavanja.' },
  { works: false, text: 'Izveštaji, analitika, magacin i osoblje.' },
];

export function capabilitiesFor(status: LicenceStatus): Capability[] {
  switch (status.state) {
    case 'VALID':
    case 'GRACE':
      return ALL_WORKS;
    case 'NONE':
      return NONE;
    case 'EXPIRED':
      return isBlocked(status.state, status.reason) ? BLOCKED : EXPIRED_GENUINE;
    default:
      return NONE;
  }
}

const lower = (t: string) => t.charAt(0).toLowerCase() + t.slice(1).replace(/\.$/, '');

/**
 * What stays after the grace period ends, from the same list as "Šta radi, a šta ne". After a
 * genuine expiry only the @AllowLapsedLicence routes work; every other route is refused
 * (licence.guard.ts:77-95), so the locked part is "everything else", with the list as examples.
 */
export function lockedAfterGraceText(): string {
  const works = EXPIRED_GENUINE.filter((c) => c.works).map((c) => lower(c.text));
  const locked = EXPIRED_GENUINE.filter((c) => !c.works).map((c) => lower(c.text));
  return `Kad prelazni rok istekne, radi samo: ${works.join('; ')}. Sve ostalo je zaključano, među ostalim: ${locked.join('; ')}.`;
}
