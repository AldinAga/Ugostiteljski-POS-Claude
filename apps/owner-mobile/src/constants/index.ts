export const APP_NAME = 'Ugostiteljski POS';
export const APP_VERSION = '0.1.0';

export const STORAGE_KEYS = {
  AUTH_TOKENS: '@pos/auth_tokens',
  USER_DATA: '@pos/user_data',
  THEME: '@pos/theme',
  LANGUAGE: '@pos/language',
  PUSH_TOKEN: '@pos/push_token',
} as const;

export const API_CONFIG = {
  TIMEOUT: 30000,
  RETRY_ATTEMPTS: 3,
  RETRY_DELAY: 1000,
} as const;

export const DEEP_LINK_ROUTES = {
  RESTAURANT: 'restaurant',
  ORDER: 'order',
  REPORT: 'report',
  /** Target for push notifications raised by the cloud notification engine. */
  ALERT: 'alert',
  INVENTORY: 'inventory',
  SETTINGS: 'settings',
} as const;

export const NOTIFICATION_CHANNELS = {
  ORDERS: 'orders',
  ALERTS: 'alerts',
  UPDATES: 'updates',
} as const;

export const THEME_CONFIG = {
  light: {
    colors: {
      primary: '#4F46E5',
      secondary: '#7C3AED',
      background: '#FFFFFF',
      surface: '#F9FAFB',
      text: '#111827',
      textSecondary: '#6B7280',
      error: '#EF4444',
      success: '#10B981',
      warning: '#F59E0B',
      border: '#E5E7EB',
    },
    spacing: {
      xs: 4,
      sm: 8,
      md: 16,
      lg: 24,
      xl: 32,
    },
    borderRadius: {
      sm: 4,
      md: 8,
      lg: 16,
      full: 9999,
    },
  },
  dark: {
    colors: {
      primary: '#818CF8',
      secondary: '#A78BFA',
      background: '#111827',
      surface: '#1F2937',
      text: '#F9FAFB',
      textSecondary: '#9CA3AF',
      error: '#F87171',
      success: '#34D399',
      warning: '#FBBF24',
      border: '#374151',
    },
    spacing: {
      xs: 4,
      sm: 8,
      md: 16,
      lg: 24,
      xl: 32,
    },
    borderRadius: {
      sm: 4,
      md: 8,
      lg: 16,
      full: 9999,
    },
  },
} as const;
