# ADR-0010: Authentication Strategy (Human, Device, Service)

## Status

Accepted

## Date

2026-08-10

## Owners

- Technical Lead
- Backend Team
- Security Team

## Context

The Ugostiteljski POS system has three distinct authentication subjects, each with different requirements:

### 1. Human Users

- **Restaurant staff**: Waiters, kitchen staff, managers
- **Restaurant owners**: Manage business, view reports
- **Support/admin**: Platform operators, system administrators
- **Requirements**: Username/password, MFA, session management, role-based access

### 2. Device Clients (POS, KDS, Site Gateway)

- **POS terminals**: Take orders, process payments
- **KDS displays**: Show kitchen orders
- **Site Gateways**: Sync data with cloud
- **Requirements**: Long-lived credentials, automatic token refresh, offline capability, device registration

### 3. Service-to-Service

- **Internal modules**: Module communication within Cloud API
- **External integrations**: Payment providers, accounting, delivery platforms
- **Background jobs**: Sync workers, notification services
- **Requirements**: Machine-to-machine, short-lived tokens, scopes, audit trail

### Security Requirements

- **Croatian market**: GDPR compliance, data protection
- **PCI DSS**: Payment data handling
- **Audit trail**: All authentication events logged
- **Revocation**: Immediate token revocation on compromise
- **Rate limiting**: Prevent credential stuffing, brute force

## Decision

We will implement a **multi-layered authentication strategy** using **JWT tokens** with different flows for each subject type, built on **NestJS** with **Passport** strategies.

### Token Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    Cloud API                                  │
│                                                               │
│   ┌──────────────┐   ┌──────────────┐   ┌──────────────┐   │
│   │   Human      │   │   Device     │   │   Service    │   │
│   │   Auth       │   │   Auth       │   │   Auth       │   │
│   │  (OIDC)      │   │  (Client     │   │  (mTLS/      │   │
│   │              │   │   Credentials)│   │   Client     │   │
│   └──────┬───────┘   └──────┬───────┘   └──────┬───────┘   │
│          │                  │                  │            │
│          └──────────────────┼──────────────────┘            │
│                             ▼                                 │
│                   ┌─────────────────────┐                    │
│                   │   Token Validation  │                    │
│                   │   (JWT + JWKS)      │                    │
│                   └─────────────────────┘                    │
└─────────────────────────────────────────────────────────────┘
```

### 1. Human Authentication (OpenID Connect)

**Provider**: Keycloak (self-hosted) or Auth0

**Flow**: Authorization Code Flow with PKCE

```typescript
// Human login flow
1. User → /auth/login → Redirect to Keycloak
2. Keycloak → User authenticates (username/password + MFA)
3. Keycloak → Redirect to /auth/callback?code=xyz
4. Backend → Exchange code for tokens
5. Backend → Set httpOnly cookies (access + refresh)
6. User → Authenticated session
```

**Tokens**:

- **Access Token**: JWT, 15 min expiry, RS256
- **Refresh Token**: Opaque, 30 days, stored in Keycloak
- **ID Token**: JWT, user info (name, roles, tenant)

**Cookie Configuration**:

```typescript
// Secure cookies for browser clients
res.cookie('access_token', token, {
  httpOnly: true,
  secure: true, // HTTPS only
  sameSite: 'lax', // CSRF protection
  maxAge: 15 * 60 * 1000, // 15 minutes
});

res.cookie('refresh_token', refreshToken, {
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
});
```

**Role-Based Access Control (RBAC)**:

```typescript
// Roles: platform_admin, tenant_admin, manager, waiter, kitchen_staff
@Roles('manager', 'tenant_admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Controller('reports')
export class ReportsController {}
```

### 2. Device Authentication (Client Credentials + Registration)

**Flow**: Device Registration → Client Credentials Grant

```
┌──────────────┐     ┌──────────────┐     ┌──────────────┐
│   Device     │     │  Cloud API   │     │   Keycloak   │
│  (POS/KDS)   │     │              │     │              │
└──────┬───────┘     └──────┬───────┘     └──────┬───────┘
       │                    │                    │
       │  POST /devices/register                │
       │  { device_type, site_id,               │
       │    public_key, name }                  │
       │──────────────▶                         │
       │                    │  Create client    │
       │                    │  in Keycloak      │
       │                    │─────────────────▶ │
       │                    │  { client_id,    │
       │                    │   client_secret }│
       │                    │◀───────────────── │
       │  { client_id, client_secret }          │
       │◀───────────────                         │
       │                                         │
       │  POST /oauth/token                      │
       │  grant_type=client_credentials          │
       │  client_id=xxx, client_secret=yyy       │
       │─────────────────────────────────────▶ │
       │  { access_token, expires_in }           │
       │◀─────────────────────────────────────  │
       │                                         │
       │  API calls with Bearer token            │
       │──────────────▶                          │
```

**Device Registration**:

```typescript
@Post('devices/register')
@UseGuards(DeviceRegistrationGuard)  // Validates site pairing code
async registerDevice(
  @Body() dto: RegisterDeviceDto,
  @CurrentSite() site: Site
): Promise<DeviceCredentials> {
  // 1. Validate pairing code (one-time, time-limited)
  // 2. Create device record
  // 3. Create Keycloak client for device
  // 4. Return client_id + client_secret
}
```

**Token Usage**:

- **Access Token**: JWT, 1 hour expiry (longer for offline operation)
- **Refresh**: Client credentials grant (no refresh token needed)
- **Offline**: Token cached locally, refreshed when online
- **Revocation**: Delete Keycloak client, add to blocklist

### 3. Service-to-Service Authentication (mTLS + Client Credentials)

**Internal Services** (modules within Cloud API):

- Shared secret via environment variables
- Short-lived JWT (5 min) signed by shared key
- Passed via `X-Service-Token` header

**External Integrations**:

- Client credentials flow (like devices)
- Dedicated clients per integration
- Scopes: `payments:read`, `orders:write`, `webhooks:send`

```typescript
// Internal service token
const serviceToken = jwt.sign(
  {
    sub: 'inventory-service',
    iss: 'cloud-api',
    aud: 'order-service',
    scopes: ['orders:read', 'inventory:write'],
  },
  SERVICE_JWT_SECRET,
  { expiresIn: '5m', algorithm: 'HS256' }
);
```

### Token Validation

**JWKS Endpoint**: Keycloak provides `/.well-known/jwks.json`

```typescript
@Injectable()
export class JwtValidationService {
  private jwksClient: JwksClient;

  async validate(token: string): Promise<TokenPayload> {
    const decoded = jwt.decode(token, { complete: true });
    const key = await this.jwksClient.getSigningKey(decoded.header.kid);
    const publicKey = key.getPublicKey();

    return jwt.verify(token, publicKey, {
      algorithms: ['RS256'],
      audience: 'ugostiteljskipos-api',
      issuer: 'https://auth.ugostiteljskipos.hr',
    });
  }
}
```

### Multi-Tenancy Context

Every token must include tenant context:

```typescript
interface TokenPayload {
  sub: string; // User ID or Client ID
  tenant_id: string; // Required for all except platform_admin
  site_id?: string; // For device tokens
  roles: string[]; // Realm roles
  scopes: string[]; // Client scopes
  session_id?: string; // For human sessions
  device_id?: string; // For device tokens
}
```

**Tenant Guard**:

```typescript
@Injectable()
export class TenantGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    const user = request.user;

    // Platform admins can access any tenant
    if (user.roles.includes('platform_admin')) {
      return true;
    }

    // Extract tenant from route param or header
    const tenantId = request.params.tenantId || request.headers['x-tenant-id'];

    if (!tenantId || user.tenant_id !== tenantId) {
      throw new ForbiddenException('Access denied to tenant');
    }

    request.tenantId = tenantId;
    return true;
  }
}
```

### Refresh and Revocation

**Token Refresh**:

- Human: Refresh token rotation (new refresh token on each use)
- Device: Re-authenticate with client credentials
- Service: Re-sign with shared secret

**Revocation**:

- Keycloak: Disable user, revoke sessions, delete client
- Blocklist: Redis-based blocklist for immediate revocation
- Check blocklist on each validated token

```typescript
// Blocklist check in validation
async validate(token: string): Promise<TokenPayload> {
  const payload = await this.jwtValidationService.validate(token);

  const isBlocked = await this.redis.exists(`blocklist:${payload.jti}`);
  if (isBlocked) {
    throw new UnauthorizedException('Token revoked');
  }

  return payload;
}
```

### Device Offline Operation

For POS/KDS devices operating offline:

```typescript
// Device stores token locally
const tokenCache = {
  accessToken: string,
  expiresAt: number,
  refreshPromise: Promise<string> | null,
};

async function getValidToken(): Promise<string> {
  if (Date.now() < tokenCache.expiresAt - 60000) {
    // 1 min buffer
    return tokenCache.accessToken;
  }

  // Prevent multiple simultaneous refreshes
  if (!tokenCache.refreshPromise) {
    tokenCache.refreshPromise = refreshToken();
  }

  try {
    const newToken = await tokenCache.refreshPromise;
    return newToken;
  } finally {
    tokenCache.refreshPromise = null;
  }
}
```

### Audit Logging

All authentication events logged:

```typescript
interface AuthAuditEvent {
  eventType: 'login' | 'logout' | 'token_refresh' | 'token_revoked' | 'login_failed';
  subjectType: 'human' | 'device' | 'service';
  subjectId: string;
  tenantId: string;
  ipAddress: string;
  userAgent: string;
  success: boolean;
  failureReason?: string;
  metadata?: Record<string, any>;
  timestamp: string;
}
```

## Alternatives Considered

### Session-Based (Server-Side Sessions)

**Pros:**

- Simple revocation
- No token size limits
- Built-in CSRF protection (with cookies)

**Cons:**

- Requires sticky sessions or shared session store
- Not suitable for offline devices
- Harder to scale horizontally

**Verdict**: Not suitable for offline-first device requirement.

### API Keys Only

**Pros:**

- Simple to implement
- No token expiration complexity
- Easy for integrations

**Cons:**

- No built-in expiration
- Harder to rotate
- No user context
- Less secure if leaked

**Verdict**: Use as fallback for simple integrations, not primary auth.

### mTLS Everywhere

**Pros:**

- Strongest identity verification
- Built-in encryption
- Certificate-based revocation

**Cons:**

- Certificate management overhead
- Not supported in all environments (browsers, some mobile)
- Complex for device provisioning

**Verdict**: Use for high-value service-to-service only.

### PASETO (Platform-Agnostic Security Tokens)

**Pros:**

- No algorithm confusion attacks
- Simpler than JWT
- Versioned protocols

**Cons:**

- Less ecosystem support
- Keycloak/standard libraries use JWT
- Migration effort

**Verdict**: JWT is industry standard with better tooling.

## Consequences

### Positive

- **Separation of concerns**: Different flows for different subjects
- **Standards-based**: OIDC, OAuth 2.0, JWT
- **Scalability**: Stateless JWT validation
- **Offline support**: Long-lived device tokens with local caching
- **Security**: MFA for humans, short-lived tokens, revocation
- **Audit**: Complete authentication trail

### Negative

- **Complexity**: Multiple auth flows to maintain
- **Token size**: JWT in cookies/headers (mitigate with minimal claims)
- **Clock skew**: Token validation requires synchronized clocks
- **Key rotation**: JWKS key rotation must be handled

### Mitigations

| Concern      | Mitigation                                      |
| ------------ | ----------------------------------------------- |
| Complexity   | Centralized auth module, shared libraries       |
| Token size   | Minimal claims, reference tokens for large data |
| Clock skew   | NTP on all servers, 60s leeway                  |
| Key rotation | Automatic JWKS refresh, cache with TTL          |

## Migration / Reversal Plan

### Migrating to Different OIDC Provider

If Keycloak becomes unsuitable:

1. Set up new provider (Auth0, FusionAuth, etc.)
2. Configure identical clients and realms
3. Migrate users in batches
4. Update JWKS endpoint in validation
5. Decommission Keycloak

**Trigger conditions**:

- Keycloak operational burden too high
- Cost optimization
- Feature requirements

### Moving to Session-Based for Web

If JWT complexity becomes problematic for web:

1. Add session store (Redis)
2. Issue session cookies for browser clients
3. Keep JWT for devices and services
4. Shared user context

**Trigger conditions**:

- CSRF concerns
- Need for instant revocation
- Team preference

### Adding FIDO2 / WebAuthn

For stronger human authentication:

1. Enable WebAuthn in Keycloak
2. Update login flow
3. Support passkeys

**Trigger conditions**:

- Regulatory requirements
- Phishing resistance needed
- User experience improvement

## References

- [OAuth 2.0](https://oauth.net/2/)
- [OpenID Connect](https://openid.net/connect/)
- [JWT Best Practices](https://datatracker.ietf.org/doc/html/rfc8725)
- [Keycloak Documentation](https://www.keycloak.org/documentation)
- [NestJS Passport](https://docs.nestjs.com/security/authentication)
- [OWASP Authentication Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html)
