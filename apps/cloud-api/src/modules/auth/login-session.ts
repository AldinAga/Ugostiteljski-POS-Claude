import type { Request, Response } from 'express';
import { CsrfService, ProxyIdentityService, SessionCookieService } from '../../common/auth';
import { AuthTokenService } from './auth-token.service';

export interface LoginSessionDeps {
  authTokenService: AuthTokenService;
  proxyIdentity: ProxyIdentityService;
  sessionCookies: SessionCookieService;
  csrfService: CsrfService;
}

export interface LoginSessionEmployee {
  id: string;
  tenantId: string;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
}

/**
 * The response `POST /auth/login` gives once a password has been verified: access token, and
 * for cookie-capable browsers the session cookie plus CSRF token. Extracted so that owner
 * activation signs the new owner in with exactly the same cookies and body shape, instead of a
 * second copy that could drift (for example by forgetting the origin check or the
 * token-omission switch).
 */
export function issueLoginSession(
  deps: LoginSessionDeps,
  employee: LoginSessionEmployee,
  request?: Request,
  response?: Response
) {
  const { token, expiresIn } = deps.authTokenService.issueAccessToken(
    employee.id,
    employee.tenantId
  );
  const result = {
    accessToken: token,
    expiresIn,
    employee: {
      id: employee.id,
      firstName: employee.firstName,
      lastName: employee.lastName,
      email: employee.email,
    },
  };
  if (!request || !response || !deps.proxyIdentity.isCookieCapable(request)) return result;

  deps.csrfService.assertTrustedOrigin(request);
  deps.sessionCookies.setTenant(request, response, token, expiresIn);
  const sessionResult = {
    ...result,
    csrfToken: deps.csrfService.issue(deps.authTokenService.verifyAccessToken(token)!.jti),
  };
  if (!deps.proxyIdentity.omitTokenFromLoginBodyEnabled) return sessionResult;

  const { accessToken: _omitted, ...browserResult } = result;
  return {
    ...browserResult,
    csrfToken: sessionResult.csrfToken,
  };
}
