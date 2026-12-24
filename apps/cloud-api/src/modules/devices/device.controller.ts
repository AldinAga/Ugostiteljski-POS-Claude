import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Req,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { RejectApiKey } from '../../common/guards/jwt-auth.decorator';
import { ConfigService } from '@nestjs/config';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { DeviceService } from './device.service';
import { GatewayClaimService } from './gateway-claim.service';
import { ClaimGatewayDto, GatewayClaimStatusDto } from './gateway-claim.dto';
import { SkipAudit } from '../audit/audit.decorator';
import { Ed25519Service } from '../../common/crypto/ed25519.service';
import {
  AcknowledgeTerminalDecisionsDto,
  ApproveTerminalRequestDto,
  GeneratePairingCodeDto,
  ReportUnappliedTerminalDecisionsDto,
  SubmitTerminalRequestsDto,
  WithdrawTerminalRequestDto,
  RedeemPairingCodeDto,
  DeviceHeartbeatDto,
} from './device.dto';
import {
  PrincipalThrottle,
  PrincipalThrottleGuard,
} from '../../common/guards/principal-throttle.guard';
import { GatewayDeviceAuthGuard } from './gateway-device-auth.guard';
import { DeviceCredentialAuthGuard } from './device-credential-auth.guard';
import { RequireModule } from '../../common/guards/module.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';

@ApiTags('devices')
// Pairing codes, the device list and revoking are the 'devices' module. The SkipAuth routes (public
// key, redeem, heartbeat, update channel) carry no restaurant principal, so ModuleGuard cannot
// and does not look at them: a box that is already paired keeps reporting in.
@RequireModule('devices')
@Controller('devices')
export class DeviceController {
  constructor(
    private readonly deviceService: DeviceService,
    private readonly config: ConfigService,
    private readonly ed25519: Ed25519Service,
    private readonly gatewayClaims: GatewayClaimService
  ) {}

  @Get('trust-keys')
  @SkipAuth()
  @SkipTenancy()
  @ApiOperation({
    summary:
      'Public key a site gateway verifies employee assertions with (read once when it pairs). ' +
      'Public by design: it is a public key, and a gateway asks before it has any credential. ' +
      'Never returns private key material.',
  })
  @ApiResponse({ status: 200, description: 'Employee assertion public key and its id' })
  @ApiResponse({ status: 503, description: 'No assertion signing key configured' })
  trustKeys() {
    const privateKey = this.config.get<string>('employeeAssertion.privateKey');
    const keyId = this.config.get<string>('employeeAssertion.keyId');
    if (!privateKey || !keyId) {
      // An empty answer would let a gateway pair and then refuse every void with no explanation.
      throw new ServiceUnavailableException(
        'Ključ za potvrde zaposlenih nije podešen; povezivanje gateway-a trenutno nije moguće.'
      );
    }
    return {
      employeeAssertion: { keyId, publicKey: this.ed25519.publicKeyFromPrivate(privateKey) },
    };
  }

  @RejectApiKey() // enrolling a device is lasting access that outlives the key
  @Post('gateway-claims')
  @RequirePermission('settings.manage')
  // GatewayClaimService writes the one audit entry, naming the user; the interceptor would add an
  // anonymous duplicate.
  @SkipAudit()
  // Per IP, not per user: PrincipalThrottleGuard keys on gateway/terminal/authDevice principals
  // only, so this uses the global per-IP throttler like the PIN routes. 10 tries a
  // minute makes guessing an 8-character code (32^8) hopeless inside its 15 minutes.
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Claim a gateway by the code it shows: binds it to a location' })
  @ApiResponse({ status: 201, description: 'Gateway found; its name and LAN addresses' })
  @ApiResponse({ status: 404, description: 'Code unknown, expired, used, or location not yours' })
  claimGateway(@Body() body: ClaimGatewayDto, @Req() request: any) {
    // Tenant and user come from the authenticated request only; the body names a location,
    // which the service checks belongs to that tenant.
    return this.gatewayClaims.claim(
      request.tenantId,
      request.employeeId,
      body.code,
      body.locationId
    );
  }

  @Post('gateway-claims/status')
  @SkipAuth()
  @SkipTenancy()
  // The response carries a pairing code and the route has no tenant: the interceptor would store
  // the code in audit_logs on every poll.
  @SkipAudit()
  // Per IP, and several unlinked gateways can sit behind one NAT, each polling 20 times a minute
  // while its code waits; 40 put the third of them into backoff. A guess needs the announcement
  // secret (64 hex characters), so the higher ceiling costs nothing.
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Polled by an unlinked gateway: has its code been claimed? If so, a fresh pairing code. ' +
      'Authenticated by the announcement secret; a wrong secret reads as not claimed.',
  })
  @ApiResponse({ status: 200, description: '{ claimed: false } or { claimed: true, code }' })
  claimStatus(@Body() body: GatewayClaimStatusDto) {
    return this.gatewayClaims.status(body.announceId, body.secret);
  }

  @RejectApiKey()
  @Post('pairing-codes')
  @RequirePermission('settings.manage')
  // The response carries the plain code, which the interceptor would store in audit_logs.after;
  // DeviceService writes the entry itself, without it.
  @SkipAudit()
  @ApiOperation({ summary: 'Generate a one-time, short-lived device pairing code (admin only)' })
  @ApiResponse({ status: 201, description: 'Pairing code generated; plaintext code returned once' })
  @HttpCode(HttpStatus.CREATED)
  async generatePairingCode(@Body() data: GeneratePairingCodeDto, @Req() request: any) {
    // PermissionGuard only checks the caller's OWN settings.manage permission within
    // request.tenantId (set by TenancyGuard, cross-checked against the JWT by
    // JwtAuthGuard). Without overriding it here, a caller authorized in their own
    // tenant could pass an arbitrary tenantId in the body and mint a valid pairing
    // code for a DIFFERENT tenant, which could then be redeemed via the public
    // POST /devices/pairing-codes/redeem to register a rogue device inside that
    // tenant — never trust a body-supplied tenantId once an authenticated tenant
    // context exists (same convention as EmployeeController.create/RoleController.create).
    return this.deviceService.generatePairingCode(
      { ...data, tenantId: request.tenantId },
      request.employeeId
    );
  }

  @Get('pairing-codes/:id')
  @RequirePermission('settings.manage')
  @ApiOperation({
    summary: 'Status of a pairing code this tenant issued — redeemed yet, and by which device',
  })
  @ApiResponse({ status: 200, description: 'Pairing code status' })
  @ApiResponse({
    status: 404,
    description: "Pairing code not found (or does not belong to the caller's tenant)",
  })
  async getPairingCodeStatus(@Param('id') id: string, @Req() request: any) {
    // The admin-web connection wizard polls this while the operator types the code into the
    // gateway. Scoped to request.tenantId like findById: a code id from another tenant reads
    // as missing, so the route cannot be used to watch someone else's onboarding.
    return this.deviceService.getPairingCodeStatus(id, request.tenantId);
  }

  @Post('pairing-codes/redeem')
  @SkipAuth()
  @SkipTenancy()
  // The response carries the device's long-lived credential (and a gateway's activation code);
  // DeviceService audits the redemption itself with the new device id only.
  @SkipAudit()
  @ApiOperation({
    summary: 'Redeem a pairing code and register a new device (device has no identity yet)',
  })
  @ApiResponse({
    status: 201,
    description: 'Device registered; plaintext credential returned once',
  })
  @HttpCode(HttpStatus.CREATED)
  async redeemPairingCode(@Body() data: RedeemPairingCodeDto) {
    return this.deviceService.redeemPairingCode(data);
  }

  // --- Pairing requests: the gateway side. Authenticated by the gateway's own credential; the
  // tenant, location and gateway id all come from request.gateway (its stored row), never from the
  // body. The global per-IP limit runs first; the per-gateway bucket only after authentication, so
  // an unauthenticated caller cannot spend a real gateway's allowance. 120/min leaves room for the
  // 2 s poll plus retries.

  @Post('terminal-requests')
  @SkipAuth()
  @SkipTenancy()
  @UseGuards(GatewayDeviceAuthGuard, PrincipalThrottleGuard)
  @PrincipalThrottle({ principal: 'gateway', limit: 120, ttl: 60_000 })
  @ApiOperation({ summary: 'A site gateway relays the pairing requests waiting on its page' })
  @ApiResponse({ status: 200, description: 'Local request ids the cloud now holds' })
  @ApiResponse({ status: 401, description: 'Unknown/revoked gateway or invalid credential' })
  @HttpCode(HttpStatus.OK)
  async submitTerminalRequests(@Body() data: SubmitTerminalRequestsDto, @Req() request: any) {
    return this.deviceService.submitTerminalRequests(request.gateway, data.requests);
  }

  @Get('terminal-requests/decisions')
  @SkipAuth()
  @SkipTenancy()
  @UseGuards(GatewayDeviceAuthGuard, PrincipalThrottleGuard)
  @PrincipalThrottle({ principal: 'gateway', limit: 120, ttl: 60_000 })
  @ApiOperation({ summary: 'Decisions on this gateway’s requests it has not acknowledged yet' })
  @ApiResponse({ status: 200, description: 'Approved (with the terminal claim) and rejected' })
  async terminalDecisions(@Req() request: any) {
    return this.deviceService.gatewayDecisions(request.gateway);
  }

  @Post('terminal-requests/acknowledge')
  @SkipAuth()
  @SkipTenancy()
  @UseGuards(GatewayDeviceAuthGuard, PrincipalThrottleGuard)
  @PrincipalThrottle({ principal: 'gateway', limit: 120, ttl: 60_000 })
  @ApiOperation({ summary: 'The gateway stored these decisions; stop reporting them' })
  @ApiResponse({ status: 200, description: 'Acknowledged' })
  @HttpCode(HttpStatus.OK)
  async acknowledgeTerminalDecisions(
    @Body() data: AcknowledgeTerminalDecisionsDto,
    @Req() request: any
  ) {
    await this.deviceService.acknowledgeDecisions(request.gateway, data.localRequestIds);
    return { acknowledged: true };
  }

  @Post('terminal-requests/unapplied')
  @SkipAuth()
  @SkipTenancy()
  @UseGuards(GatewayDeviceAuthGuard, PrincipalThrottleGuard)
  @PrincipalThrottle({ principal: 'gateway', limit: 120, ttl: 60_000 })
  @ApiOperation({
    summary: 'The gateway could not apply these approvals; revoke their terminals',
  })
  @ApiResponse({ status: 200, description: 'Local request ids now recorded as not applied' })
  @HttpCode(HttpStatus.OK)
  async reportUnappliedTerminalDecisions(
    @Body() data: ReportUnappliedTerminalDecisionsDto,
    @Req() request: any
  ) {
    return this.deviceService.reportUnappliedDecisions(request.gateway, data.reports);
  }

  @Post('terminal-requests/withdraw')
  @SkipAuth()
  @SkipTenancy()
  @UseGuards(GatewayDeviceAuthGuard, PrincipalThrottleGuard)
  @PrincipalThrottle({ principal: 'gateway', limit: 120, ttl: 60_000 })
  @ApiOperation({ summary: 'A till approved this request while offline; stop offering it' })
  @ApiResponse({ status: 200, description: 'Withdrawn (also when it already was), or its status' })
  @ApiResponse({ status: 404, description: "Not this gateway's request" })
  @ApiResponse({ status: 409, description: 'REQUEST_ALREADY_APPROVED: a cloud terminal exists' })
  @HttpCode(HttpStatus.OK)
  async withdrawTerminalRequest(@Body() data: WithdrawTerminalRequestDto, @Req() request: any) {
    return this.deviceService.withdrawTerminalRequest(request.gateway, data.localRequestId);
  }

  // --- Pairing requests: the owner side. settings.manage, like pairing codes; the tenant is the
  // authenticated one (request.tenantId) and every id is only a lookup key inside it.

  @Get('terminal-requests')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Tills and kitchen screens of one location waiting for approval' })
  @ApiResponse({ status: 200, description: 'Waiting requests, newest first' })
  async listTerminalRequests(
    @Query('locationId') locationId: string | undefined,
    @Req() request: any
  ) {
    if (!request.tenantId) {
      throw new BadRequestException('Tenant context is required');
    }
    return this.deviceService.listTerminalRequests(request.tenantId, locationId ?? '');
  }

  @RejectApiKey()
  @Post('terminal-requests/:id/approve')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Approve a waiting till or kitchen screen' })
  @ApiResponse({ status: 200, description: 'Terminal registered under the requesting gateway' })
  @ApiResponse({ status: 400, description: 'STATION_REQUIRED or STATION_OTHER_LOCATION' })
  @ApiResponse({ status: 404, description: "Request not found (or not the caller's tenant)" })
  @ApiResponse({
    status: 409,
    description: 'REQUEST_NOT_PENDING, DUPLICATE_CODE or GATEWAY_NOT_ACTIVE',
  })
  @HttpCode(HttpStatus.OK)
  async approveTerminalRequest(
    @Param('id') id: string,
    @Body() data: ApproveTerminalRequestDto,
    @Req() request: any
  ) {
    return this.deviceService.approveTerminalRequest(
      request.tenantId,
      id,
      data,
      request.employeeId
    );
  }

  @Post('terminal-requests/:id/reject')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Reject a waiting till or kitchen screen' })
  @ApiResponse({ status: 200, description: 'Rejected' })
  @ApiResponse({ status: 404, description: "Request not found (or not the caller's tenant)" })
  @ApiResponse({ status: 409, description: 'REQUEST_NOT_PENDING' })
  @HttpCode(HttpStatus.OK)
  async rejectTerminalRequest(@Param('id') id: string, @Req() request: any) {
    return this.deviceService.rejectTerminalRequest(request.tenantId, id, request.employeeId);
  }

  @Post(':id/heartbeat')
  @SkipAuth()
  @SkipTenancy()
  // Two ceilings. Per IP: 120/min, because several gateways can sit behind one NAT. Per device:
  // 30/min, keyed on the id the credential just proved (the second guard must come after the
  // first, or an unauthenticated caller could spend a real device's bucket). At the 5 s cadence
  // a gateway sends 12 a minute, so 30 leaves room for jitter and retries; the old 12 per IP
  // equalled the cadence exactly and answered 429 on any jitter.
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @UseGuards(DeviceCredentialAuthGuard, PrincipalThrottleGuard)
  @PrincipalThrottle({ principal: 'authDevice', limit: 30, ttl: 60_000 })
  @ApiOperation({
    summary:
      'Device heartbeat — refreshes last_seen_at; a site gateway also reports LAN addresses and terminals and gets revocations and its next interval back (device-credential authenticated, no JWT)',
  })
  @ApiResponse({ status: 200, description: 'Heartbeat accepted; last_seen_at updated' })
  @ApiResponse({
    status: 401,
    description:
      'Unknown device or invalid credential; DEVICE_REVOKED only for a revoked device that presented its valid credential',
  })
  @ApiResponse({ status: 429, description: 'Too many heartbeats; honour Retry-After' })
  @HttpCode(HttpStatus.OK)
  async heartbeat(@Body() data: DeviceHeartbeatDto, @Req() request: any) {
    return this.deviceService.recordHeartbeat(request.authDevice, data);
  }

  @Post(':id/update-channel')
  @SkipAuth()
  @SkipTenancy()
  @Throttle({ default: { limit: 12, ttl: 60_000 } })
  @ApiOperation({
    summary:
      'ADR-0021 — device-credential-authenticated read of assigned update channel + latest version',
  })
  @ApiResponse({ status: 200, description: 'Channel + latest known version for it' })
  @ApiResponse({ status: 401, description: 'Unknown/revoked device or invalid credential' })
  @HttpCode(HttpStatus.OK)
  async getUpdateChannel(@Param('id') id: string, @Body() data: DeviceHeartbeatDto) {
    return this.deviceService.getUpdateChannel(id, data.credential);
  }

  @Post(':id/revoke')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Revoke a device (admin only)' })
  @ApiResponse({ status: 200, description: 'Device revoked' })
  @ApiResponse({
    status: 404,
    description: "Device not found (or does not belong to the caller's tenant)",
  })
  async revoke(@Param('id') id: string, @Req() request: any) {
    // settings.manage is checked by PermissionGuard against the caller's OWN
    // tenant (request.tenantId) — it does NOT verify the target device (:id)
    // belongs to that same tenant. Threading request.tenantId through to
    // DeviceService.revoke closes that gap so an admin in one tenant cannot
    // revoke a device belonging to another tenant.
    return this.deviceService.revoke(id, request.tenantId);
  }

  @Post(':id/replace-gateway')
  @RequirePermission('settings.manage')
  @ApiOperation({
    summary: 'Zameni gateway: revoke every active gateway of this gateway’s location',
  })
  @ApiResponse({ status: 200, description: 'Gateways and their terminals revoked' })
  @ApiResponse({
    status: 404,
    description: "Gateway not found (or does not belong to the caller's tenant)",
  })
  async replaceGateway(@Param('id') id: string, @Req() request: any) {
    // Same tenant threading as revoke: the location is read from the gateway's own row in the
    // caller's tenant, never from the client.
    return this.deviceService.replaceGateway(id, request.tenantId);
  }

  @Get()
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'List devices for a tenant' })
  @ApiResponse({ status: 200, description: 'List of devices' })
  async findAll(@Req() request: any) {
    if (!request.tenantId) {
      throw new BadRequestException('Tenant context is required');
    }
    return this.deviceService.findByTenant(request.tenantId);
  }

  // Declared before ':id' on purpose: Express matches routes in order, and 'location-status' would
  // otherwise be read as a device id. A separate route (not a query flag on GET /devices) keeps the
  // plain list a plain array for its existing callers.
  @Get('location-status')
  @RequirePermission('settings.manage')
  @ApiOperation({
    summary: 'Gateway, terminals and open codes of one location, with their live status',
  })
  @ApiResponse({
    status: 200,
    description: 'Location status; the empty shape for a foreign location',
  })
  async locationStatus(@Query('locationId') locationId: string | undefined, @Req() request: any) {
    if (!request.tenantId) {
      throw new BadRequestException('Tenant context is required');
    }
    // locationId is only a lookup key: the service resolves it with request.tenantId in the
    // predicate, so another restaurant's location reads as an empty location.
    return this.deviceService.locationStatus(request.tenantId, locationId);
  }

  @Get(':id')
  @RequirePermission('settings.manage')
  @ApiOperation({ summary: 'Get device by ID' })
  @ApiResponse({ status: 200, description: 'Device found' })
  @ApiResponse({
    status: 404,
    description: "Device not found (or does not belong to the caller's tenant)",
  })
  async findById(@Param('id') id: string, @Req() request: any) {
    // Scope the lookup to the caller's own tenant (request.tenantId) — without
    // this, any authenticated employee of ANY tenant could read another
    // tenant's device details (name, platform, appVersion, stationId, locationId,
    // status) by guessing/enumerating device ids.
    return this.deviceService.findByIdPublic(id, request.tenantId);
  }
}
