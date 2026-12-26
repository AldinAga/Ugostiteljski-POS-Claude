import { describe, expect, it } from 'vitest';
import { capabilitiesFor } from '@/lib/licenceCapabilities';
import type { LicenceStatus } from '@/types/licence';

const st = (state: string, reason: string | null = null) =>
  ({ state, reason }) as unknown as LicenceStatus;
const lines = (s: LicenceStatus) =>
  capabilitiesFor(s).map((c) => `${c.works ? 'DA' : 'NE'} ${c.text}`);

const TILL =
  'DA Pregled i naplata već otvorenih računa na kasi (gotovina samo ako je smena već otvorena).';
// The locked gateway refuses to open or close a shift, so this must read "NE" (owner decision).
const SHIFT = 'NE Otvaranje i zatvaranje smene na kasi.';
const MENU = 'DA Pregled jelovnika, stolova i lokacija, uključujući QR meni za goste.';
const KDS_OK = 'DA Prikaz i označavanje stavki u kuhinji.';
const KDS_NO = 'NE Kuhinja i prikaz porudžbina u kuhinji.';
const NEW = 'NE Nove porudžbine i dodavanje stavki.';
const EDIT = 'NE Izmene jelovnika, cena i podešavanja.';
const REPORTS = 'NE Izveštaji, analitika, magacin i osoblje.';
const ALL = 'DA Kasa, kuhinja i administracija rade u okviru uključenih modula i limita.';

describe('capabilitiesFor (state to items)', () => {
  it.each([
    ['VALID', null, [ALL]],
    ['GRACE', null, [ALL]],
    ['EXPIRED', 'expired', [TILL, SHIFT, KDS_OK, MENU, NEW, EDIT, REPORTS]],
    ['EXPIRED', 'suspended', [TILL, SHIFT, KDS_NO, NEW, EDIT, REPORTS]],
    ['EXPIRED', 'revoked', [TILL, SHIFT, KDS_NO, NEW, EDIT, REPORTS]],
    ['EXPIRED', 'cancelled', [TILL, SHIFT, KDS_NO, NEW, EDIT, REPORTS]],
    ['EXPIRED', 'unknown', [TILL, SHIFT, KDS_NO, NEW, EDIT, REPORTS]],
    ['EXPIRED', 'nesto-novo', [TILL, SHIFT, KDS_NO, NEW, EDIT, REPORTS]],
    ['NONE', null, [NEW, EDIT, REPORTS]],
  ])('%s / %s', (state, reason, expected) => {
    expect(lines(st(state, reason))).toEqual(expected);
  });

  it('an unrecognised state promises nothing', () => {
    expect(lines(st('WEIRD'))).toEqual([NEW, EDIT, REPORTS]);
  });
});
