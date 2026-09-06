import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { CookieOptions, Request, Response } from 'express';
import {
  ADMIN_SESSION_COOKIE,
  CENTRAL_SESSION_COOKIE,
  KDS_SESSION_COOKIE,
  POS_SESSION_COOKIE,
  TENANT_SESSION_COOKIE,
} from './session-auth.constants';
import { ProxyIdentityService } from './proxy-identity.service';

function parseCookies(header: string | undefined): Record<string, string> {
  if (!header) return {};
  return header.split(';').reduce<Record<string, string>>((cookies, part) => {
    const separator = part.indexOf('=');
    if (separator <= 0) return cookies;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
    return cookies;
  }, {});
}

@Injectable()
export class SessionCookieService {
  private readonly proxyIdentity: ProxyIdentityService;

  /**
   * `@Optional()` is load-bearing, not decoration.
   *
   * The `proxyIdentity?:` parameter and the `??` fallback below read as
   * optional to anyone looking at the signature — but Nest does not infer
   * optionality from TypeScript. Without the decorator it treats the parameter
   * as a required injection, refuses to construct this service in any module
   * that does not also provide ProxyIdentityService, and the fallback is dead
   * code in every Nest-built instance.
   *
   * That is not hypothetical: it is why eight e2e specs which build minimal
   * testing modules failed with "Nest can't resolve dependencies of the
   * SessionCookieService (ConfigService, ?)". Nothing caught it, because that
   * tier only runs in a CI job that has never executed.
   */
  constructor(
    private readonly configService: ConfigService,
    @Optional() proxyIdentity?: ProxyIdentityService
  ) {
    this.proxyIdentity = proxyIdentity ?? new ProxyIdentityService(configService);
  }

  readTenant(request: Pick<Request, 'headers'>): string | null {
    return parseCookies(request.headers.cookie)[this.tenantCookieName(request)] || null;
  }

  readCentral(request: Pick<Request, 'headers'>): string | null {
    return parseCookies(request.headers.cookie)[CENTRAL_SESSION_COOKIE] || null;
  }

  setTenant(
    request: Pick<Request, 'headers'>,
    response: Response,
    token: string,
    expiresIn: number
  ): void {
    response.cookie(this.tenantCookieName(request), token, this.options(expiresIn));
  }

  setCentral(response: Response, token: string, expiresIn: number): void {
    response.cookie(CENTRAL_SESSION_COOKIE, token, this.options(expiresIn));
  }

  clearTenant(request: Pick<Request, 'headers'>, response: Response): void {
    response.clearCookie(this.tenantCookieName(request), this.options());
  }

  clearCentral(response: Response): void {
    response.clearCookie(CENTRAL_SESSION_COOKIE, this.options());
  }

  private tenantCookieName(request: Pick<Request, 'headers'>): string {
    switch (this.proxyIdentity.identifyRequest(request)) {
      case 'posWeb':
        return POS_SESSION_COOKIE;
      case 'kdsWeb':
        return KDS_SESSION_COOKIE;
      case 'adminWeb':
        return ADMIN_SESSION_COOKIE;
      default:
        // Kept only for the explicitly rollout-gated legacy direct-browser
        // path. Upgraded proxy clients always select one of the app-specific
        // names above, which is what makes same-host Compose sessions coexist.
        return TENANT_SESSION_COOKIE;
    }
  }

  private options(expiresIn?: number): CookieOptions {
    const appEnv = this.configService.get<string>('appEnv');
    return {
      httpOnly: true,
      // Staging terminates external TLS just like production. Keep Secure off
      // only for local development and the local test suite.
      secure: appEnv !== 'development' && appEnv !== 'test',
      sameSite: 'lax',
      path: '/',
      ...(expiresIn === undefined ? {} : { maxAge: expiresIn * 1000 }),
    };
  }
}
