import { create } from 'zustand';

interface NetworkState {
  online: boolean;
}

// navigator.onLine only says "a network interface is up"; good enough for a hint bar. The
// real outcome of a submit is still decided by the request itself.
export const useNetworkStore = create<NetworkState>(() => ({
  online: typeof navigator === 'undefined' ? true : navigator.onLine,
}));

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => useNetworkStore.setState({ online: true }));
  window.addEventListener('offline', () => useNetworkStore.setState({ online: false }));
}
