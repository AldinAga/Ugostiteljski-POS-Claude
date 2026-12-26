import { create } from 'zustand';
import { licenceLockOf, type LicenceLock } from '@/utils/licenceLock';

type LockSource = LicenceLock['source'];

interface LicenceLockState {
  /** The cloud's 402 and the gateway's 423 are separate verdicts; each is kept until it lifts. */
  cloud: LicenceLock | null;
  gateway: LicenceLock | null;
  /** What the cashier is told: the cloud's lock when there is one, else the gateway's. */
  lock: LicenceLock | null;
  /** Records the failure when it is a licence lock; returns whether it was one. */
  report: (error: unknown) => boolean;
  /** After a re-check found that side usable again; no argument lifts both. */
  clear: (source?: LockSource) => void;
}

const shown = (cloud: LicenceLock | null, gateway: LicenceLock | null) => cloud ?? gateway;

/**
 * In memory only: a reload starts unlocked and the first refused request locks it again, so a
 * licence that was renewed meanwhile never stays stuck behind a stored flag.
 *
 * Two sources are kept apart on purpose: a cloud 402 must not hide a gateway 423 (or the other
 * way round), because lifting one says nothing about the other.
 */
export const useLicenceLockStore = create<LicenceLockState>((set, get) => ({
  cloud: null,
  gateway: null,
  lock: null,
  report: (error) => {
    const lock = licenceLockOf(error);
    if (!lock) return false;
    const next = { cloud: get().cloud, gateway: get().gateway, [lock.source]: lock };
    set({ ...next, lock: shown(next.cloud, next.gateway) });
    return true;
  },
  clear: (source) => {
    const cloud = source === 'gateway' ? get().cloud : null;
    const gateway = source === 'cloud' ? get().gateway : null;
    set({ cloud, gateway, lock: shown(cloud, gateway) });
  },
}));
