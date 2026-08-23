import { useCallback, useState } from 'react';
import { getPreference, setPreference } from '../utils/preferences';

/**
 * `useState` for a filter selection that must survive an app restart.
 *
 * Drop-in for the `useState<T>(default)` calls the filter screens used: same
 * `[value, setValue]` tuple, but the initial value comes from the durable
 * preference store (already hydrated behind the splash gate, so this is a
 * synchronous read — no flash of the default filter) and every change is
 * written back.
 *
 * `allowed` is the list of currently-valid values; a stored value outside it
 * (a location that was removed, a tab that no longer exists) falls back to the
 * default rather than leaving the screen on an unselectable filter.
 */
export function usePersistedState<T extends string>(
  key: string,
  defaultValue: T,
  allowed?: readonly T[]
): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(() => getPreference(key, defaultValue, allowed) as T);

  const update = useCallback(
    (next: T) => {
      setValue(next);
      setPreference(key, next);
    },
    [key]
  );

  return [value, update];
}
