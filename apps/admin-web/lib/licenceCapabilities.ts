import { isBlocked } from '@/lib/licence';
import type { LicenceStatus } from '@/types/licence';

export interface Capability {
  works: boolean;
  text: string;
}

/*
 * What the server lets through per licence state. Only facts proven in the cloud-api guard:
 * licence.guard.ts:66-76 (NONE), :77-95 (EXPIRED), :96-97 (VALID/GRACE pass through).
 * Route markers: orders order.controller.ts:68-70,85-87,296-298 (list, open bill, close);
 * payments payment.controller.ts:62-64 (pay) and cash sessions; catalog.controller.ts:107-109,
 * 192-194 (categories, products read); kds.controller.ts:128-129,176-177 (board, bump).
 * Anything not proven is left out on purpose (reports, other admin reads, NONE with a parent
 * status the client cannot see).
 */
const ALL_WORKS: Capability[] = [
  { works: true, text: 'Kasa, kuhinja i administracija rade u okviru uključenih modula i limita.' },
];

const EXPIRED_GENUINE: Capability[] = [
  { works: true, text: 'Pregled i naplata već otvorenih računa na kasi.' },
  { works: true, text: 'Prikaz i označavanje stavki u kuhinji.' },
  { works: false, text: 'Nove porudžbine i dodavanje stavki.' },
  { works: false, text: 'Izmene jelovnika, cena i podešavanja.' },
  { works: false, text: 'Izveštaji, analitika, magacin i osoblje.' },
];

const BLOCKED: Capability[] = [
  { works: true, text: 'Pregled i naplata već otvorenih računa na kasi.' },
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
