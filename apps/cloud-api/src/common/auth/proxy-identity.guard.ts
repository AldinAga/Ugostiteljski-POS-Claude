import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { ProxyIdentityService } from './proxy-identity.service';
import { PROXY_IDENTITY_HEADER } from './session-auth.constants';

@Injectable()
export class ProxyIdentityGuard implements CanActivate {
  constructor(private readonly proxyIdentity: ProxyIdentityService) {}

  canActivate(context: ExecutionContext): boolean {
    if (!this.proxyIdentity.enforcementEnabled) return true;

    const request = context.switchToHttp().getRequest();
    const routeClass = this.proxyIdentity.routeClass(request);
    const identityClass = this.proxyIdentity.classifyRequest(request);
    const identityWasSupplied = request.headers?.[PROXY_IDENTITY_HEADER] !== undefined;

    // Direct tenant callers (notably owner-mobile and Site Gateway) remain valid.
    // Central routes have no legitimate direct caller and always require the
    // central-admin proxy once enforcement is enabled.
    if (
      (routeClass === 'tenant' && !identityWasSupplied) ||
      (identityWasSupplied && identityClass === routeClass)
    ) {
      return true;
    }

    throw new ForbiddenException('Proxy identity is not authorized for this route class');
  }
}

