/**
 * Settings that exist only for staging and demos and must never be live on a production API.
 * - LEGACY_PIN_LOGIN_ENABLED=true turns on the employee-code + PIN login, a guessable credential
 *   pair that the gateway-assertion flow replaced.
 * - DEMO_ADMIN_TOKEN switches on internal/demo-tenants, which writes the demo seed with its known
 *   passwords and PINs. The seed itself already refuses to run in production (seed-guard.ts); this
 *   keeps the door shut as well, so an environment file copied from staging stops the process
 *   instead of waiting for someone to call the endpoint.
 *
 * "Production" is the same pair seed-guard.ts checks: APP_ENV or NODE_ENV, because a compose file
 * may set either one. The check runs inside parseConfig, which every start goes through.
 */
export interface ProductionGuardEnv {
  APP_ENV?: string;
  NODE_ENV?: string;
  LEGACY_PIN_LOGIN_ENABLED?: string;
  DEMO_ADMIN_TOKEN?: string;
}

export function assertNoStagingSettingsInProduction(env: ProductionGuardEnv): void {
  if (env.APP_ENV !== 'production' && env.NODE_ENV !== 'production') return;

  const offending: string[] = [];
  // Case-insensitive on purpose: the app reads only the exact string 'true', and refusing 'TRUE'
  // as well costs nothing in production.
  if (env.LEGACY_PIN_LOGIN_ENABLED?.trim().toLowerCase() === 'true') {
    offending.push('LEGACY_PIN_LOGIN_ENABLED=true');
  }
  // Any non-blank value, however short: a too-short token is still a demo environment file.
  if (env.DEMO_ADMIN_TOKEN?.trim()) {
    offending.push('DEMO_ADMIN_TOKEN (set)');
  }
  if (offending.length === 0) return;

  throw new Error(
    `Refusing to start: ${offending.join(', ')} with APP_ENV/NODE_ENV=production. ` +
      'These are staging and demo settings (known demo credentials, guessable PIN login). ' +
      'Remove them from the production environment.'
  );
}
