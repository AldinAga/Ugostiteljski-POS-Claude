import { create } from 'zustand';
import { licenceLockOf, type LicenceLock } from '@/utils/licenceLock';

interface LicenceLockState {
  /** The lock the till last ran into; null while nothing has been refused for the licence. */
  lock: LicenceLock | null;
  /** Records the failure when it is a licence lock; returns whether it was one. */
  report: (error: unknown) => boolean;
  /** After a re-check found the licence usable again. */
  clear: () => void;
}

/**
 * In memory only: a reload starts unlocked and the first refused request locks it again, so a
 * licence that was renewed meanwhile never stays stuck behind a stored flag.
 */
export const useLicenceLockStore = create<LicenceLockState>((set) => ({
  lock: null,
  report: (error) => {
    const lock = licenceLockOf(error);
    if (lock) set({ lock });
    return lock !== null;
  },
  clear: () => set({ lock: null }),
}));
