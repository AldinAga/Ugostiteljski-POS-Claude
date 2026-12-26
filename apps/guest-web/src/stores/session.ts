import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export interface GuestBranding {
  tenantName: string;
  logoUrl?: string;
  primaryColor?: string;
  backgroundImageUrl?: string;
}

export interface GuestSession {
  accessToken: string;
  tenantId: string;
  locationId: string;
  currency: string;
  tableId: string;
  tableLabel: string;
  employeeId: string;
  branding?: GuestBranding;
  /** Central-admin demo tenant. Optional: sessions stored before this field lack it. */
  isDemo?: boolean;
  /** Menu feature flags from GET /guest/session; absent means OFF. */
  menu?: { showAllergens?: boolean; showDescriptions?: boolean };
}

interface SessionState {
  session: GuestSession | null;
  setSession: (session: GuestSession) => void;
  clearSession: () => void;
}

// sessionStorage, not localStorage: a guest session is scoped to "this visit, this tab" --
// closing the tab (leaving) should not leave a live order-placing credential sitting around
// on a phone that may not be the guest's own device (a venue-provided tablet, for instance).
export const useSessionStore = create<SessionState>()(
  persist(
    (set) => ({
      session: null,
      setSession: (session) => set({ session }),
      clearSession: () => set({ session: null }),
    }),
    {
      name: 'guest-session',
      storage: {
        getItem: (name) => {
          const value = sessionStorage.getItem(name);
          return value ? JSON.parse(value) : null;
        },
        setItem: (name, value) => sessionStorage.setItem(name, JSON.stringify(value)),
        removeItem: (name) => sessionStorage.removeItem(name),
      },
    }
  )
);
