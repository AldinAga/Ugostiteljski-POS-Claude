import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { SyncService } from './sync.service';
import { OrderAdoptionService, type DeviceScope } from './order-adoption.service';
import { KdsOfflineSyncService } from './kds-offline-sync.service';
import { AdoptOrderDto, SyncEventDto } from './sync.dto';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import {
  SYNC_DEVICE_CREDENTIAL_HEADER,
  SYNC_DEVICE_ID_HEADER,
  SyncDeviceAuthGuard,
} from './sync-device-auth.guard';

/**
 * Cloud-side endpoint the Site Gateway's outbox worker delivers to
 * (Phase 0 §24 Gateway -> Cloud sync).
 *
 * AUTHENTICATION: per-device credential, not a human JWT (the Gateway holds no
 * JWT), so the route is `@SkipAuth()`/`@SkipTenancy()`-marked for the global
 * JWT/tenancy guards and authenticated instead by SyncDeviceAuthGuard using the
 * SAME credential mechanism as `POST /devices/:id/heartbeat` — `X-Device-ID` +
 * `X-Device-Credential`, verified against `devices.credential_hash` with a
 * timing-safe compare. This closes the Phase 0 §34 Gateway<->Cloud auth gap this
 * comment used to describe as knowingly open.
 *
 * TENANT: derived exclusively from the AUTHENTICATED device row. The request body's
 * `tenantId` and the `x-tenant-id` header are no longer trusted as a source; if
 * either is present and disagrees with the device's tenant the request is rejected
 * (403) rather than silently overridden — an event claiming another tenant is an
 * attack signal, not a mistake to paper over.
 *
 * MIGRATION DECISION (deliberate, no bypass): enforcement is UNCONDITIONAL — there
 * is no `SYNC_DEVICE_AUTH_ENFORCED`-style flag and no warn-only mode, in any
 * environment. Rationale:
 *   1. A warn-only mode is indistinguishable from the hole it replaces: an attacker
 *      simply omits the credential exactly like an un-paired legacy gateway would,
 *      so the "transitional" path is the whole vulnerability, preserved verbatim, on
 *      an endpoint that creates real orders and records real cash payments.
 *   2. Nothing is lost by breaking an un-paired gateway: its outbox is durable by
 *      design (rows are never deleted, only retried with backoff), so events queue
 *      locally and deliver once the operator pairs the device. The failure mode is a
 *      stalled sync with a loud 401, not data loss.
 *   3. The credential already exists on paired gateways — `DEVICE_ID` /
 *      `DEVICE_CREDENTIAL` are existing site-gateway config consumed by
 *      HeartbeatWorker. The only gateway this breaks is one that was never paired,
 *      which is precisely the caller that must stop being trusted.
 * Operator action for an un-paired gateway: redeem a pairing code
 * (`POST /devices/pairing-codes/redeem`) and set `DEVICE_ID` + `DEVICE_CREDENTIAL`.
 */
@ApiTags('sync')
@Controller('sync')
export class SyncController {
  constructor(
    private readonly syncService: SyncService,
    private readonly orderAdoption: OrderAdoptionService,
    private readonly kdsSync: KdsOfflineSyncService
  ) {}

  @Post('events')
  @SkipAuth()
  @SkipTenancy()
  @UseGuards(SyncDeviceAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Idempotently ingest one outbox event from a Site Gateway (device-credential authenticated)',
  })
  @ApiHeader({ name: SYNC_DEVICE_ID_HEADER, required: true, description: 'Paired device id' })
  @ApiHeader({
    name: SYNC_DEVICE_CREDENTIAL_HEADER,
    required: true,
    description: 'Plaintext device credential issued at pairing-code redemption',
  })
  @ApiResponse({
    status: 200,
    description: 'Accepted (first delivery) or duplicate (replay, still 200)',
  })
  @ApiResponse({
    status: 401,
    description: 'Missing/invalid device credential, or unknown/revoked device',
  })
  @ApiResponse({
    status: 403,
    description: "Event claims a tenant other than the authenticated device's",
  })
  async ingestEvent(@Body() dto: SyncEventDto, @Req() request: any) {
    // request.tenantId and request.deviceId are set by SyncDeviceAuthGuard from the
    // authenticated device row — never from the body (gatewayId) or the x-tenant-id
    // header. The device id is the actor on the audit rows this event writes.
    // Only a Site Gateway delivers here. A till or any other paired device on its cloud credential
    // would otherwise choose the time of what it sends (occurredAt, businessDate, a KDS bump) and
    // could place a void inside an expired employee assertion's window.
    if (request.device?.deviceType !== 'site_gateway') {
      throw new ForbiddenException('SYNC_EVENT_GATEWAY_ONLY');
    }
    return this.syncService.ingestEvent(
      request.tenantId,
      request.deviceId,
      dto,
      // Binds offline order creates to the device's own location (review R1).
      request.locationId
    );
  }

  // Gateway KDS mirror (design 3.3 point 8). Licence is checked in the service: /sync/* is
  // @SkipAuth, so LicenceGuard does not see it.
  @Get('kds/mirror')
  @SkipAuth()
  @SkipTenancy()
  @UseGuards(SyncDeviceAuthGuard)
  @ApiOperation({ summary: 'KDS ogledalo za Site Gateway (device-credential authenticated)' })
  async kdsMirror(@Req() request: any) {
    const scope = deviceScope(request);
    return this.kdsSync.getMirror(scope.tenantId, scope.locationId);
  }

  @Get('kds/boards')
  @SkipAuth()
  @SkipTenancy()
  @UseGuards(SyncDeviceAuthGuard)
  @ApiOperation({ summary: 'KDS table i Expo za Site Gateway (device-credential authenticated)' })
  async kdsBoards(@Req() request: any) {
    const scope = deviceScope(request);
    return this.kdsSync.getBoards(scope.tenantId, scope.locationId);
  }

  // A Site Gateway confirms a bill it holds is still open here (resume, review R-C).
  @Get('orders/:orderId/snapshot')
  @SkipAuth()
  @SkipTenancy()
  @UseGuards(SyncDeviceAuthGuard)
  @ApiOperation({ summary: 'Stanje narudžbe za Site Gateway (device-credential authenticated)' })
  async orderSnapshot(@Param('orderId', ParseUUIDPipe) orderId: string, @Req() request: any) {
    return this.orderAdoption.getSnapshot(deviceScope(request), orderId);
  }

  // A Site Gateway takes over a QR guest's bill for its till (review R-A/R-B). The gateway
  // reads the order here itself; nothing about money comes from the till.
  @Post('orders/:orderId/adopt')
  @SkipAuth()
  @SkipTenancy()
  @UseGuards(SyncDeviceAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Preuzmi QR narudžbu za kasu (device-credential authenticated)' })
  @ApiResponse({ status: 404, description: "Not an order of this device's tenant and location" })
  @ApiResponse({ status: 409, description: 'Order closed, or adopted by another device' })
  async adoptOrder(
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Body() body: AdoptOrderDto,
    @Req() request: any
  ) {
    return this.orderAdoption.adoptForDevice(deviceScope(request), orderId, body);
  }

  // Undo this device's own claim when the gateway could not finish the adoption (review N1).
  @Post('orders/:orderId/release')
  @SkipAuth()
  @SkipTenancy()
  @UseGuards(SyncDeviceAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Otpusti preuzetu narudžbu (samo uređaj koji ju je preuzeo)' })
  async releaseOrder(@Param('orderId', ParseUUIDPipe) orderId: string, @Req() request: any) {
    return this.orderAdoption.releaseForDevice(deviceScope(request), orderId);
  }
}

/**
 * Tenant, location and device come from the authenticated device row (SyncDeviceAuthGuard),
 * never from the request. A device bound to no location cannot read or adopt orders: there is
 * no location to scope them to.
 */
function deviceScope(request: any): DeviceScope {
  if (!request.tenantId || !request.locationId || !request.deviceId) {
    throw new ForbiddenException('Uređaj nije vezan za lokaciju');
  }
  return { tenantId: request.tenantId, locationId: request.locationId, deviceId: request.deviceId };
}
