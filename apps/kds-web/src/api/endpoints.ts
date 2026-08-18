import { api } from "./client";
import {
  BoardResponse,
  BumpRequest,
  KDSStation,
  RecallRequest,
} from "@/types/kds";

export interface AuthResponse {
  token: string;
  user: {
    id: string;
    name: string;
    role: string;
  };
}

export const authApi = {
  login: (username: string, password: string) =>
    api.post<AuthResponse>("/auth/login", { username, password }),

  logout: () => api.post<void>("/auth/logout"),
};

/**
 * KDS endpointi - usklađeni sa cloud-api KDS kontrolerom
 * (apps/cloud-api/src/modules/kds/kds.controller.ts).
 */
export const stationApi = {
  /** Lista kuhinjskih stanica za lokaciju (aktivne). */
  getAll: (locationId: string, includeInactive = false) =>
    api.get<KDSStation[]>("/kds/stations", {
      params: { locationId, includeInactive },
    }),

  getById: (stationId: string, locationId: string) =>
    api.get<KDSStation>(`/kds/stations/${stationId}`, {
      params: { locationId },
    }),
};

/** KDS board & bump operacije. */
export const boardApi = {
  /** Board za stanicu - aktivne narudžbe sa stavkama dodijeljenim stanici. */
  get: (locationId: string, stationId: string, businessDate?: string) =>
    api.get<BoardResponse>("/kds/board", {
      params: {
        locationId,
        stationId,
        ...(businessDate ? { businessDate } : {}),
      },
    }),

  /** Bump stavke na stanici: sent → preparing → ready. */
  bump: (itemId: string, body: BumpRequest) =>
    api.patch<unknown>(`/kds/items/${itemId}/bump`, body),

  /** Recall stavke (ready → preparing) — poništi pogrešan bump (FAZA 3 §27). */
  recall: (itemId: string, body: RecallRequest) =>
    api.patch<unknown>(`/kds/items/${itemId}/recall`, body),
};

export const entitlementApi = {
  getEntitlements: () => api.get<unknown[]>("/entitlements"),
};
