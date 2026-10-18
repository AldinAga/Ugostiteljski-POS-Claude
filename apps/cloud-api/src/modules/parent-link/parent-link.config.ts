const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export interface ParentLinkEnv {
  CENTRAL_ADMIN_URL?: string;
  CENTRAL_ADMIN_SERVICE_TOKEN?: string;
  CENTRAL_ADMIN_ALLOW_INSECURE?: string;
  NODE_ENV?: string;
  APP_ENV?: string;
}

/**
 * Startup check of how cloud-api reaches Centralni admin. Throws (the process refuses to start)
 * with a message that says what to change; it never includes the service token.
 *
 * Every parent call carries the service token as a bearer credential and its answers decide
 * which restaurants are licensed, so over plain http on a network both are readable and
 * forgeable. Same rule as the site gateway's LicenceClient: https, except to this machine, or
 * with the explicit CENTRAL_ADMIN_ALLOW_INSECURE=1 flag (the NAS staging parent is plain http
 * on the LAN). An unconfigured link (no URL or no token) is a supported state and not judged:
 * ParentSyncService reports it honestly instead.
 */
export function assertParentLinkConfig(env: ParentLinkEnv): void {
  // Checked before anything else and whatever the URL is: the flag exists for a LAN staging
  // parent, so seeing it in production means a staging file was copied to a real deployment.
  if (
    env.CENTRAL_ADMIN_ALLOW_INSECURE === '1' &&
    (env.NODE_ENV === 'production' || env.APP_ENV === 'production')
  ) {
    throw new Error(
      'CENTRAL_ADMIN_ALLOW_INSECURE=1 is set while NODE_ENV/APP_ENV=production. The flag permits ' +
        'plain http to Centralni admin and is for staging only; remove it and use an https CENTRAL_ADMIN_URL.'
    );
  }
  const rawUrl = env.CENTRAL_ADMIN_URL?.trim();
  if (!rawUrl || !env.CENTRAL_ADMIN_SERVICE_TOKEN) return;

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(
      'CENTRAL_ADMIN_URL is not a valid URL (expected e.g. https://centralni.example.rs)'
    );
  }
  if (url.protocol === 'https:') return;
  if (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname)) return;
  if (url.protocol === 'http:' && env.CENTRAL_ADMIN_ALLOW_INSECURE === '1') return;
  throw new Error(
    `CENTRAL_ADMIN_URL must use https (got ${url.protocol}//${url.host}). The service token and the ` +
      'licence answers would cross the network in clear text. Plain http is accepted only to ' +
      'localhost, or with CENTRAL_ADMIN_ALLOW_INSECURE=1 (staging only).'
  );
}
