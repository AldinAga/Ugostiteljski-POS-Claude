// Type definitions for Owner Mobile app

export interface User {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  role: 'owner' | 'admin';
  restaurants: Restaurant[];
  createdAt: string;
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

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

export interface AuthState {
  user: User | null;
  tokens: AuthTokens | null;
  isAuthenticated: boolean;
  isLoading: boolean;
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
};

export type MainTabParamList = {
  DashboardTab: undefined;
  RestaurantsTab: undefined;
  SettingsTab: undefined;
  ProfileTab: undefined;
};

export interface Theme {
  colors: {
    primary: string;
    secondary: string;
    background: string;
    surface: string;
    text: string;
    textSecondary: string;
    error: string;
    success: string;
    warning: string;
    border: string;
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
