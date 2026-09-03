export const PROXY_IDENTITY_HEADER = 'x-proxy-identity';
export const COOKIE_CAPABLE_HEADER = 'x-client-cookie-capable';
export const CSRF_HEADER = 'x-csrf-token';

export const TENANT_SESSION_COOKIE = 'tenant_access_token';
export const CENTRAL_SESSION_COOKIE = 'central_access_token';

export type ProxyRouteClass = 'tenant' | 'central';
export type ProxyIdentityClass = 'tenant' | 'central';

