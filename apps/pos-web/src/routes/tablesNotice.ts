export interface TablesNoticeInput {
  isLoading: boolean;
  loaded: boolean;
  tableCount: number;
  visibleCount: number;
  tablesError: string | null;
  /** resolveLocationId()'s failure, kept on the cart store. */
  locationError: string | null;
}

export type TablesNotice = { kind: 'error' | 'loading' | 'empty'; text: string } | null;

/**
 * What "Izbor stola" says when it has no tables to draw. A refused GET /locations
 * used to leave the screen blank — the error sat on the cart store, which this
 * page never rendered — so every non-drawing state maps to a visible message.
 */
export function tablesNotice(s: TablesNoticeInput): TablesNotice {
  if (s.tablesError) return { kind: 'error', text: s.tablesError };
  if (s.locationError && !s.loaded) return { kind: 'error', text: s.locationError };
  if (!s.loaded) return { kind: 'loading', text: 'Učitavanje stolova…' };
  if (s.tableCount === 0) {
    return {
      kind: 'empty',
      text: 'Ovaj objekat još nema stolova. Dodajte ih u Upravljanju lokalom.',
    };
  }
  if (s.visibleCount === 0) return { kind: 'empty', text: 'Nema stolova u ovoj prostoriji.' };
  return null;
}
