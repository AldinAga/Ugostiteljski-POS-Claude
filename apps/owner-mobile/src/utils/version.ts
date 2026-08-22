import Constants from 'expo-constants';
import { APP_VERSION } from '../constants';

/**
 * Real, build-time app version.
 *
 * Replaces the hardcoded "0.1.0 (Phase 0)" string that used to sit in
 * SettingsScreen and would have gone stale on the very next release. The
 * single source of truth is `expo.version` in app.json, which expo-constants
 * exposes at runtime as `Constants.expoConfig.version` (and which EAS also
 * stamps into the native build). `src/constants/APP_VERSION` is only the
 * fallback for environments where expoConfig is unavailable (e.g. tests).
 */
export function appVersion(): string {
  const fromExpoConfig = Constants.expoConfig?.version;
  return typeof fromExpoConfig === 'string' && fromExpoConfig.length > 0
    ? fromExpoConfig
    : APP_VERSION;
}

/**
 * Version with the native build number appended when one exists, e.g.
 * "0.1.0 (42)". Store builds differ only by build number, so showing it makes
 * a bug report actionable.
 */
export function appVersionLabel(): string {
  const version = appVersion();
  const buildNumber = buildNumberOf();
  return buildNumber ? `${version} (${buildNumber})` : version;
}

function buildNumberOf(): string | null {
  const expoConfig = Constants.expoConfig as
    | { ios?: { buildNumber?: string }; android?: { versionCode?: number } }
    | null
    | undefined;
  if (!expoConfig) return null;

  const iosBuild = expoConfig.ios?.buildNumber;
  if (typeof iosBuild === 'string' && iosBuild.length > 0) return iosBuild;

  const androidCode = expoConfig.android?.versionCode;
  if (typeof androidCode === 'number') return String(androidCode);

  return null;
}
