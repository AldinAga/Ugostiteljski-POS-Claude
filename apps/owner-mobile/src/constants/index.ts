export const APP_NAME = 'Ugostiteljski POS';
export const APP_VERSION = '0.1.0';

/**
 * Every key here goes through expo-secure-store on iOS/Android, which throws
 * for anything outside [A-Za-z0-9._-]. The old '@pos/...' keys made every
 * native session write throw (login could never persist on a phone); only web,
 * which falls back to localStorage, accepted them.
 */
export const STORAGE_KEYS = {
  AUTH_TOKENS: 'pos.auth_tokens',
  USER_DATA: 'pos.user_data',
  THEME: 'pos.theme',
  LANGUAGE: 'pos.language',
  /** Server-side id of this device's push token row, needed to DELETE it on logout. */
  PUSH_TOKEN_ID: 'pos.push_token_id',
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
      primary: '#F5A524',
      onPrimary: '#1A1205',
      accentText: '#8B5200',
      secondary: '#1B5FA9',
      info: '#1B5FA9',
      background: '#F6F4EF',
      surface: '#FFFFFF',
      raised: '#EFEBE3',
      text: '#16171A',
      textSecondary: '#5D636B',
      textMuted: '#6B665D', // warm grey, 5.2:1 on surface/background
      error: '#AE2D2D',
      onError: '#FFFFFF',
      success: '#0C6D41',
      warning: '#8B5100',
      border: '#E3DFD6',
      // Form-field outline: WCAG 1.4.11 asks 3:1, which the decorative border cannot give.
      inputBorder: '#8A8578',
      // Elevation shadow and modal scrim: decorative, never carry text.
      shadow: '#000000',
      scrim: 'rgba(0,0,0,0.4)',
    },
    spacing: {
      xs: 4,
      sm: 8,
      md: 16,
      lg: 24,
      xl: 32,
    },
    borderRadius: {
      sm: 12,
      md: 16,
      lg: 20,
      full: 9999,
    },
  },
  dark: {
    colors: {
      primary: '#F5A524',
      onPrimary: '#1A1205',
      accentText: '#F7B955',
      secondary: '#6CB4FF',
      info: '#6CB4FF',
      background: '#0B0D10',
      surface: '#13161B',
      raised: '#1E232B',
      text: '#F4F1EA',
      textSecondary: '#B4BAC3',
      textMuted: '#9A9588', // warm grey, 5.3:1 on raised, 6.1:1 on the tab bar surface
      error: '#FF6B6B',
      onError: '#1A0606',
      success: '#3DD68C',
      warning: '#FFB547',
      border: '#262B33',
      inputBorder: '#6E7681',
      shadow: '#000000',
      scrim: 'rgba(0,0,0,0.6)',
    },
    spacing: {
      xs: 4,
      sm: 8,
      md: 16,
      lg: 24,
      xl: 32,
    },
    borderRadius: {
      sm: 12,
      md: 16,
      lg: 20,
      full: 9999,
    },
  },
} as const;
