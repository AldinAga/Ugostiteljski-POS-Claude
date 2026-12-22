import { api } from './client';
import {
  BoardResponse,
  BumpRequest,
  BumpResponse,
  ExpoResponse,
  KDSStation,
  RecallRequest,
} from '@/types/kds';

export interface LoginRequest {
  /** Only after the user chose one of the restaurants of a 409 tenant_choice_required. */
  tenantId?: string;
  email: string;
  password: string;
}

export interface AuthResponse {
  accessToken: string;
  expiresIn: number;
  csrfToken?: string;
  employee: {
    id: string;
    firstName: string;
    lastName: string;
    email: string;
  };
}

export const authApi = {
  login: (request: LoginRequest) => api.post<AuthResponse>('/auth/login', request),

  logout: () => api.post<void>('/auth/logout'),
};

/**
 * KDS endpointi - usklađeni sa cloud-api KDS kontrolerom
 * (apps/cloud-api/src/modules/kds/kds.controller.ts).
 */
export const stationApi = {
  /** Lista kuhinjskih stanica za lokaciju (aktivne). */
  getAll: (locationId: string, includeInactive = false) =>
    api.get<KDSStation[]>('/kds/stations', {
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
    api.get<BoardResponse>('/kds/board', {
      params: {
        locationId,
        stationId,
        ...(businessDate ? { businessDate } : {}),
      },
    }),

  /** Bump stavke na stanici: sent → preparing → ready. */
  bump: (itemId: string, body: BumpRequest) =>
    api.patch<BumpResponse | undefined>(`/kds/items/${itemId}/bump`, body),

  /** Recall stavke (ready → preparing) — poništi pogrešan bump (FAZA 3 §27). */
  recall: (itemId: string, body: RecallRequest) =>
    api.patch<unknown>(`/kds/items/${itemId}/recall`, body),
};

export interface ManagerPinResult {
  allowed: boolean;
}

export const managerPinApi = {
  /** A manager's PIN for a kitchen screen: yes or no, no session is created. */
  verify: (pin: string) => api.post<ManagerPinResult>('/employees/verify-manager-pin', { pin }),
};

export const entitlementApi = {
  getEntitlements: () => api.get<unknown[]>('/entitlements'),
};

/** Expo pregled: stanje svih stanica po narudžbi (read-only). */
export const expoApi = {
  get: (locationId: string) => api.get<ExpoResponse>('/kds/expo', { params: { locationId } }),
};

/** cloud-api GET /licence/status (@SkipLicence: answers while locked); only `state` and `reason` are read here. */
export type LicenceStateName = 'VALID' | 'GRACE' | 'EXPIRED' | 'NONE';
export const licenceApi = {
  status: () => api.get<{ state: LicenceStateName; reason?: string | null }>('/licence/status'),
};
