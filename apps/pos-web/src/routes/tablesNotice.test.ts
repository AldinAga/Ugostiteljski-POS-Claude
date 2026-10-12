import { describe, expect, it } from 'vitest';
import { tablesNotice } from './tablesNotice';

const base = {
  isLoading: false,
  loaded: false,
  tableCount: 0,
  visibleCount: 0,
  tablesError: null,
  locationError: null,
};

// The demo POS once showed a blank "Izbor stola": GET /locations was refused, the
// cart store kept that error, and TablesPage rendered nothing at all. Every state
// of this screen must now say something.
describe('tablesNotice', () => {
  it('surfaces a location failure as an error, never a blank screen', () => {
    expect(tablesNotice({ ...base, locationError: 'Nemate dozvolu.' })).toEqual({
      kind: 'error',
      text: 'Nemate dozvolu.',
    });
  });

  it('prefers the tables error when the location resolved', () => {
    expect(tablesNotice({ ...base, tablesError: 'Neuspešno učitavanje stolova.' })).toEqual({
      kind: 'error',
      text: 'Neuspešno učitavanje stolova.',
    });
  });

  it('shows loading until the first load finishes', () => {
    expect(tablesNotice({ ...base, isLoading: true })?.kind).toBe('loading');
    // Not loading, not loaded, no error: resolution still in flight.
    expect(tablesNotice(base)?.kind).toBe('loading');
  });

  it('gives a venue-wide empty state when the location has no tables', () => {
    expect(tablesNotice({ ...base, loaded: true })).toEqual({
      kind: 'empty',
      text: 'Ovaj objekat još nema stolova. Dodajte ih u Upravljanju lokalom.',
    });
  });

  it('gives a per-area empty state when only the open area is empty', () => {
    expect(tablesNotice({ ...base, loaded: true, tableCount: 3 })).toEqual({
      kind: 'empty',
      text: 'Nema stolova u ovoj prostoriji.',
    });
  });

  it('says nothing when tables are on screen', () => {
    expect(tablesNotice({ ...base, loaded: true, tableCount: 3, visibleCount: 2 })).toBeNull();
  });
});
