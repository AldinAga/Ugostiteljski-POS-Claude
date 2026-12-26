import { useSyncExternalStore } from 'react';
import type { BannerLevel } from '@/lib/licence';

// Which licence warning levels the owner closed this browser session. Shared by the header strip
// (LicenceBanner) and the licence card, so the card knows whether the strip is still on screen.
const key = (level: BannerLevel) => `licence-banner-dismissed:${level}`;
// Only used when sessionStorage is blocked: closing then lasts until the page is reloaded.
const memory = new Set<BannerLevel>();
const listeners = new Set<() => void>();

export function isBannerDismissed(level: BannerLevel): boolean {
  // Memory first: when setItem failed (storage full) getItem still answers "not closed", and the
  // memory set is then the only place that knows.
  if (memory.has(level)) return true;
  try {
    return sessionStorage.getItem(key(level)) === '1';
  } catch {
    return false;
  }
}

export function dismissBanner(level: BannerLevel): void {
  try {
    sessionStorage.setItem(key(level), '1');
  } catch {
    memory.add(level);
  }
  listeners.forEach((l) => l());
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

/** True once this level was closed; false for undefined (no strip level). */
export function useBannerDismissed(level: BannerLevel | undefined): boolean {
  return useSyncExternalStore(
    subscribe,
    () => (level ? isBannerDismissed(level) : false),
    () => false
  );
}
