// Type definitions for Owner Mobile app

export interface User {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  /** Tenant this employee belongs to. Single-tenant-per-install, see utils/config.ts. */
  tenantId: string;
  /**
   * Not returned by cloud-api's auth endpoints — client-side display default
   * only. Do not treat as an authorization signal; real authorization comes
   * from the `permissions` array on GET /auth/me.
   */
  role: 'owner' | 'admin';
  restaurants: Restaurant[];
}

export interface Restaurant {
  id: string;
  name: string;
  address: string;
  phone: string;
  status: 'active' | 'inactive' | 'suspended';
  tablesCount: number;
  todayRevenue: number;
  createdAt: string;
}

/**
 * cloud-api's POST /auth/login returns `{ accessToken, expiresIn, employee }`.
 * There is NO refresh token and no POST /auth/refresh route, so this type
 * deliberately has no `refreshToken` field — see the header comment in
 * src/api/authApi.ts for the full known-limitation write-up.
 */
export interface AuthTokens {
  accessToken: string;
  /** Absolute epoch-ms expiry, derived from the API's `expiresIn` seconds. */
  expiresAt: number;
}

export interface AuthState {
  user: User | null;
  tokens: AuthTokens | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  /**
   * Set when a stored session was dropped because its access token expired.
   * With no server-side refresh flow, expiry surfaces as a normal re-login
   * prompt rather than a silent (and impossible) token refresh.
   */
  sessionExpired: boolean;
}

export interface ApiResponse<T> {
  data: T;
  message?: string;
  success: boolean;
}

export interface ApiError {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

// Dashboard & Analytics types
export interface DashboardStats {
  totalRevenue: number;
  /**
   * Today's cash / card takings in major units (like totalRevenue), all
   * locations together. Optional: an older server, or a snapshot cached before
   * the split existed, does not carry them — the dashboard then hides the tile.
   */
  cashRevenue?: number;
  cardRevenue?: number;
  ordersToday: number;
  activeTables: { active: number; total: number };
  averageRating: number;
  revenueChange: string;
  ordersChange: string;
  ratingChange: string;
}

export interface RestaurantListItem {
  id: string;
  name: string;
  address: string;
  status: 'active' | 'inactive' | 'suspended';
  tablesCount: number;
  todayRevenue: number;
}

export interface PaginatedResponse<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export type RootStackParamList = {
  Auth: undefined;
  Login: undefined;
  Main: undefined;
  Dashboard: undefined;
  Restaurants: undefined;
  RestaurantDetail: { restaurantId: string };
  Settings: undefined;
  Profile: undefined;
};

export type AuthStackParamList = {
  Login: undefined;
  ForgotPassword: undefined;
  TenantPicker: { tenants: Array<{ tenantId: string; tenantName: string }> };
};

/**
 * Bottom tabs. Capped at five — the platform limit before labels start
 * truncating — so lower-frequency destinations (Inventar, Profil) live on the
 * stack above the tabs instead, reachable from the dashboard's quick actions
 * and from Settings.
 */
export type MainTabParamList = {
  DashboardTab: undefined;
  ReportsTab: undefined;
  AlertsTab: undefined;
  RestaurantsTab: undefined;
  SettingsTab: undefined;
};

/** Stack hosting the tab navigator plus the pushed, non-tab destinations. */
export type MainStackParamList = {
  Tabs: undefined;
  Inventory: undefined;
  CogsMargin: undefined;
  Profile: undefined;
  License: undefined;
  CashSessions: undefined;
  CashSessionDetail: { row: import('../api/cashApi').CashSessionRow; locationName: string };
};

export interface Theme {
  colors: {
    primary: string;
    /** Text/icon colour on a `primary` fill: always near-black, never white. */
    onPrimary: string;
    /** Accent for text, icons and thin graphics (AA on background and surface). `primary` is for fills only. */
    accentText: string;
    secondary: string;
    info: string;
    background: string;
    surface: string;
    /** Raised layer above surface (nested tiles, inputs). */
    raised: string;
    text: string;
    textSecondary: string;
    textMuted: string;
    inputBorder: string;
    error: string;
    /** Text/icon colour on an `error` fill. */
    onError: string;
    success: string;
    warning: string;
    border: string;
    /** Shadow colour for elevation; decorative only. */
    shadow: string;
    /** Modal backdrop; decorative, dims content behind a sheet. */
    scrim: string;
  };
  spacing: {
    xs: number;
    sm: number;
    md: number;
    lg: number;
    xl: number;
  };
  borderRadius: {
    sm: number;
    md: number;
    lg: number;
    full: number;
  };
}
