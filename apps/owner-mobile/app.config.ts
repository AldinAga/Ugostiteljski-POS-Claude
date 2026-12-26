import type { ConfigContext, ExpoConfig } from 'expo/config';
import { assertProductionConfig } from './src/utils/productionConfig';

/**
 * Dynamic config so build-specific values come from the environment, never a
 * committed placeholder. EXPO_PUBLIC_EAS_PROJECT_ID is created with the Expo
 * account (`eas init`); until then extra.eas is omitted and push registration
 * reports "EAS projectId nije podesen" instead of requesting a token that
 * could never be delivered.
 */
export default ({ config }: ConfigContext): ExpoConfig => {
  // EAS build pada ovde, pre bundlovanja, ako produkcijska konfiguracija nije ispravna.
  assertProductionConfig(process.env);
  const projectId = process.env.EXPO_PUBLIC_EAS_PROJECT_ID;
  return {
    ...config,
    name: 'Ugostiteljski POS - Vlasnik',
    slug: 'ugostiteljski-pos-owner',
    version: '0.1.0',
    orientation: 'portrait',
    icon: './assets/icon.png',
    userInterfaceStyle: 'automatic',
    scheme: 'pos-owner',
    splash: { image: './assets/splash.png', resizeMode: 'contain', backgroundColor: '#0b0d10' },
    assetBundlePatterns: ['**/*'],
    platforms: ['ios', 'android', 'web'],
    ios: {
      supportsTablet: true,
      bundleIdentifier: 'rs.ugostiteljski.owner',
      infoPlist: { UIBackgroundModes: ['remote-notification'] },
    },
    android: {
      package: 'rs.ugostiteljski.owner',
      adaptiveIcon: { foregroundImage: './assets/adaptive-icon.png', backgroundColor: '#0b0d10' },
      permissions: ['NOTIFICATIONS'],
    },
    web: { bundler: 'metro', output: 'single', favicon: './assets/icon.png' },
    plugins: [
      'expo-secure-store',
      ['expo-notifications', { icon: './assets/notification-icon.png', color: '#f5a524' }],
    ],
    extra: {
      apiUrl: process.env.EXPO_PUBLIC_API_URL ?? 'http://localhost:3000/api/v1',
      ...(projectId ? { eas: { projectId } } : {}),
    },
  };
};
