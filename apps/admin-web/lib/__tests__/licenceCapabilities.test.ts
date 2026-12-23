import { describe, expect, it } from 'vitest';
import { capabilitiesFor } from '@/lib/licenceCapabilities';
import type { LicenceStatus } from '@/types/licence';

const st = (state: string, reason: string | null = null) =>
  ({ state, reason }) as unknown as LicenceStatus;
const lines = (s: LicenceStatus) =>
  capabilitiesFor(s).map((c) => `${c.works ? 'DA' : 'NE'} ${c.text}`);

const TILL = 'DA Pregled i naplata već otvorenih računa na kasi.';
const KDS_OK = 'DA Prikaz i označavanje stavki u kuhinji.';
const KDS_NO = 'NE Kuhinja i prikaz porudžbina u kuhinji.';
const NEW = 'NE Nove porudžbine i dodavanje stavki.';
const EDIT = 'NE Izmene jelovnika, cena i podešavanja.';
const ALL = 'DA Kasa, kuhinja i administracija rade u okviru uključenih modula i limita.';

describe('capabilitiesFor (state to items)', () => {
  it.each([
    ['VALID', null, [ALL]],
    ['GRACE', null, [ALL]],
    ['EXPIRED', 'expired', [TILL, KDS_OK, NEW, EDIT]],
    ['EXPIRED', 'suspended', [TILL, KDS_NO, NEW, EDIT]],
    ['EXPIRED', 'revoked', [TILL, KDS_NO, NEW, EDIT]],
    ['EXPIRED', 'cancelled', [TILL, KDS_NO, NEW, EDIT]],
    ['EXPIRED', 'unknown', [TILL, KDS_NO, NEW, EDIT]],
    ['EXPIRED', 'nesto-novo', [TILL, KDS_NO, NEW, EDIT]],
    ['NONE', null, [NEW, EDIT]],
  ])('%s / %s', (state, reason, expected) => {
    expect(lines(st(state, reason))).toEqual(expected);
  });

  it('an unrecognised state promises nothing', () => {
    expect(lines(st('WEIRD'))).toEqual([NEW, EDIT]);
  });
});
