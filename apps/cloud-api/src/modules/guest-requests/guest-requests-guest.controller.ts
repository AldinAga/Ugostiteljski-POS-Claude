import { Body, Controller, Get, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { IsIn } from 'class-validator';
import type { Response } from 'express';
import { GuestAllowed } from '../../common/guards/guest-allowed.decorator';
import { AllowLapsedLicence } from '../../common/guards/lapsed-licence.decorator';
import { GuestRequestThrottleGuard, GuestThrottle } from './guest-request-throttle.guard';
import { AuthenticatedRequest, requireGuestTable } from './guest-principal';
import { GuestRequestsService } from './guest-requests.service';
import { GUEST_REQUEST_TYPES, GuestRequestType } from './guest-requests.types';
import { RequireModule } from '../../common/guards/module.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';

class CreateGuestRequestDto {
  @IsIn(GUEST_REQUEST_TYPES as unknown as string[])
  type!: GuestRequestType;
}

/**
 * Guest side. Runs the normal JwtAuthGuard -> TenancyGuard chain with the guest
 * session token. The table is the token's `guestTableId` claim, so the body
 * carries only the request type. The DTO has no table/tenant field at all.
 *
 * Two independent limits stack on both routes:
 *  - The global IP-keyed ThrottlerGuard (app.module.ts, APP_GUARD, runs
 *    before JwtAuthGuard) still applies, but with a coarse per-route
 *    override here (300/min) instead of the app-wide 100/min default: a
 *    venue's guests share one Wi-Fi NAT address, so the tight default would
 *    let one busy table's traffic 429 every other table. This override is a
 *    flood backstop for invalid/forged tokens hitting the route before
 *    JwtAuthGuard/TenancyGuard ever run -- it must NOT be skipped, or an
 *    unauthenticated flood has no limit at all ahead of auth.
 *  - `GuestRequestThrottleGuard` (below, per-route @GuestThrottle()) is the
 *    REAL per-table limit (5/min create, 30/min list), keyed by
 *    (tenantId, guestTableId) once JwtAuthGuard has set it, so two tables on
 *    the same IP are limited independently of each other and of the coarse
 *    IP backstop above.
 */
@ApiTags('guest')
@RequireModule('orders') // same module as the staff side that answers these requests
@Controller('guest/requests')
@Throttle({ default: { limit: 300, ttl: 60_000 } })
@UseGuards(GuestRequestThrottleGuard)
// Both routes exist for the guest (requireGuestTable refuses staff tokens).
@GuestAllowed()
export class GuestRequestsGuestController {
  constructor(private readonly service: GuestRequestsService) {}

  @Post()
  @RequirePermission('orders.create')
  // A person tapping a button, not a script: 5/min is plenty, and the idempotent
  // create already makes the extra taps free. Keyed per table (see class doc),
  // so this cannot be exhausted by a neighbouring table on the same Wi-Fi.
  @GuestThrottle(5, 60_000)
  @ApiOperation({ summary: 'Guest calls the waiter or asks for the bill' })
  @ApiResponse({ status: 201, description: 'New open request' })
  @ApiResponse({ status: 200, description: 'An open request of this type already existed' })
  async create(
    @Body() body: CreateGuestRequestDto,
    @Req() request: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response
  ) {
    const { tenantId, tableId } = requireGuestTable(request);
    const result = await this.service.createForTable({ tenantId, tableId, type: body.type });
    res.status(result.created ? 201 : 200);
    return result.request;
  }

  @Get()
  @AllowLapsedLicence()
  @RequirePermission('orders.create')
  // Polling runs every 15s (~4/min) from pos-web's/guest client's own refresh
  // loop; 30/min per table leaves headroom without opening the door to a
  // scripted hammer, and -- being table-keyed, not IP-keyed -- one table
  // polling hard can never 429 another table's guests on the same network.
  @GuestThrottle(30, 60_000)
  @ApiOperation({ summary: "This table's requests from the last 2 hours" })
  async list(@Req() request: AuthenticatedRequest) {
    const { tenantId, tableId } = requireGuestTable(request);
    return this.service.listForTable(tenantId, tableId);
  }
}
