import React, { createContext, useContext, useMemo, ReactNode } from 'react';
import { usePersistedState } from '../hooks/usePersistedState';
import { useLocations, LocationOption } from '../hooks/useLocations';
import { GLOBAL_LOCATION_KEY, resolveScope } from '../utils/locationScope';

interface LocationScopeValue {
  scope: 'all' | string;
  setScope: (s: 'all' | string) => void;
  locations: LocationOption[];
  /** Ids the current scope covers: every location for 'all', else one. */
  locationIdsInScope: string[];
  locationsLoading: boolean;
  locationsError: string | null;
  reloadLocations: () => Promise<void>;
}

const Ctx = createContext<LocationScopeValue | undefined>(undefined);

/**
 * One location choice for every screen. Mounted inside the authenticated
 * navigator, so it unmounts on logout; the persisted key is session-scoped
 * (see locationScope.ts), so the next person on a shared phone starts at
 * "Sve lokacije".
 */
export function LocationScopeProvider({ children }: { children: ReactNode }) {
  const locationsRes = useLocations();
  const [stored, setStored] = usePersistedState<string>(GLOBAL_LOCATION_KEY, 'all');

  const value = useMemo<LocationScopeValue>(() => {
    const locations = locationsRes.data ?? [];
    const ids = locations.map((l) => l.id);
    // Until the list loads, trust the stored value; afterwards an unknown id is 'all'.
    const scope = locationsRes.data ? resolveScope(stored, ids) : stored;
    return {
      scope,
      setScope: setStored,
      locations,
      locationIdsInScope: scope === 'all' ? ids : [scope],
      locationsLoading: locationsRes.loading,
      locationsError: locationsRes.error,
      reloadLocations: locationsRes.reload,
    };
  }, [
    stored,
    setStored,
    locationsRes.data,
    locationsRes.loading,
    locationsRes.error,
    locationsRes.reload,
  ]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useLocationScope(): LocationScopeValue {
  const v = useContext(Ctx);
  if (!v) throw new Error('useLocationScope must be used within LocationScopeProvider');
  return v;
}
