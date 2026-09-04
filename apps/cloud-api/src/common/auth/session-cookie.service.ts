import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { CookieOptions, Request, Response } from 'express';
import { CENTRAL_SESSION_COOKIE, TENANT_SESSION_COOKIE } from './session-auth.constants';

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
  constructor(private readonly configService: ConfigService) {}

  readTenant(request: Pick<Request, 'headers'>): string | null {
    return parseCookies(request.headers.cookie)[TENANT_SESSION_COOKIE] || null;
  }

  readCentral(request: Pick<Request, 'headers'>): string | null {
    return parseCookies(request.headers.cookie)[CENTRAL_SESSION_COOKIE] || null;
  }

  setTenant(response: Response, token: string, expiresIn: number): void {
    response.cookie(TENANT_SESSION_COOKIE, token, this.options(expiresIn));
  }

  setCentral(response: Response, token: string, expiresIn: number): void {
    response.cookie(CENTRAL_SESSION_COOKIE, token, this.options(expiresIn));
  }

  clearTenant(response: Response): void {
    response.clearCookie(TENANT_SESSION_COOKIE, this.options());
  }

  clearCentral(response: Response): void {
    response.clearCookie(CENTRAL_SESSION_COOKIE, this.options());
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
