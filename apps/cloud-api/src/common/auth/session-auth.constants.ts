export const PROXY_IDENTITY_HEADER = 'x-proxy-identity';
export const COOKIE_CAPABLE_HEADER = 'x-client-cookie-capable';
export const CSRF_HEADER = 'x-csrf-token';

// Compose exposes every frontend on a different port of the same localhost
// hostname. Cookies are scoped by host (not port), so tenant apps need distinct
// names or one login would overwrite the other apps' sessions.
export const TENANT_SESSION_COOKIE = 'tenant_access_token';
export const POS_SESSION_COOKIE = 'pos_access_token';
export const KDS_SESSION_COOKIE = 'kds_access_token';
export const ADMIN_SESSION_COOKIE = 'admin_access_token';

// Every proxied app is a tenant app since POS's own central admin (and its 'central' route
// class) was removed; Centralni admin is a separate product that never proxies to cloud-api.
export type ProxyIdentityClass = 'tenant';
export type ProxyIdentityApp = 'posWeb' | 'kdsWeb' | 'adminWeb';
